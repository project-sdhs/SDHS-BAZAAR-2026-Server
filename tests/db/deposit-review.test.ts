import { randomUUID } from 'node:crypto';

import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { approveCharge, importDeposits } from '../../src/services/deposit-review.service.js';

const created = {
  adminIds: [] as number[],
  depositAccountIds: [] as number[],
  depositImportIds: [] as number[],
  bankDepositIds: [] as number[],
  userIds: [] as number[],
  chargeRequestIds: [] as number[],
};

async function insert(
  table: string,
  values: Record<string, string | number | null>,
): Promise<number> {
  const columns = Object.keys(values);
  const [result] = await getPool().execute<ResultSetHeader>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(values),
  );
  return result.insertId;
}

async function createAdmin(): Promise<number> {
  const id = await insert('admin_accounts', {
    email: `${randomUUID()}@example.com`,
    name: '입금검토 테스트',
    role: 'teacher',
  });
  created.adminIds.push(id);
  return id;
}

async function createDepositAccount(): Promise<number> {
  const id = await insert('deposit_accounts', {
    bank_name: '테스트은행',
    account_no: '000-0000-0000',
    holder_name: '테스트 학생회',
  });
  created.depositAccountIds.push(id);
  return id;
}

async function createUser(): Promise<number> {
  const id = await insert('users', {
    auth_provider: 'google',
    auth_subject: randomUUID(),
    name: '입금검토 회원',
    credit_balance: 0,
  });
  created.userIds.push(id);
  return id;
}

afterAll(async () => {
  const pool = getPool();
  if (created.chargeRequestIds.length > 0) {
    await pool.execute('DELETE FROM audit_logs WHERE target_id IN (?)', [created.chargeRequestIds]);
    await pool.execute('DELETE FROM credit_ledger_entries WHERE user_id IN (?)', [created.userIds]);
    await pool.execute('DELETE FROM charge_requests WHERE id IN (?)', [created.chargeRequestIds]);
  }
  if (created.bankDepositIds.length > 0) {
    await pool.execute('DELETE FROM bank_deposits WHERE id IN (?)', [created.bankDepositIds]);
  }
  if (created.depositImportIds.length > 0) {
    await pool.execute('DELETE FROM bank_deposits WHERE deposit_import_id IN (?)', [
      created.depositImportIds,
    ]);
    await pool.execute('DELETE FROM audit_logs WHERE target_id IN (?)', [created.depositImportIds]);
    await pool.execute('DELETE FROM deposit_imports WHERE id IN (?)', [created.depositImportIds]);
  }
  if (created.userIds.length > 0) {
    await pool.execute('DELETE FROM users WHERE id IN (?)', [created.userIds]);
  }
  if (created.depositAccountIds.length > 0) {
    await pool.execute('DELETE FROM deposit_accounts WHERE id IN (?)', [created.depositAccountIds]);
  }
  if (created.adminIds.length > 0) {
    await pool.execute('DELETE FROM admin_accounts WHERE id IN (?)', [created.adminIds]);
  }
  await closePool();
});

describe('SRV-40 deposit import and charge review (DB)', () => {
  it('imports a CSV once and skips an identical re-upload', async () => {
    const adminId = await createAdmin();
    const depositAccountId = await createDepositAccount();
    const buffer = Buffer.from(
      '입금일시,입금자명,금액,거래번호\n2026-12-14 10:00,2205김민수,5000,T-DB-1\n',
    );

    const first = await importDeposits({
      depositAccountId,
      adminId,
      adminRole: 'teacher',
      filename: 'deposits.csv',
      buffer,
    });
    const second = await importDeposits({
      depositAccountId,
      adminId,
      adminRole: 'teacher',
      filename: 'deposits-copy.csv',
      buffer,
    });

    created.depositImportIds.push(first.id, second.id);
    expect(first).toMatchObject({ importedCount: 1, skippedCount: 0, errorCount: 0 });
    expect(second).toMatchObject({ importedCount: 0, skippedCount: 1, errorCount: 0 });

    const [rows] = await getPool().execute<RowDataPacket[]>(
      'SELECT id FROM bank_deposits WHERE deposit_import_id = ?',
      [first.id],
    );
    created.bankDepositIds.push(...rows.map((row) => row.id as number));
    expect(rows).toHaveLength(1);
  });

  it('approves a reviewed charge and records the balance and audit in the database', async () => {
    const adminId = await createAdmin();
    const depositAccountId = await createDepositAccount();
    const userId = await createUser();
    const imported = await importDeposits({
      depositAccountId,
      adminId,
      adminRole: 'teacher',
      filename: 'charge.csv',
      buffer: Buffer.from(
        '입금일시,입금자명,금액,거래번호\n2026-12-14 10:00,2205입금검토 회원,7000,T-DB-2\n',
      ),
    });
    created.depositImportIds.push(imported.id);

    const [deposits] = await getPool().execute<RowDataPacket[]>(
      'SELECT id FROM bank_deposits WHERE deposit_import_id = ?',
      [imported.id],
    );
    const bankDepositId = deposits[0].id as number;
    created.bankDepositIds.push(bankDepositId);

    const chargeRequestId = await insert('charge_requests', {
      user_id: userId,
      deposit_account_id: depositAccountId,
      idempotency_key: randomUUID(),
      amount: 7000,
      status: 'needs_review',
      depositor_name: '2205입금검토 회원',
      depositor_name_normalized: '2205입금검토회원',
      review_reason_code: 'missing_identifier',
      reason: '입금자명을 확인해 주세요.',
      suggested_bank_deposit_id: bankDepositId,
    });
    created.chargeRequestIds.push(chargeRequestId);

    await approveCharge({
      chargeRequestId,
      bankDepositId,
      adminId,
      adminRole: 'teacher',
    });

    const [chargeRows] = await getPool().execute<RowDataPacket[]>(
      `SELECT status, bank_deposit_id, reviewed_by_admin_id
       FROM charge_requests
       WHERE id = ?`,
      [chargeRequestId],
    );
    expect(chargeRows[0]).toMatchObject({
      status: 'approved',
      bank_deposit_id: bankDepositId,
      reviewed_by_admin_id: adminId,
    });

    const [userRows] = await getPool().execute<RowDataPacket[]>(
      'SELECT credit_balance FROM users WHERE id = ?',
      [userId],
    );
    expect(Number(userRows[0].credit_balance)).toBe(7000);

    const [ledgerRows] = await getPool().execute<RowDataPacket[]>(
      'SELECT amount FROM credit_ledger_entries WHERE charge_request_id = ?',
      [chargeRequestId],
    );
    expect(ledgerRows).toHaveLength(1);
    expect(Number(ledgerRows[0].amount)).toBe(7000);
  });
});
