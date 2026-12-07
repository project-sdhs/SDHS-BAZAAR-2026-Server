import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  recordAdjustmentInTransaction,
  recordChargeInTransaction,
  recordPaymentInTransaction,
  recordRefundInTransaction,
} from '../../src/services/credit.service.js';

/**
 * SRV-44 크레딧 원장 공통 함수 — 실제 MySQL 에서.
 * 트랜잭션 · 행 잠금 · 잔액 순서는 진짜 DB 에서만 확인할 수 있어서 DB 테스트로 돌려요.
 */

const created = {
  userIds: [] as number[],
  adminIds: [] as number[],
  boothIds: [] as number[],
  depositAccountIds: [] as number[],
  depositImportIds: [] as number[],
  bankDepositIds: [] as number[],
  chargeRequestIds: [] as number[],
  paymentIds: [] as number[],
  refundIds: [] as number[],
};

// 서비스는 트랜잭션을 직접 열지 않아요. DB 테스트에서는 호출자가 여는 것처럼 감싸서 불러요.
const recordCharge = (input: Parameters<typeof recordChargeInTransaction>[1]) =>
  withTransaction((connection) => recordChargeInTransaction(connection, input));
const recordPayment = (input: Parameters<typeof recordPaymentInTransaction>[1]) =>
  withTransaction((connection) => recordPaymentInTransaction(connection, input));
const recordRefund = (input: Parameters<typeof recordRefundInTransaction>[1]) =>
  withTransaction((connection) => recordRefundInTransaction(connection, input));
const recordAdjustment = (input: Parameters<typeof recordAdjustmentInTransaction>[1]) =>
  withTransaction((connection) => recordAdjustmentInTransaction(connection, input));

let boothId: number;
let depositAccountId: number;
let paymentNo = 0;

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

async function createAdmin(): Promise<number> {
  const id = await insert('admin_accounts', {
    email: `${unique('admin')}@example.com`,
    name: '담당 선생님',
    role: 'admin',
  });
  created.adminIds.push(id);
  return id;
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

/** 승인된 충전 요청에 연결할 은행 입금 한 건을 만들어요. (규칙 19 · 20) */
async function createBankDeposit(amount: number): Promise<number> {
  const adminId = await createAdmin();
  const importId = await insert('deposit_imports', {
    deposit_account_id: depositAccountId,
    original_filename: `${unique('deposit')}.csv`,
    file_size_bytes: 100,
    file_sha256: 'b'.repeat(64),
    uploaded_by_admin_id: adminId,
  });
  created.depositImportIds.push(importId);

  const id = await insert('bank_deposits', {
    deposit_import_id: importId,
    csv_line_no: 2,
    deposit_account_id: depositAccountId,
    deposited_at: new Date('2027-11-20T01:00:00.000Z'),
    depositor_name: '테스트 회원',
    depositor_name_normalized: '테스트회원',
    amount,
  });
  created.bankDepositIds.push(id);
  return id;
}

async function createChargeRequest(
  userId: number,
  amount: number,
  status: 'pending' | 'approved' = 'approved',
): Promise<number> {
  const id = await insert('charge_requests', {
    user_id: userId,
    deposit_account_id: depositAccountId,
    idempotency_key: unique('charge-key').padEnd(36, '0').slice(0, 36),
    amount,
    status,
    depositor_name: '테스트 회원',
    depositor_name_normalized: '테스트회원',
    approved_at: status === 'approved' ? new Date('2027-11-20T01:01:00.000Z') : null,
    // 규칙 19 · 20: approved 는 입금과 연결되고 입금 금액 = 요청 금액이에요.
    bank_deposit_id: status === 'approved' ? await createBankDeposit(amount) : null,
  });
  created.chargeRequestIds.push(id);
  return id;
}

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

/** 결제를 환불 상태로 바꾸고 환불 행을 만들어요. (환불 티켓이 하는 일을 테스트에서 대신) */
async function markRefunded(paymentId: number, adminId: number): Promise<number> {
  await getPool().execute('UPDATE payments SET status = ? WHERE id = ?', ['refunded', paymentId]);
  const id = await insert('payment_refunds', {
    payment_id: paymentId,
    refunded_by_admin_id: adminId,
  });
  created.refundIds.push(id);
  return id;
}

interface LedgerRow extends RowDataPacket {
  id: number;
  entry_type: string;
  amount: number;
  balance_after: number;
  charge_request_id: number | null;
  payment_id: number | null;
  payment_refund_id: number | null;
  adjusted_by_admin_id: number | null;
  reason: string | null;
}

async function ledgerOf(userId: number): Promise<LedgerRow[]> {
  const [rows] = await getPool().execute<LedgerRow[]>(
    `SELECT id, entry_type, amount, balance_after,
            charge_request_id, payment_id, payment_refund_id, adjusted_by_admin_id, reason
     FROM credit_ledger_entries
     WHERE user_id = ? AND deleted_at IS NULL
     ORDER BY id`,
    [userId],
  );
  return rows;
}

interface IssueRow extends RowDataPacket {
  issue_type: string;
  user_id: number | null;
  charge_request_id: number | null;
}

/** queries/<file> 의 대사 쿼리를 그대로 돌려요. (정상이면 0행) */
async function runQueryFile(file: string): Promise<IssueRow[]> {
  const sql = await readFile(path.join(process.cwd(), 'queries', file), 'utf8');
  const [rows] = await getPool().query<IssueRow[]>(sql);
  return rows;
}

async function balanceOf(userId: number): Promise<number> {
  const [rows] = await getPool().execute<(RowDataPacket & { credit_balance: number })[]>(
    'SELECT credit_balance FROM users WHERE id = ?',
    [userId],
  );
  return Number(rows[0].credit_balance);
}

beforeAll(async () => {
  depositAccountId = await insert('deposit_accounts', {
    bank_name: '테스트은행',
    account_no: '000-0000-0000',
    holder_name: '바자회',
  });
  created.depositAccountIds.push(depositAccountId);

  boothId = await insert('booths', {
    name: '테스트 부스',
    type: 'special',
    open_time: '10:00:00',
    close_time: '15:00:00',
    booth_code: '654321',
  });
  created.boothIds.push(boothId);
}, 30_000);

afterAll(async () => {
  const ids = (values: number[]) => (values.length > 0 ? values : [0]);

  await getPool().query('DELETE FROM credit_ledger_entries WHERE user_id IN (?)', [
    ids(created.userIds),
  ]);
  await getPool().query('DELETE FROM payment_refunds WHERE id IN (?)', [ids(created.refundIds)]);
  await getPool().query('DELETE FROM payments WHERE id IN (?)', [ids(created.paymentIds)]);
  await getPool().query('DELETE FROM charge_requests WHERE id IN (?)', [
    ids(created.chargeRequestIds),
  ]);
  await getPool().query('DELETE FROM users WHERE id IN (?)', [ids(created.userIds)]);
  await getPool().query('DELETE FROM booths WHERE id IN (?)', [ids(created.boothIds)]);
  await getPool().query('DELETE FROM bank_deposits WHERE id IN (?)', [ids(created.bankDepositIds)]);
  await getPool().query('DELETE FROM deposit_imports WHERE id IN (?)', [
    ids(created.depositImportIds),
  ]);
  await getPool().query('DELETE FROM deposit_accounts WHERE id IN (?)', [
    ids(created.depositAccountIds),
  ]);
  await getPool().query('DELETE FROM admin_accounts WHERE id IN (?)', [ids(created.adminIds)]);

  await closePool();
});

describe('SRV-44 충전 · 결제 · 환불 원장 (DB)', () => {
  it('충전을 승인하면 원장 한 줄과 잔액이 같은 트랜잭션에서 바뀐다', async () => {
    const userId = await createUser(0);
    const chargeRequestId = await createChargeRequest(userId, 10000);

    const result = await recordCharge({ userId, chargeRequestId });

    expect(result).toMatchObject({
      userId,
      entryType: 'charge',
      amount: 10000,
      balanceAfter: 10000,
    });

    const entries = await ledgerOf(userId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entry_type: 'charge',
      amount: 10000,
      balance_after: 10000,
      charge_request_id: chargeRequestId,
      payment_id: null,
      payment_refund_id: null,
      adjusted_by_admin_id: null,
    });
    expect(await balanceOf(userId)).toBe(10000);
  });

  it('충전 → 결제 2건 → 환불을 차례로 남기면 원장 사슬과 잔액이 맞는다', async () => {
    const userId = await createUser(0);
    const adminId = await createAdmin();
    const chargeRequestId = await createChargeRequest(userId, 10000);
    const paidPaymentId = await createPayment(userId, 3000);
    const refundedPaymentId = await createPayment(userId, 2000);

    await recordCharge({ userId, chargeRequestId });
    await recordPayment({ userId, paymentId: paidPaymentId });
    await recordPayment({ userId, paymentId: refundedPaymentId });

    const refundId = await markRefunded(refundedPaymentId, adminId);
    await recordRefund({ userId, paymentRefundId: refundId });

    const entries = await ledgerOf(userId);
    expect(entries.map((entry) => [entry.entry_type, entry.amount, entry.balance_after])).toEqual([
      ['charge', 10000, 10000],
      ['payment', -3000, 7000],
      ['payment', -2000, 5000],
      ['refund', 2000, 7000],
    ]);
    expect(await balanceOf(userId)).toBe(7000);

    // 대사 쿼리(queries/01 · 02 · 03)가 이 회원에 대해 아무 문제도 찾지 않아야 해요.
    for (const file of [
      '01_credit_ledger_balance_check.sql',
      '02_credit_ledger_missing_entries.sql',
      '03_credit_ledger_duplicate_and_amount_check.sql',
      '08_charge_request_check.sql',
    ]) {
      const rows = await runQueryFile(file);
      const mine = rows.filter((row) => Number(row.user_id) === userId);
      expect(mine, file).toEqual([]);
    }
  });

  it('잔액이 모자라면 409 로 막고 원장도 잔액도 건드리지 않는다', async () => {
    const userId = await createUser(1000);
    const paymentId = await createPayment(userId, 3000);

    await expect(recordPayment({ userId, paymentId })).rejects.toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CREDIT',
      extra: { balance: 1000, total: 3000, shortfall: 2000 },
    });

    expect(await ledgerOf(userId)).toEqual([]);
    expect(await balanceOf(userId)).toBe(1000);
  });

  it('중간에 실패하면 원장과 잔액이 함께 롤백된다', async () => {
    const userId = await createUser(0);
    const chargeRequestId = await createChargeRequest(userId, 10000);

    await expect(
      withTransaction(async (connection) => {
        await recordChargeInTransaction(connection, { userId, chargeRequestId });
        throw new Error('중간에 실패');
      }),
    ).rejects.toThrow('중간에 실패');

    expect(await ledgerOf(userId)).toEqual([]);
    expect(await balanceOf(userId)).toBe(0);
  });

  it('같은 충전 요청을 두 번 기록하면 두 번째는 409 이고 원장은 한 줄만 남는다', async () => {
    const userId = await createUser(0);
    const chargeRequestId = await createChargeRequest(userId, 10000);

    await recordCharge({ userId, chargeRequestId });

    await expect(recordCharge({ userId, chargeRequestId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toHaveLength(1);
    expect(await balanceOf(userId)).toBe(10000);
  });

  it('승인됐지만 은행 입금이 연결되지 않은 요청은 409 이고 원장을 남기지 않는다 (규칙 19)', async () => {
    const userId = await createUser(0);
    const chargeRequestId = await createChargeRequest(userId, 10000);
    await getPool().execute('UPDATE charge_requests SET bank_deposit_id = NULL WHERE id = ?', [
      chargeRequestId,
    ]);

    await expect(recordCharge({ userId, chargeRequestId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toEqual([]);
    expect(await balanceOf(userId)).toBe(0);

    // 대사 08 이 이 요청을 APPROVED_WITHOUT_DEPOSIT 으로 잡아요. (원장 함수가 먼저 막아 둠)
    const issues = await runQueryFile('08_charge_request_check.sql');
    expect(
      issues
        .filter((issue) => Number(issue.charge_request_id) === chargeRequestId)
        .map((issue) => issue.issue_type),
    ).toContain('APPROVED_WITHOUT_DEPOSIT');
  });

  it('연결된 입금 금액이 요청 금액과 다르면 409 이고 원장을 남기지 않는다 (규칙 20)', async () => {
    const userId = await createUser(0);
    const chargeRequestId = await createChargeRequest(userId, 10000);
    await getPool().execute(
      `UPDATE bank_deposits bd
         JOIN charge_requests cr ON cr.bank_deposit_id = bd.id
          SET bd.amount = 9000
        WHERE cr.id = ?`,
      [chargeRequestId],
    );

    await expect(recordCharge({ userId, chargeRequestId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toEqual([]);

    const issues = await runQueryFile('08_charge_request_check.sql');
    expect(
      issues
        .filter((issue) => Number(issue.charge_request_id) === chargeRequestId)
        .map((issue) => issue.issue_type),
    ).toContain('DEPOSIT_AMOUNT_MISMATCH');
  });

  it('승인 전 충전 요청은 409 CONFLICT 로 막는다', async () => {
    const userId = await createUser(0);
    const chargeRequestId = await createChargeRequest(userId, 10000, 'pending');

    await expect(recordCharge({ userId, chargeRequestId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toEqual([]);
    expect(await balanceOf(userId)).toBe(0);
  });

  it('완료되지 않은 결제(이미 환불됨)는 409 CONFLICT 로 막는다 (규칙 13)', async () => {
    const userId = await createUser(5000);
    const paymentId = await createPayment(userId, 2000, 'refunded');

    await expect(recordPayment({ userId, paymentId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toEqual([]);
    expect(await balanceOf(userId)).toBe(5000);
  });

  it('같은 결제를 두 번 차감하면 두 번째는 409 이고 잔액은 한 번만 줄어든다', async () => {
    const userId = await createUser(5000);
    const paymentId = await createPayment(userId, 3000);

    await recordPayment({ userId, paymentId });

    await expect(recordPayment({ userId, paymentId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toHaveLength(1);
    expect(await balanceOf(userId)).toBe(2000);
  });

  it('같은 환불을 두 번 돌려주지 않는다', async () => {
    const userId = await createUser(5000);
    const adminId = await createAdmin();
    const paymentId = await createPayment(userId, 2000);
    const refundId = await markRefunded(paymentId, adminId);

    await recordRefund({ userId, paymentRefundId: refundId });

    await expect(recordRefund({ userId, paymentRefundId: refundId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toHaveLength(1);
    expect(await balanceOf(userId)).toBe(7000);
  });

  it('결제가 아직 refunded 가 아니면 환불 원장을 남기지 않는다', async () => {
    const userId = await createUser(5000);
    const adminId = await createAdmin();
    const paymentId = await createPayment(userId, 2000);
    // 환불 행만 만들고 결제 상태는 completed 로 둔 깨진 상태
    const refundId = await insert('payment_refunds', {
      payment_id: paymentId,
      refunded_by_admin_id: adminId,
    });
    created.refundIds.push(refundId);

    await expect(recordRefund({ userId, paymentRefundId: refundId })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(await ledgerOf(userId)).toEqual([]);
  });
});

describe('SRV-44 관리자 잔액 조정 (DB)', () => {
  it('늘리고 줄인 조정이 관리자 · 사유와 함께 원장에 남는다', async () => {
    const userId = await createUser(5000);
    const adminId = await createAdmin();

    await recordAdjustment({ userId, adminId, amount: 5000, reason: '현장 환불' });
    await recordAdjustment({ userId, adminId, amount: -2000, reason: '분실 신고 회수' });

    const entries = await ledgerOf(userId);
    expect(entries.map((entry) => [entry.amount, entry.balance_after])).toEqual([
      [5000, 10000],
      [-2000, 8000],
    ]);
    expect(entries[0]).toMatchObject({
      entry_type: 'adjustment',
      adjusted_by_admin_id: adminId,
      reason: '현장 환불',
      charge_request_id: null,
      payment_id: null,
      payment_refund_id: null,
    });
    expect(await balanceOf(userId)).toBe(8000);
  });

  it('잔액보다 많이 줄이는 조정은 409 INSUFFICIENT_CREDIT', async () => {
    const userId = await createUser(5000);
    const adminId = await createAdmin();

    await expect(
      recordAdjustment({ userId, adminId, amount: -8000, reason: '회수' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CREDIT',
      extra: { balance: 5000, total: 8000, shortfall: 3000 },
    });

    expect(await ledgerOf(userId)).toEqual([]);
    expect(await balanceOf(userId)).toBe(5000);
  });

  it('조정 사유는 200자까지만 저장한다 (넘으면 400)', async () => {
    const userId = await createUser(5000);
    const adminId = await createAdmin();

    await expect(
      recordAdjustment({ userId, adminId, amount: 1000, reason: '가'.repeat(201) }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
  });
});

describe('SRV-44 동시 요청 (DB)', () => {
  it('잔액이 한 번만 감당하는 두 결제가 동시에 오면 하나만 성공한다', async () => {
    const userId = await createUser(3000);
    const firstPaymentId = await createPayment(userId, 2000);
    const secondPaymentId = await createPayment(userId, 2000);

    const results = await Promise.allSettled([
      recordPayment({ userId, paymentId: firstPaymentId }),
      recordPayment({ userId, paymentId: secondPaymentId }),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CREDIT',
    });

    expect(await ledgerOf(userId)).toHaveLength(1);
    expect(await balanceOf(userId)).toBe(1000);
  });
});
