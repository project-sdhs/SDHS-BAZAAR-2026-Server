import type { ResultSetHeader } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { getCreditSummary, getTransactions } from '../../src/services/credit-history.service.js';

/**
 * SRV-25 크레딧 잔액 · 거래 내역 — 실제 MySQL 에서.
 *
 * 잔액 · 사용액 계산과 원장 + 승인 전 충전 요청을 합친 페이지 이어 받기는 SQL(UNION · LEFT JOIN ·
 * keyset)이 맞아야 해서 DB 테스트로 확인해요. CI 는 MySQL 8.0 을 띄우고 이 파일을 돌려요.
 */

const created = {
  userIds: [] as number[],
  adminIds: [] as number[],
  boothIds: [] as number[],
  depositAccountIds: [] as number[],
  chargeRequestIds: [] as number[],
  paymentIds: [] as number[],
  refundIds: [] as number[],
  menuIds: [] as number[],
  ledgerIds: [] as number[],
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

async function createUser(creditBalance: number): Promise<number> {
  const id = await insert('users', {
    auth_provider: 'google',
    auth_subject: unique('sub'),
    name: '테스트 회원',
    credit_balance: creditBalance,
  });
  created.userIds.push(id);
  return id;
}

/** 원장 한 줄을 직접 넣어요. (원장을 남기는 일은 SRV-44 가 해요 — 여기서는 읽기만 확인) */
async function addLedger(row: {
  userId: number;
  entryType: 'charge' | 'payment' | 'refund' | 'adjustment';
  amount: number;
  balanceAfter: number;
  createdAt?: Date;
  chargeRequestId?: number;
  paymentId?: number;
  paymentRefundId?: number;
  adjustedByAdminId?: number;
  reason?: string;
}): Promise<number> {
  const id = await insert('credit_ledger_entries', {
    user_id: row.userId,
    entry_type: row.entryType,
    amount: row.amount,
    balance_after: row.balanceAfter,
    created_at: row.createdAt ?? new Date(),
    charge_request_id: row.chargeRequestId ?? null,
    payment_id: row.paymentId ?? null,
    payment_refund_id: row.paymentRefundId ?? null,
    adjusted_by_admin_id: row.adjustedByAdminId ?? null,
    reason: row.reason ?? null,
  });
  created.ledgerIds.push(id);
  return id;
}

let boothId: number;
let menuId: number;
let depositAccountId: number;
let adminId: number;
let paymentNo = 0;

async function createPayment(
  userId: number,
  totalAmount: number,
  status: 'completed' | 'refunded' = 'completed',
): Promise<number> {
  paymentNo += 1;
  const id = await insert('payments', {
    user_id: userId,
    booth_id: boothId,
    status,
    payment_no: paymentNo,
    total_amount: totalAmount,
    business_date: '2027-11-20',
    idempotency_key: unique('payment-key').padEnd(36, '0').slice(0, 36),
    request_hash: 'a'.repeat(64),
  });
  created.paymentIds.push(id);
  return id;
}

async function addPaymentItem(
  paymentId: number,
  lineNo: number,
  menuName: string,
  unitPrice: number,
  quantity: number,
): Promise<void> {
  await insert('payment_items', {
    payment_id: paymentId,
    menu_id: menuId,
    line_no: lineNo,
    menu_name: menuName,
    unit_price: unitPrice,
    quantity,
    amount: unitPrice * quantity,
  });
}

async function createChargeRequest(
  userId: number,
  amount: number,
  status: 'pending' | 'approved' | 'rejected' | 'needs_review',
  createdAt: Date,
): Promise<number> {
  const id = await insert('charge_requests', {
    user_id: userId,
    deposit_account_id: depositAccountId,
    idempotency_key: unique('charge-key').padEnd(36, '0').slice(0, 36),
    amount,
    status,
    depositor_name: '2205 이재원',
    depositor_name_normalized: '2205이재원',
    created_at: createdAt,
    approved_at: status === 'approved' ? new Date('2027-11-20T09:10:00.000Z') : null,
    rejected_at: status === 'rejected' ? new Date('2027-11-20T09:10:00.000Z') : null,
  });
  created.chargeRequestIds.push(id);
  return id;
}

async function markRefunded(paymentId: number): Promise<number> {
  await getPool().execute('UPDATE payments SET status = ? WHERE id = ?', ['refunded', paymentId]);
  const id = await insert('payment_refunds', {
    payment_id: paymentId,
    refunded_by_admin_id: adminId,
  });
  created.refundIds.push(id);
  return id;
}

/** 테스트 기준 사용자 · 부스 · 관리자 · 입금 계좌 · 원장 5줄 · 충전 요청 4줄을 만들어요. */
let userId: number;
let otherUserId: number;
let adjustmentEntryId: number;

/** 시각을 고정한 기준 (UTC). 최신 순서를 흔들리지 않게 해요. */
const at = (hhmmss: string): Date => new Date(`2027-11-20T${hhmmss}.000Z`);

beforeAll(async () => {
  adminId = await insert('admin_accounts', {
    email: `${unique('admin')}@example.com`,
    name: '담당 선생님',
    role: 'admin',
  });
  created.adminIds.push(adminId);

  depositAccountId = await insert('deposit_accounts', {
    bank_name: '테스트은행',
    account_no: '000-0000-0000',
    holder_name: '바자회',
  });
  created.depositAccountIds.push(depositAccountId);

  boothId = await insert('booths', {
    name: '3-1 로제떡볶이',
    type: 'special',
    open_time: '10:00:00',
    close_time: '15:00:00',
    booth_code: '654321',
  });
  created.boothIds.push(boothId);

  menuId = await insert('menus', {
    booth_id: boothId,
    name: '로제떡볶이',
    price: 2000,
    sort_order: 1,
  });
  created.menuIds.push(menuId);

  // 잔액 3000 이 되는 순서: 충전 +10000 → 결제1 -3500 → 조정 -5000 → 환불1 +3500 → 결제2 -2000
  userId = await createUser(3000);

  const chargeRequestId = await createChargeRequest(userId, 10000, 'approved', at('08:00:00'));
  // 승인 전 충전 요청 — 원장 행이 없어서 거래 내역이 충전 요청에서 직접 읽어요.
  await createChargeRequest(userId, 1000, 'pending', at('07:30:00'));
  await createChargeRequest(userId, 2000, 'needs_review', at('07:00:00'));
  await createChargeRequest(userId, 4000, 'rejected', at('06:30:00'));

  await addLedger({
    userId,
    entryType: 'charge',
    amount: 10000,
    balanceAfter: 10000,
    createdAt: at('08:00:00'),
    chargeRequestId,
  });

  const paymentId = await createPayment(userId, 3500);
  await addPaymentItem(paymentId, 1, '로제떡볶이', 2000, 1);
  await addPaymentItem(paymentId, 2, '주먹밥', 1500, 1);
  await addLedger({
    userId,
    entryType: 'payment',
    amount: -3500,
    balanceAfter: 6500,
    createdAt: at('08:30:00'),
    paymentId,
  });

  adjustmentEntryId = await addLedger({
    userId,
    entryType: 'adjustment',
    amount: -5000,
    balanceAfter: 1500,
    createdAt: at('09:00:00'),
    adjustedByAdminId: adminId,
    reason: '같은 입금으로 두 번 승인된 충전 정정',
  });

  const refundId = await markRefunded(paymentId);
  await addLedger({
    userId,
    entryType: 'refund',
    amount: 3500,
    balanceAfter: 5000,
    createdAt: at('09:30:00'),
    paymentRefundId: refundId,
  });

  const secondPaymentId = await createPayment(userId, 2000);
  await addPaymentItem(secondPaymentId, 1, '치즈 타코야끼 6알', 2000, 1);
  await addLedger({
    userId,
    entryType: 'payment',
    amount: -2000,
    balanceAfter: 3000,
    createdAt: at('10:00:00'),
    paymentId: secondPaymentId,
  });

  // 다른 회원의 원장 항목은 보이면 안 돼요.
  otherUserId = await createUser(1000);
  await addLedger({ userId: otherUserId, entryType: 'charge', amount: 1000, balanceAfter: 1000 });
}, 30_000);

afterAll(async () => {
  const ids = (values: number[]) => (values.length > 0 ? values : [0]);

  await getPool().query('DELETE FROM credit_ledger_entries WHERE user_id IN (?)', [
    ids(created.userIds),
  ]);
  await getPool().query('DELETE FROM payment_refunds WHERE id IN (?)', [ids(created.refundIds)]);
  await getPool().query('DELETE FROM payment_items WHERE payment_id IN (?)', [
    ids(created.paymentIds),
  ]);
  await getPool().query('DELETE FROM payments WHERE id IN (?)', [ids(created.paymentIds)]);
  await getPool().query('DELETE FROM charge_requests WHERE id IN (?)', [
    ids(created.chargeRequestIds),
  ]);
  await getPool().query('DELETE FROM users WHERE id IN (?)', [ids(created.userIds)]);
  await getPool().query('DELETE FROM menus WHERE id IN (?)', [ids(created.menuIds)]);
  await getPool().query('DELETE FROM booths WHERE id IN (?)', [ids(created.boothIds)]);
  await getPool().query('DELETE FROM deposit_accounts WHERE id IN (?)', [
    ids(created.depositAccountIds),
  ]);
  await getPool().query('DELETE FROM admin_accounts WHERE id IN (?)', [ids(created.adminIds)]);

  await closePool();
});

describe('GET /me/credit (DB)', () => {
  it('잔액 · 사용액(결제 − 환불) · 처리 중 충전 금액을 한 번에 읽는다', async () => {
    const summary = await getCreditSummary(userId);

    expect(summary.balance).toBe(3000);
    // 결제 3500 + 2000 = 5500 에서 환불 3500 을 뺀 2000. (조정은 쓴 돈이 아니에요)
    expect(summary.used).toBe(2000);
    // pending 1000 + needs_review 2000. 승인 · 반려된 요청은 빼요.
    expect(summary.pendingChargeAmount).toBe(3000);
    expect(Number.isNaN(Date.parse(summary.asOf))).toBe(false);
  });

  it('탈퇴한 회원이면 404 NOT_FOUND', async () => {
    const deletedUserId = await createUser(0);
    await getPool().execute('UPDATE users SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
      deletedUserId,
    ]);

    await expect(getCreditSummary(deletedUserId)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});

describe('GET /transactions (DB)', () => {
  it('원장과 승인 전 충전 요청을 (시각, id) 최신 순으로 합치고 첫 페이지에 합계를 넣는다', async () => {
    const page = await getTransactions({ userId, limit: 30 });

    expect(page.nextCursor).toBeNull();
    expect(page.items.map((item) => item.id)).toEqual([
      `payment-${created.paymentIds[1]}`,
      `refund-${created.refundIds[0]}`,
      `adjustment-${adjustmentEntryId}`,
      `payment-${created.paymentIds[0]}`,
      `charge-${created.chargeRequestIds[0]}`,
      `charge-${created.chargeRequestIds[1]}`,
      `charge-${created.chargeRequestIds[2]}`,
      `charge-${created.chargeRequestIds[3]}`,
    ]);

    // 승인된 충전은 원장 한 줄로만 나와요. (충전 요청과 겹치지 않아요)
    expect(
      page.items.filter((item) => item.id === `charge-${created.chargeRequestIds[0]}`),
    ).toHaveLength(1);

    const [
      secondPayment,
      refund,
      adjustment,
      firstPayment,
      charge,
      pending,
      needsReview,
      rejected,
    ] = page.items;

    expect(secondPayment).toMatchObject({
      type: 'purchase',
      title: '3-1 로제떡볶이',
      subtitle: '치즈 타코야끼 6알',
      status: 'completed',
      amount: -2000,
      refId: created.paymentIds[1],
    });
    expect(refund).toMatchObject({
      type: 'refund',
      title: '3-1 로제떡볶이',
      subtitle: '로제떡볶이 외 1개 환불',
      status: 'completed',
      amount: 3500,
      // 환불 행 id 가 아니라 원래 결제 id 예요.
      refId: created.paymentIds[0],
    });
    expect(adjustment).toMatchObject({
      type: 'adjustment',
      title: '크레딧 조정',
      subtitle: '같은 입금으로 두 번 승인된 충전 정정',
      status: 'completed',
      amount: -5000,
      refId: adjustmentEntryId,
    });
    expect(firstPayment).toMatchObject({
      type: 'purchase',
      subtitle: '로제떡볶이 외 1개',
      // 환불된 결제는 상태로 알 수 있어요.
      status: 'refunded',
      amount: -3500,
    });
    expect(charge).toMatchObject({
      type: 'charge',
      title: '크레딧 충전',
      subtitle: '입금자명 2205 이재원',
      status: 'approved',
      amount: 10000,
    });

    // 승인 전 충전 요청도 상태 · 금액을 볼 수 있어요.
    expect(pending).toMatchObject({ type: 'charge', status: 'pending', amount: 1000 });
    expect(needsReview).toMatchObject({ type: 'charge', status: 'needs_review', amount: 2000 });
    expect(rejected).toMatchObject({ type: 'charge', status: 'rejected', amount: 4000 });

    // 첫 페이지 합계: 승인된 충전 10000, 결제 5500 − 환불 3500 = 2000
    expect(page.summary).toEqual({ chargeTotal: 10000, useTotal: 2000 });
  });

  it('type=purchase 는 결제와 환불을 함께 돌려준다', async () => {
    const purchases = await getTransactions({ userId, limit: 30, type: 'purchase' });

    expect(purchases.items.map((item) => [item.type, item.amount])).toEqual([
      ['purchase', -2000],
      ['refund', 3500],
      ['purchase', -3500],
    ]);
    // 첫 페이지라 합계가 붙어요.
    expect(purchases.summary).toEqual({ chargeTotal: 10000, useTotal: 2000 });
  });

  it('type=charge 는 승인된 충전과 승인 전 요청을 함께 돌려준다', async () => {
    const charges = await getTransactions({ userId, limit: 30, type: 'charge' });

    expect(charges.items.map((item) => item.status)).toEqual([
      'approved',
      'pending',
      'needs_review',
      'rejected',
    ]);
    expect(charges.items.every((item) => item.type === 'charge')).toBe(true);
  });

  it('cursor 로 다음 페이지를 이어 받고, 빠지거나 겹치는 줄이 없다', async () => {
    const all = await getTransactions({ userId, limit: 30 });

    const first = await getTransactions({ userId, limit: 3 });
    expect(first.items.map((item) => item.id)).toEqual(
      all.items.slice(0, 3).map((item) => item.id),
    );
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    // 다음 페이지는 합계를 다시 세지 않아요.
    expect(first.summary).toEqual({ chargeTotal: 10000, useTotal: 2000 });

    const second = await getTransactions({
      userId,
      limit: 3,
      cursor: first.nextCursor ?? '',
    });
    expect(second.items.map((item) => item.id)).toEqual(
      all.items.slice(3, 6).map((item) => item.id),
    );
    expect(second.summary).toBeNull();

    const third = await getTransactions({ userId, limit: 3, cursor: second.nextCursor ?? '' });
    expect(third.items.map((item) => item.id)).toEqual(all.items.slice(6).map((item) => item.id));
    expect(third.nextCursor).toBeNull();

    // 세 페이지를 이어 붙이면 처음 한 번에 읽은 목록과 같아요.
    expect([...first.items, ...second.items, ...third.items]).toEqual(all.items);
    expect(all.items.map((item) => item.occurredAt)).toEqual(
      [...all.items]
        .map((item) => item.occurredAt)
        .sort()
        .reverse(),
    );
  });

  it('같은 시각에 원장과 충전 요청이 섞여도 cursor 가 줄을 빠뜨리거나 겹치지 않는다', async () => {
    const tieUserId = await createUser(1000);
    const sameTime = at('05:00:00');

    const ledgerId = await addLedger({
      userId: tieUserId,
      entryType: 'charge',
      amount: 1000,
      balanceAfter: 1000,
      createdAt: sameTime,
    });
    const requestId = await createChargeRequest(tieUserId, 500, 'pending', sameTime);

    const page = await getTransactions({ userId: tieUserId, limit: 30 });
    expect(page.items).toHaveLength(2);
    expect([...page.items.map((item) => item.occurredAt)]).toEqual([
      sameTime.toISOString(),
      sameTime.toISOString(),
    ]);

    // 한 줄씩 끊어 읽어도 두 줄이 한 번씩만 나와요.
    const first = await getTransactions({ userId: tieUserId, limit: 1 });
    const second = await getTransactions({
      userId: tieUserId,
      limit: 1,
      cursor: first.nextCursor ?? '',
    });

    expect([...first.items, ...second.items]).toEqual(page.items);
    expect(second.nextCursor).toBeNull();
    // 두 출처가 모두 한 번씩 나와요. (같은 시각이면 출처 id 가 큰 줄이 먼저)
    expect(new Set([...first.items, ...second.items].map((item) => item.refId))).toEqual(
      new Set([ledgerId, requestId]),
    );
  });

  it('지운 원장 항목은 보이지 않는다', async () => {
    const deletedUserId = await createUser(0);
    const keptId = await addLedger({
      userId: deletedUserId,
      entryType: 'charge',
      amount: 1000,
      balanceAfter: 1000,
    });
    const removedId = await addLedger({
      userId: deletedUserId,
      entryType: 'charge',
      amount: 2000,
      balanceAfter: 3000,
    });
    await getPool().execute(
      'UPDATE credit_ledger_entries SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [removedId],
    );

    const page = await getTransactions({ userId: deletedUserId, limit: 30 });

    expect(page.items.map((item) => item.refId)).toEqual([keptId]);
  });

  it('메뉴가 없는 결제 줄은 subtitle 이 null 이다', async () => {
    const emptyUserId = await createUser(0);
    const paymentId = await createPayment(emptyUserId, 1000);
    await addLedger({
      userId: emptyUserId,
      entryType: 'payment',
      amount: -1000,
      balanceAfter: 0,
      paymentId,
    });

    const page = await getTransactions({ userId: emptyUserId, limit: 30 });

    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      type: 'purchase',
      title: '3-1 로제떡볶이',
      subtitle: null,
    });
    expect(page.summary).toEqual({ chargeTotal: 0, useTotal: 1000 });
  });
});
