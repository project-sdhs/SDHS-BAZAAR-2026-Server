import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import type { AdminScope } from '../../src/models/admin-scope.model.js';
import type {
  AdminPaymentsExportQuery,
  AdminPaymentsQuery,
} from '../../src/models/admin-payment.model.js';
import {
  exportPaymentsCsv,
  getPaymentRanking,
  listPayments,
  refundPayment,
} from '../../src/services/admin-payment.service.js';

/**
 * SRV-41 결제 내역 · 집계 — 실제 MySQL 8 에서.
 *
 * 행 잠금(FOR UPDATE) · 트랜잭션 · 원장 · 관리 기록이 같은 트랜잭션에서 커밋되는지는 진짜 DB 에서만
 * 확인할 수 있어서 DB 테스트로 돌려요. (환불 서비스가 트랜잭션을 직접 열어요)
 */

/** 다른 테스트와 겹치지 않는 결제일 (바자회 기간) */
const BUSINESS_DATE = '2026-10-23';

const created = {
  userIds: [] as number[],
  boothIds: [] as number[],
  menuIds: [] as number[],
  paymentIds: [] as number[],
  classIds: [] as number[],
  memberIds: [] as number[],
  adminIds: [] as number[],
  settingsIds: [] as number[],
};

function unique(prefix: string): string {
  return `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function insert(table: string, row: Record<string, unknown>): Promise<number> {
  const columns = Object.keys(row);
  const [result] = await getPool().query<ResultSetHeader>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(row),
  );
  return result.insertId;
}

async function createClass(): Promise<number> {
  const id = await insert('classes', { grade: 2, class_no: 3 });
  created.classIds.push(id);
  return id;
}

/** 명부에 있는 학생 회원 (학번 · 반이 응답에 붙는지 보려고) */
async function createStudent(classId: number, name = '이재원'): Promise<number> {
  const memberId = await insert('school_members', {
    email: `${unique('student')}@sdh.hs.kr`,
    name,
    member_type: 'student',
    class_id: classId,
    student_no: '2205',
    source: 'google_sync',
  });
  created.memberIds.push(memberId);

  return insert('users', {
    auth_provider: 'google',
    auth_subject: unique('pay-user'),
    name,
    school_member_id: memberId,
    credit_balance: 7600,
  });
}

function trackUser(id: number): number {
  created.userIds.push(id);
  return id;
}

async function createBooth(name: string): Promise<number> {
  const id = await insert('booths', {
    name,
    category: '간식',
    type: 'normal',
    manual_status: 'open',
    hidden: false,
    open_time: '00:00:00',
    close_time: '23:59:59',
    booth_code: String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'),
  });
  created.boothIds.push(id);
  return id;
}

async function createMenu(boothId: number, name: string, price: number): Promise<number> {
  const id = await insert('menus', {
    booth_id: boothId,
    name,
    price,
    on_sale: true,
    sort_order: 1,
  });
  created.menuIds.push(id);
  return id;
}

interface PaymentSeed {
  userId: number;
  boothId: number;
  no: number;
  total: number;
  source?: 'print' | 'board';
  status?: 'completed' | 'refunded';
  businessDate?: string;
  paidAt?: Date;
  items: { menuId: number; name: string; unitPrice: number; quantity: number; amount: number }[];
}

/** 결제 · 결제 메뉴를 넣어요. (결제 서비스 없이 내역 화면만 보는 테스트라 직접 넣어요) */
async function createPayment(seed: PaymentSeed): Promise<number> {
  const paymentId = await insert('payments', {
    user_id: seed.userId,
    booth_id: seed.boothId,
    source: seed.source ?? 'board',
    status: seed.status ?? 'completed',
    payment_no: seed.no,
    total_amount: seed.total,
    paid_at: seed.paidAt ?? new Date(`${seed.businessDate ?? BUSINESS_DATE}T03:12:45.000Z`),
    business_date: seed.businessDate ?? BUSINESS_DATE,
    idempotency_key: unique('key').padEnd(36, '0').slice(0, 36),
    request_hash: 'a'.repeat(64),
  });
  created.paymentIds.push(paymentId);

  for (const [index, item] of seed.items.entries()) {
    await insert('payment_items', {
      payment_id: paymentId,
      menu_id: item.menuId,
      line_no: index + 1,
      menu_name: item.name,
      unit_price: item.unitPrice,
      quantity: item.quantity,
      amount: item.amount,
    });
  }

  return paymentId;
}

async function createAdmin(name = '정하늘'): Promise<{ id: number; email: string; name: string }> {
  const email = `${unique('admin')}@example.com`;
  const id = await insert('admin_accounts', { email, name, role: 'admin' });
  created.adminIds.push(id);
  return { id, email, name };
}

/** 바자회 전체 기간 순위를 보려고 잠깐 넣는 설정 행 (findBazaarEventPeriod 는 가장 최근 행을 봐요) */
async function createEventPeriod(from: string, to: string): Promise<number> {
  const id = await insert('bazaar_settings', {
    event_name: `SRV41 기간 ${unique('period').slice(-8)}`,
    event_start_date: from,
    event_end_date: to,
  });
  created.settingsIds.push(id);
  return id;
}

async function balanceOf(userId: number): Promise<number> {
  const [rows] = await getPool().execute<(RowDataPacket & { credit_balance: number })[]>(
    'SELECT credit_balance FROM users WHERE id = ?',
    [userId],
  );
  return Number(rows[0].credit_balance);
}

interface PaymentStatusRow extends RowDataPacket {
  status: string;
}

async function statusOf(paymentId: number): Promise<string> {
  const [rows] = await getPool().execute<PaymentStatusRow[]>(
    'SELECT status FROM payments WHERE id = ?',
    [paymentId],
  );
  return rows[0].status;
}

interface RefundRow extends RowDataPacket {
  id: number;
  refunded_by_admin_id: number;
  reason: string | null;
}

async function refundsOf(paymentId: number): Promise<RefundRow[]> {
  const [rows] = await getPool().execute<RefundRow[]>(
    `SELECT id, refunded_by_admin_id, reason
     FROM payment_refunds
     WHERE payment_id = ? AND deleted_at IS NULL
     ORDER BY id`,
    [paymentId],
  );
  return rows;
}

interface LedgerRow extends RowDataPacket {
  entry_type: string;
  amount: number;
  balance_after: number;
  payment_refund_id: number | null;
}

async function ledgerOf(userId: number): Promise<LedgerRow[]> {
  const [rows] = await getPool().execute<LedgerRow[]>(
    `SELECT entry_type, amount, balance_after, payment_refund_id
     FROM credit_ledger_entries
     WHERE user_id = ?
     ORDER BY id`,
    [userId],
  );
  return rows;
}

interface AuditRow extends RowDataPacket {
  actor_admin_id: number | null;
  action: string;
  target_id: number;
  booth_id: number | null;
  reason: string | null;
}

async function auditsOf(paymentId: number): Promise<AuditRow[]> {
  const [rows] = await getPool().execute<AuditRow[]>(
    `SELECT actor_admin_id, action, target_id, booth_id, reason
     FROM audit_logs
     WHERE target_type = 'payments' AND target_id = ? AND action = 'payment.refund'
     ORDER BY id`,
    [paymentId],
  );
  return rows;
}

/** 목록 · CSV 쿼리 (보내지 않는 값은 undefined — 서비스가 기본값을 채워요) */
function paymentsQuery(overrides: Partial<AdminPaymentsQuery> = {}): AdminPaymentsQuery {
  return {
    page: 1,
    size: 20,
    date: BUSINESS_DATE,
    boothId: undefined,
    source: undefined,
    refunded: undefined,
    q: undefined,
    ...overrides,
  };
}

function exportQuery(overrides: Partial<AdminPaymentsExportQuery> = {}): AdminPaymentsExportQuery {
  return {
    date: BUSINESS_DATE,
    boothId: undefined,
    source: undefined,
    refunded: undefined,
    q: undefined,
    ...overrides,
  };
}

/** 반장처럼 담당 부스로 좁힌 범위 */
function boothScope(boothIds: number[]): AdminScope {
  return {
    role: 'class_leader',
    all: false,
    boothIds,
    classIds: [],
    canReviewPayments: false,
    canReviewCharges: false,
  };
}

const adminScope: AdminScope = {
  role: 'admin',
  all: true,
  boothIds: [],
  classIds: [],
  canReviewPayments: true,
  canReviewCharges: true,
};

afterAll(async () => {
  const ids = (values: number[]) => (values.length > 0 ? values : [0]);

  await getPool().query(
    'DELETE FROM credit_ledger_entries WHERE user_id IN (?) OR payment_refund_id IN (SELECT id FROM payment_refunds WHERE payment_id IN (?))',
    [ids(created.userIds), ids(created.paymentIds)],
  );
  await getPool().query('DELETE FROM audit_logs WHERE target_type = ? AND target_id IN (?)', [
    'payments',
    ids(created.paymentIds),
  ]);
  await getPool().query('DELETE FROM payment_refunds WHERE payment_id IN (?)', [
    ids(created.paymentIds),
  ]);
  await getPool().query('DELETE FROM payment_items WHERE payment_id IN (?)', [
    ids(created.paymentIds),
  ]);
  await getPool().query('DELETE FROM payments WHERE id IN (?)', [ids(created.paymentIds)]);
  await getPool().query('DELETE FROM admin_accounts WHERE id IN (?)', [ids(created.adminIds)]);
  await getPool().query('DELETE FROM users WHERE id IN (?)', [ids(created.userIds)]);
  await getPool().query('DELETE FROM school_members WHERE id IN (?)', [ids(created.memberIds)]);
  await getPool().query('DELETE FROM classes WHERE id IN (?)', [ids(created.classIds)]);
  await getPool().query('DELETE FROM menus WHERE id IN (?)', [ids(created.menuIds)]);
  await getPool().query('DELETE FROM booths WHERE id IN (?)', [ids(created.boothIds)]);
  await getPool().query('DELETE FROM bazaar_settings WHERE id IN (?)', [ids(created.settingsIds)]);

  await closePool();
});

describe('결제 내역 · 집계 (SRV-41)', () => {
  it('목록 · 통계 · CSV · 순위를 실제 결제로 계산한다', async () => {
    const classId = await createClass();
    const userId = trackUser(await createStudent(classId));
    const boothA = await createBooth(`SRV41 부스 A ${unique('a').slice(-4)}`);
    const boothB = await createBooth(`SRV41 부스 B ${unique('b').slice(-4)}`);
    const menuA = await createMenu(boothA, '타코야끼 8알', 3000);
    const menuB = await createMenu(boothB, '라무네', 2000);

    await createPayment({
      userId,
      boothId: boothA,
      no: 31,
      total: 4800,
      source: 'board',
      items: [
        { menuId: menuA, name: '타코야끼 8알', unitPrice: 3000, quantity: 1, amount: 3000 },
        { menuId: menuA, name: '타코야끼 4알', unitPrice: 1800, quantity: 1, amount: 1800 },
      ],
    });
    await createPayment({
      userId,
      boothId: boothA,
      no: 32,
      total: 2000,
      source: 'print',
      paidAt: new Date(`${BUSINESS_DATE}T04:00:00.000Z`),
      items: [{ menuId: menuA, name: '라무네', unitPrice: 2000, quantity: 1, amount: 2000 }],
    });
    await createPayment({
      userId,
      boothId: boothB,
      no: 7,
      total: 3000,
      source: 'board',
      status: 'refunded',
      paidAt: new Date(`${BUSINESS_DATE}T05:00:00.000Z`),
      items: [{ menuId: menuB, name: '라무네', unitPrice: 3000, quantity: 1, amount: 3000 }],
    });

    const scope = boothScope([boothA, boothB]);

    const page = await listPayments(scope, paymentsQuery());

    expect(page.total).toBe(3);
    // 통계는 상태 필터와 상관없이 완료 결제만 세요. (환불 1건은 refundCount 로)
    expect(page.stats).toEqual({ count: 2, amount: 6800, boardRatio: 0.5, refundCount: 1 });
    // 최근 결제 순 — 05:00 환불 건, 04:00, 03:12
    expect(page.items.map((item) => item.id)).toHaveLength(3);
    expect(page.items[0].status).toBe('refunded');

    const first = page.items.find((item) => item.no === 31);
    expect(first).toMatchObject({
      booth: { id: boothA },
      buyer: { userId, name: '이재원', studentNo: '2205', className: '2학년 3반' },
      total: 4800,
      source: 'board',
      refundedAt: null,
      refundedBy: null,
    });
    expect(first?.booth.name).toContain('SRV41 부스 A');
    expect(first?.items).toEqual([
      { menuId: menuA, name: '타코야끼 8알', unitPrice: 3000, quantity: 1, amount: 3000 },
      { menuId: menuA, name: '타코야끼 4알', unitPrice: 1800, quantity: 1, amount: 1800 },
    ]);

    // refunded 필터는 items · total · stats 모두 같은 조건이에요. (첨부 openapi)
    const refunded = await listPayments(scope, paymentsQuery({ refunded: true }));
    expect(refunded.total).toBe(1);
    expect(refunded.items[0].status).toBe('refunded');
    expect(refunded.stats).toEqual({ count: 0, amount: 0, boardRatio: 0, refundCount: 1 });

    const completed = await listPayments(scope, paymentsQuery({ refunded: false }));
    expect(completed.total).toBe(2);
    expect(completed.stats).toEqual({ count: 2, amount: 6800, boardRatio: 0.5, refundCount: 0 });

    // source 필터 — 메뉴판 QR 결제만
    const boardOnly = await listPayments(scope, paymentsQuery({ source: 'board' }));
    expect(boardOnly.total).toBe(2);

    // 검색은 학번 또는 결제 번호
    const searched = await listPayments(scope, paymentsQuery({ q: '2205' }));
    expect(searched.total).toBe(3);

    const byPaymentNo = await listPayments(scope, paymentsQuery({ q: '31' }));
    expect(byPaymentNo.total).toBe(1);
    expect(byPaymentNo.items[0]).toMatchObject({ no: 31, total: 4800 });

    // 순위는 완료 결제만 — 환불된 부스 B 는 빠져요.
    const ranking = await getPaymentRanking(scope, { date: BUSINESS_DATE });
    expect(ranking.date).toBe(BUSINESS_DATE);
    expect(ranking.items).toHaveLength(1);
    expect(ranking.items[0]).toMatchObject({
      rank: 1,
      boothId: boothA,
      paymentCount: 2,
      amount: 6800,
    });
    expect(ranking.items[0]?.boothName).toContain('SRV41 부스 A');

    // CSV — BOM · 한국어 헤더 · 메뉴 한 칸
    const csv = await exportPaymentsCsv(scope, exportQuery());
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv
      .replace(/^\uFEFF/, '')
      .trimEnd()
      .split('\r\n');
    expect(lines).toHaveLength(4);
    // 최근 결제 순 — 05:00 환불 건이 먼저예요.
    expect(lines[1]).toContain('refunded');
    const takoLine = lines.find((line) => line.includes('타코야끼 8알'));
    expect(takoLine).toContain('2학년 3반');
    expect(takoLine).toContain('타코야끼 8알 · 타코야끼 4알');
    expect(takoLine).toContain('4800');
  });

  it('환불은 상태 · 환불 이력 · 원장 · 관리 기록을 한 트랜잭션으로 남기고 잔액을 되돌린다', async () => {
    const classId = await createClass();
    const userId = trackUser(await createStudent(classId, '박도현'));
    const boothId = await createBooth(`SRV41 환불 부스 ${unique('r').slice(-4)}`);
    const menuId = await createMenu(boothId, '타코야끼 8알', 4800);
    const admin = await createAdmin();

    const paymentId = await createPayment({
      userId,
      boothId,
      no: 1,
      total: 4800,
      paidAt: new Date(),
      items: [{ menuId, name: '타코야끼 8알', unitPrice: 4800, quantity: 1, amount: 4800 }],
    });

    const before = await balanceOf(userId);

    const result = await refundPayment({
      admin: { ...admin, role: 'admin' },
      scope: adminScope,
      paymentId,
      reason: '  잘못 결제  ',
    });

    expect(result.status).toBe('refunded');
    expect(result.refund).toMatchObject({
      adminId: admin.id,
      name: admin.name,
      reason: '잘못 결제',
      balanceAfter: before + 4800,
    });
    expect(result.refundedAt).not.toBeNull();
    expect(result.refundedBy).toEqual({ adminId: admin.id, name: admin.name });

    // 목록에서도 같은 처리자가 보여요. (AdminPayment.required refundedBy)
    const listed = await listPayments(adminScope, paymentsQuery());
    const listedPayment = listed.items.find((item) => item.id === paymentId);
    expect(listedPayment?.refundedBy).toEqual({ adminId: admin.id, name: admin.name });

    // 상태 · 환불 이력
    expect(await statusOf(paymentId)).toBe('refunded');
    const refunds = await refundsOf(paymentId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ refunded_by_admin_id: admin.id, reason: '잘못 결제' });

    // 원장 · 잔액
    expect(await balanceOf(userId)).toBe(before + 4800);
    const ledger = await ledgerOf(userId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      entry_type: 'refund',
      amount: 4800,
      balance_after: before + 4800,
      payment_refund_id: refunds[0].id,
    });

    // 관리 기록
    const audits = await auditsOf(paymentId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_admin_id: admin.id,
      booth_id: boothId,
      reason: '잘못 결제',
    });

    // 두 번째 환불은 409 CONFLICT 이고 아무것도 더 남지 않아요.
    await expect(
      refundPayment({
        admin: { ...admin, role: 'admin' },
        scope: adminScope,
        paymentId,
        reason: '두 번 환불',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(await refundsOf(paymentId)).toHaveLength(1);
    expect(await ledgerOf(userId)).toHaveLength(1);
    expect(await balanceOf(userId)).toBe(before + 4800);
  });

  it('환불 가능 기간이 지난 결제는 409 CONFLICT 이고 아무것도 바뀌지 않는다', async () => {
    const classId = await createClass();
    const userId = trackUser(await createStudent(classId, '최민준'));
    const boothId = await createBooth(`SRV41 기간 부스 ${unique('w').slice(-4)}`);
    const menuId = await createMenu(boothId, '라무네', 2000);
    const admin = await createAdmin();

    // 사흘 전 결제 (설정 기본 환불 가능 기간 24시간)
    const paidAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const paymentId = await createPayment({
      userId,
      boothId,
      no: 1,
      total: 2000,
      paidAt,
      businessDate: paidAt.toISOString().slice(0, 10),
      items: [{ menuId, name: '라무네', unitPrice: 2000, quantity: 1, amount: 2000 }],
    });

    const before = await balanceOf(userId);

    await expect(
      refundPayment({
        admin: { ...admin, role: 'admin' },
        scope: adminScope,
        paymentId,
        reason: '늦은 환불',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(await statusOf(paymentId)).toBe('completed');
    expect(await refundsOf(paymentId)).toHaveLength(0);
    expect(await ledgerOf(userId)).toHaveLength(0);
    expect(await balanceOf(userId)).toBe(before);
  });

  it('담당하지 않는 부스의 결제는 환불할 수 없다 (403 FORBIDDEN)', async () => {
    const classId = await createClass();
    const userId = trackUser(await createStudent(classId, '한도윤'));
    const boothId = await createBooth(`SRV41 남의 부스 ${unique('o').slice(-4)}`);
    const otherBooth = await createBooth(`SRV41 담당 부스 ${unique('m').slice(-4)}`);
    const menuId = await createMenu(boothId, '라무네', 2000);
    const admin = await createAdmin();

    const paymentId = await createPayment({
      userId,
      boothId,
      no: 1,
      total: 2000,
      paidAt: new Date(),
      items: [{ menuId, name: '라무네', unitPrice: 2000, quantity: 1, amount: 2000 }],
    });

    await expect(
      refundPayment({
        admin: { ...admin, role: 'admin' },
        scope: boothScope([otherBooth]),
        paymentId,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    expect(await statusOf(paymentId)).toBe('completed');
  });

  it('날짜 없이 순위를 보면 바자회 전체 기간으로 집계하고 date 는 null 이다', async () => {
    const classId = await createClass();
    const userId = trackUser(await createStudent(classId, '오하준'));
    const boothId = await createBooth(`SRV41 기간순위 ${unique('q').slice(-4)}`);
    const menuId = await createMenu(boothId, '라무네', 2000);

    await createPayment({
      userId,
      boothId,
      no: 1,
      total: 2000,
      status: 'completed',
      items: [{ menuId, name: '라무네', unitPrice: 2000, quantity: 1, amount: 2000 }],
    });
    await createPayment({
      userId,
      boothId,
      no: 2,
      total: 3000,
      paidAt: new Date(`${BUSINESS_DATE}T06:00:00.000Z`),
      items: [{ menuId, name: '라무네', unitPrice: 3000, quantity: 1, amount: 3000 }],
    });
    // 다른 날 결제는 바자회 기간 밖이면 빠져야 해요.
    await createPayment({
      userId,
      boothId,
      no: 3,
      total: 9000,
      businessDate: '2026-10-30',
      paidAt: new Date('2026-10-30T06:00:00.000Z'),
      items: [{ menuId, name: '라무네', unitPrice: 9000, quantity: 1, amount: 9000 }],
    });

    // 행사 기간을 10월 23~24일로 둔 설정 행을 잠깐 넣어요.
    await createEventPeriod('2026-10-23', '2026-10-24');

    const ranking = await getPaymentRanking(adminScope, { date: undefined });
    const entry = ranking.items.find((item) => item.boothId === boothId);

    expect(ranking.date).toBeNull();
    expect(entry).toMatchObject({ paymentCount: 2, amount: 5000 });
  });

  it('담당 부스 결제는 결제 검토 권한이 없는 반장도 환불할 수 있다', async () => {
    const classId = await createClass();
    const userId = trackUser(await createStudent(classId, '임지호'));
    const boothId = await createBooth(`SRV41 반장 부스 ${unique('l').slice(-4)}`);
    const menuId = await createMenu(boothId, '라무네', 2000);
    const admin = await createAdmin('반장계정');

    const paymentId = await createPayment({
      userId,
      boothId,
      no: 1,
      total: 2000,
      paidAt: new Date(),
      items: [{ menuId, name: '라무네', unitPrice: 2000, quantity: 1, amount: 2000 }],
    });

    const result = await refundPayment({
      admin: { ...admin, role: 'class_leader' },
      scope: boothScope([boothId]),
      paymentId,
    });

    expect(result.status).toBe('refunded');
    expect(result.refundedBy).toEqual({ adminId: admin.id, name: '반장계정' });
    expect(await statusOf(paymentId)).toBe('refunded');
  });

  it('CSV 는 한 번에 읽는 묶음보다 많아도 5,000건 상한 없이 끝까지 내보낸다', async () => {
    const classId = await createClass();
    const userId = trackUser(await createStudent(classId, '서지훈'));
    const boothId = await createBooth(`SRV41 대량 ${unique('e').slice(-4)}`);
    const businessDate = '2026-10-25';
    const count = 1001;

    const values: (string | number | Date)[] = [];
    const tuples: string[] = [];

    for (let no = 1; no <= count; no++) {
      tuples.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      values.push(
        userId,
        boothId,
        'print',
        'completed',
        no,
        1000,
        new Date(`${businessDate}T03:00:00.000Z`),
        businessDate,
        unique('bulk').padEnd(36, '0').slice(0, 36),
        'b'.repeat(64),
      );
    }

    await getPool().query(
      `INSERT INTO payments
         (user_id, booth_id, source, status, payment_no, total_amount, paid_at, business_date, idempotency_key, request_hash)
       VALUES ${tuples.join(', ')}`,
      values,
    );

    const [inserted] = await getPool().execute<(RowDataPacket & { id: number })[]>(
      'SELECT id FROM payments WHERE booth_id = ? AND business_date = ?',
      [boothId, businessDate],
    );
    created.paymentIds.push(...inserted.map((row) => row.id));
    expect(inserted).toHaveLength(count);

    // 5,000건 상한이 아니라 묶음(1,000)으로 나눠 읽어 전부 내보내요.
    const csv = await exportPaymentsCsv(adminScope, exportQuery({ date: businessDate }));
    const lines = csv
      .replace(/^\uFEFF/, '')
      .trimEnd()
      .split('\r\n');

    expect(lines).toHaveLength(count + 1);
  });

  it('환불 10건을 동시에 호출해도 풀이 고갈되지 않고 모두 끝난다', async () => {
    const classId = await createClass();
    const boothId = await createBooth(`SRV41 동시 ${unique('c').slice(-4)}`);
    const menuId = await createMenu(boothId, '라무네', 2000);
    const admin = await createAdmin('동시처리');

    const paymentIds: number[] = [];

    for (let index = 0; index < 10; index++) {
      const userId = trackUser(await createStudent(classId, `동시${index}`));
      paymentIds.push(
        await createPayment({
          userId,
          boothId,
          no: index + 1,
          total: 2000,
          paidAt: new Date(),
          items: [{ menuId, name: '라무네', unitPrice: 2000, quantity: 1, amount: 2000 }],
        }),
      );
    }

    // withTransaction 이 연결을 하나 잡은 뒤 조회가 다른 연결을 빌리면, 여기서 서로를 기다려 멈춰요.
    const results = await Promise.all(
      paymentIds.map((paymentId) =>
        refundPayment({
          admin: { ...admin, role: 'admin' },
          scope: adminScope,
          paymentId,
        }),
      ),
    );

    expect(results).toHaveLength(10);
    for (const result of results) {
      expect(result.status).toBe('refunded');
    }
    for (const paymentId of paymentIds) {
      expect(await statusOf(paymentId)).toBe('refunded');
    }
  });

  it('없는 결제는 404 NOT_FOUND', async () => {
    const admin = await createAdmin();

    await expect(
      refundPayment({
        admin: { ...admin, role: 'admin' },
        scope: adminScope,
        paymentId: 999_999_999,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});
