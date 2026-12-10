import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/transaction.js';
import { allocateDepositCode } from '../../src/repositories/charge.repository.js';
import { createCharge, getCharge } from '../../src/services/charge.service.js';

/**
 * SRV-26 충전 요청 · 상태 조회 — 실제 MySQL 에서.
 *
 * 행 잠금(FOR UPDATE) · 트랜잭션 · 입금 코드 카운터는 진짜 DB 에서만 확인할 수 있어서 DB 테스트로 돌려요.
 * 이 파일은 설정 1행의 입금 계좌 · 한도를 잠깐 바꿔 놓고, 끝나면 원래 값으로 되돌려요.
 */

const created = {
  userIds: [] as number[],
  schoolMemberIds: [] as number[],
  depositAccountIds: [] as number[],
  chargeRequestIds: [] as number[],
};

let settingsId: number;
let originalSettings: {
  depositAccountId: number | null;
  chargeMin: string;
  chargeMax: string | null;
  balanceLimit: string | null;
};

/** 테스트용 금액 한도 (beforeAll 에서 설정 1행에 넣어요) */
const LIMITS = { chargeMin: 1000, chargeMax: 50000, balanceLimit: 60000 };

function unique(prefix: string): string {
  return `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Idempotency-Key 모양의 UUID v4 */
function uuid(): string {
  const hex = (length: number): string =>
    Array.from({ length }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');

  return `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
}

async function insert(table: string, row: Record<string, unknown>): Promise<number> {
  const columns = Object.keys(row);
  const [result] = await getPool().query<ResultSetHeader>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(row),
  );

  return result.insertId;
}

/** 명부에 붙은 학생 회원 (학번 = 입금 코드) */
async function createStudent(options: { creditBalance?: number; studentNo?: string } = {}) {
  const uniqueName = unique('student');
  const classRows = await getPool().query<RowDataPacket[]>(
    'SELECT id FROM classes WHERE deleted_at IS NULL ORDER BY id LIMIT 1',
  );
  const classId = classRows[0][0]?.id as number;

  const schoolMemberId = await insert('school_members', {
    email: `${uniqueName}@sdh.hs.kr`,
    name: '충전학생',
    member_type: 'student',
    class_id: classId,
    student_no: options.studentNo ?? '2299',
    source: 'manual',
  });
  created.schoolMemberIds.push(schoolMemberId);

  const userId = await insert('users', {
    auth_provider: 'google',
    auth_subject: uniqueName,
    name: '충전학생',
    school_member_id: schoolMemberId,
    credit_balance: options.creditBalance ?? 0,
    verified_at: new Date(),
  });
  created.userIds.push(userId);

  return { userId, schoolMemberId };
}

/** 명부에 없는 방문객 회원 (입금 코드는 첫 충전 때 발급) */
async function createVisitor(): Promise<number> {
  const userId = await insert('users', {
    auth_provider: 'kakao',
    auth_subject: unique('visitor'),
    name: '방문객',
    credit_balance: 0,
  });
  created.userIds.push(userId);

  return userId;
}

beforeAll(async () => {
  const pool = getPool();

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, deposit_account_id,
            CAST(charge_min AS CHAR) AS charge_min,
            CAST(charge_max AS CHAR) AS charge_max,
            CAST(balance_limit AS CHAR) AS balance_limit
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
  );

  const settings = rows[0];
  settingsId = settings.id as number;
  originalSettings = {
    depositAccountId: settings.deposit_account_id as number | null,
    chargeMin: settings.charge_min as string,
    chargeMax: settings.charge_max as string | null,
    balanceLimit: settings.balance_limit as string | null,
  };

  const depositAccountId = await insert('deposit_accounts', {
    bank_name: '충전테스트은행',
    account_no: '000-1111-2222-33',
    holder_name: '충전테스트 학생회',
  });
  created.depositAccountIds.push(depositAccountId);

  await pool.execute(
    `UPDATE bazaar_settings
     SET deposit_account_id = ?, charge_min = ?, charge_max = ?, balance_limit = ?
     WHERE id = ?`,
    [depositAccountId, LIMITS.chargeMin, LIMITS.chargeMax, LIMITS.balanceLimit, settingsId],
  );
});

afterAll(async () => {
  const pool = getPool();

  // 설정 1행을 원래 값으로 되돌려요. (다른 DB 테스트가 기본 설정을 기대해요)
  await pool.execute(
    `UPDATE bazaar_settings
     SET deposit_account_id = ?, charge_min = ?, charge_max = ?, balance_limit = ?
     WHERE id = ?`,
    [
      originalSettings.depositAccountId,
      originalSettings.chargeMin,
      originalSettings.chargeMax,
      originalSettings.balanceLimit,
      settingsId,
    ],
  );

  if (created.userIds.length > 0) {
    const placeholders = created.userIds.map(() => '?').join(', ');
    await pool.execute(`DELETE FROM charge_requests WHERE user_id IN (${placeholders})`, [
      ...created.userIds,
    ]);
    await pool.execute(`DELETE FROM users WHERE id IN (${placeholders})`, [...created.userIds]);
  }
  if (created.schoolMemberIds.length > 0) {
    const placeholders = created.schoolMemberIds.map(() => '?').join(', ');
    await pool.execute(`DELETE FROM school_members WHERE id IN (${placeholders})`, [
      ...created.schoolMemberIds,
    ]);
  }
  if (created.depositAccountIds.length > 0) {
    const placeholders = created.depositAccountIds.map(() => '?').join(', ');
    await pool.execute(`DELETE FROM deposit_accounts WHERE id IN (${placeholders})`, [
      ...created.depositAccountIds,
    ]);
  }

  await closePool();
});

describe('POST /credits/charge (DB)', () => {
  it('요청을 pending 으로 넣고 입금자명 · 계좌 · 시각을 그대로 돌려준다', async () => {
    const { userId } = await createStudent({ studentNo: '2299' });
    const key = uuid();

    const result = await createCharge({ userId, amount: 10000, idempotencyKey: key });

    expect(result.created).toBe(true);
    expect(result.request).toMatchObject({
      amount: 10000,
      status: 'pending',
      depositorName: '2299 충전학생',
      depositAccount: {
        bank: '충전테스트은행',
        accountNo: '000-1111-2222-33',
        holder: '충전테스트 학생회',
      },
      reason: null,
      approvedAt: null,
      rejectedAt: null,
    });
    expect(result.request.id).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(result.request.requestedAt))).toBe(false);

    const [rows] = await getPool().query<RowDataPacket[]>(
      `SELECT status, depositor_name, depositor_name_normalized, idempotency_key,
              CAST(amount AS CHAR) AS amount
       FROM charge_requests
       WHERE id = ?`,
      [result.request.id],
    );

    expect(rows[0]).toMatchObject({
      status: 'pending',
      depositor_name: '2299 충전학생',
      depositor_name_normalized: '2299충전학생',
      idempotency_key: key,
      amount: '10000',
    });
  });

  it('처리 중인 요청이 있으면 새로 만들지 않고 같은 요청을 돌려준다 (한 사람 대기 요청 하나)', async () => {
    const { userId } = await createStudent({ studentNo: '2298' });

    const first = await createCharge({ userId, amount: 5000, idempotencyKey: uuid() });
    const second = await createCharge({ userId, amount: 20000, idempotencyKey: uuid() });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.request.id).toBe(first.request.id);
    expect(second.request.amount).toBe(5000);

    const [rows] = await getPool().query<RowDataPacket[]>(
      'SELECT COUNT(*) AS count FROM charge_requests WHERE user_id = ?',
      [userId],
    );
    expect(Number(rows[0].count)).toBe(1);
  });

  it('동시에 온 두 요청도 하나만 만들고 같은 요청을 돌려준다 (회원 행 잠금)', async () => {
    const { userId } = await createStudent({ studentNo: '2297' });

    const [a, b] = await Promise.all([
      createCharge({ userId, amount: 7000, idempotencyKey: uuid() }),
      createCharge({ userId, amount: 7000, idempotencyKey: uuid() }),
    ]);

    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.request.id).toBe(b.request.id);

    const [rows] = await getPool().query<RowDataPacket[]>(
      'SELECT COUNT(*) AS count FROM charge_requests WHERE user_id = ?',
      [userId],
    );
    expect(Number(rows[0].count)).toBe(1);
  });

  it('금액이 최소 · 최대 · 보유 한도를 벗어나면 400 VALIDATION_FAILED · fields.amount', async () => {
    const { userId } = await createStudent({ studentNo: '2296', creditBalance: 58000 });

    await expect(
      createCharge({ userId, amount: LIMITS.chargeMin - 1, idempotencyKey: uuid() }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      fields: { amount: '1,000원부터 충전할 수 있어요.' },
    });

    await expect(
      createCharge({ userId, amount: LIMITS.chargeMax + 1, idempotencyKey: uuid() }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      fields: { amount: '한 번에 50,000원까지 충전할 수 있어요.' },
    });

    // 잔액 58,000 → 한도 60,000 이라 2,000원까지
    await expect(
      createCharge({ userId, amount: 5000, idempotencyKey: uuid() }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      fields: { amount: '보유 한도 때문에 2,000원까지 충전할 수 있어요.' },
    });

    const [rows] = await getPool().query<RowDataPacket[]>(
      'SELECT COUNT(*) AS count FROM charge_requests WHERE user_id = ?',
      [userId],
    );
    expect(Number(rows[0].count)).toBe(0);
  });

  it('방문객은 첫 충전 때 V 코드를 발급받아 회원에 남고, 그 코드로 입금자명을 만든다', async () => {
    const userId = await createVisitor();

    const result = await createCharge({ userId, amount: 3000, idempotencyKey: uuid() });

    expect(result.created).toBe(true);
    expect(result.request.depositorName).toMatch(/^V\d{4} 방문객$/);

    const [rows] = await getPool().query<RowDataPacket[]>(
      'SELECT deposit_code FROM users WHERE id = ?',
      [userId],
    );
    const code = rows[0].deposit_code as string;

    expect(code).toMatch(/^V\d{4}$/);
    expect(result.request.depositorName).toBe(`${code} 방문객`);
  });

  it('없는 회원이면 404 NOT_FOUND', async () => {
    await expect(
      createCharge({ userId: 999999999, amount: 10000, idempotencyKey: uuid() }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

describe('GET /credits/charge/{id} (DB)', () => {
  it('내 요청은 상태와 함께 돌려주고, 남의 요청 · 지운 요청은 404', async () => {
    const { userId } = await createStudent({ studentNo: '2295' });
    const otherUserId = await createVisitor();

    const createdRequest = await createCharge({ userId, amount: 12000, idempotencyKey: uuid() });

    const mine = await getCharge(userId, createdRequest.request.id);
    expect(mine).toEqual(createdRequest.request);

    await expect(getCharge(otherUserId, createdRequest.request.id)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });

    await getPool().execute(
      'UPDATE charge_requests SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [createdRequest.request.id],
    );

    await expect(getCharge(userId, createdRequest.request.id)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});

describe('입금 코드 발급 (DB)', () => {
  it('동시에 발급해도 서로 다른 V 코드를 주고, 번호가 겹치지 않는다', async () => {
    const codes = await Promise.all([
      withTransaction((connection) => allocateDepositCode(connection)),
      withTransaction((connection) => allocateDepositCode(connection)),
      withTransaction((connection) => allocateDepositCode(connection)),
    ]);

    expect(new Set(codes).size).toBe(3);
    for (const code of codes) {
      expect(code).toMatch(/^V\d{4}$/);
    }
  });
});
