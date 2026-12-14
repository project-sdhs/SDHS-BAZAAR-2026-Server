import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { adjustUserCredit } from '../../src/services/credit-adjustment.service.js';

/**
 * SRV-39 크레딧 조정 — 실제 MySQL 에서.
 *
 * 행 잠금(FOR UPDATE) · 트랜잭션 · 관리 기록이 같은 트랜잭션에서 커밋되는지는 진짜 DB 에서만 확인할 수 있어서
 * DB 테스트로 돌려요. (서비스가 트랜잭션을 직접 열어요)
 */

const created = {
  userIds: [] as number[],
  adminIds: [] as number[],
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

/** 테스트용 관리자 계정 (서비스가 받는 값: id · email · name · role) */
interface TestAdmin {
  id: number;
  email: string;
  name: string | null;
  role: 'admin';
}

/** `admin_accounts` 에 관리자 계정을 넣어요. name 에 null 을 주면 이름 없는 계정이 돼요. */
async function createAdmin(name: string | null = '정하늘'): Promise<TestAdmin> {
  const email = `${unique('admin')}@example.com`;
  const id = await insert('admin_accounts', { email, name, role: 'admin' });
  created.adminIds.push(id);
  return { id, email, name, role: 'admin' };
}

async function createUser(creditBalance: number, deleted = false): Promise<number> {
  const id = await insert('users', {
    auth_provider: 'google',
    auth_subject: unique('sub'),
    name: '조정 대상 회원',
    credit_balance: creditBalance,
    deleted_at: deleted ? new Date() : null,
  });
  created.userIds.push(id);
  return id;
}

interface LedgerRow extends RowDataPacket {
  id: number;
  entry_type: string;
  amount: number;
  balance_after: number;
  adjusted_by_admin_id: number | null;
  reason: string | null;
}

async function ledgerOf(userId: number): Promise<LedgerRow[]> {
  const [rows] = await getPool().query<LedgerRow[]>(
    `SELECT id, entry_type, amount, balance_after, adjusted_by_admin_id, reason
     FROM credit_ledger_entries
     WHERE user_id = ?
     ORDER BY id`,
    [userId],
  );
  return rows;
}

async function balanceOf(userId: number): Promise<number> {
  const [rows] = await getPool().query<(RowDataPacket & { credit_balance: number })[]>(
    'SELECT credit_balance FROM users WHERE id = ?',
    [userId],
  );
  return Number(rows[0].credit_balance);
}

interface AuditRow extends RowDataPacket {
  actor_type: string;
  actor_admin_id: number | null;
  action: string;
  target_type: string;
  target_id: number;
  before_value: unknown;
  after_value: unknown;
  reason: string | null;
}

async function auditsOf(userId: number): Promise<AuditRow[]> {
  const [rows] = await getPool().query<AuditRow[]>(
    `SELECT actor_type, actor_admin_id, action, target_type, target_id, before_value, after_value,
            reason
     FROM audit_logs
     WHERE target_type = 'users' AND target_id = ? AND action = 'credit.adjust'
     ORDER BY id`,
    [userId],
  );
  return rows;
}

afterAll(async () => {
  const ids = (values: number[]) => (values.length > 0 ? values : [0]);

  await getPool().query('DELETE FROM audit_logs WHERE target_type = ? AND target_id IN (?)', [
    'users',
    ids(created.userIds),
  ]);
  await getPool().query('DELETE FROM credit_ledger_entries WHERE user_id IN (?)', [
    ids(created.userIds),
  ]);
  await getPool().query('DELETE FROM users WHERE id IN (?)', [ids(created.userIds)]);
  await getPool().query('DELETE FROM admin_accounts WHERE id IN (?)', [ids(created.adminIds)]);

  await closePool();
});

describe('SRV-39 크레딧 조정 (DB)', () => {
  it('지급하면 원장 한 줄 · 잔액 · 관리 기록이 한 트랜잭션에서 남는다', async () => {
    const admin = await createAdmin();
    const userId = await createUser(1000);

    const result = await adjustUserCredit({
      admin,
      userId,
      amount: 4000,
      reason: '  현장 환불 대신 지급  ',
      requestId: 'req-srv-39-adjust-1',
    });

    expect(result).toMatchObject({
      userId,
      amount: 4000,
      reason: '현장 환불 대신 지급',
      balanceBefore: 1000,
      balanceAfter: 5000,
      adjustedBy: { adminId: admin.id, name: '정하늘' },
    });
    // adjustedAt 은 원장 행의 created_at 이에요. UTC ISO 8601 이고, 방금이라 현재와 가까워요.
    expect(result.adjustedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.now() - Date.parse(result.adjustedAt))).toBeLessThan(60_000);

    const entries = await ledgerOf(userId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: result.id,
      entry_type: 'adjustment',
      amount: 4000,
      balance_after: 5000,
      adjusted_by_admin_id: admin.id,
      reason: '현장 환불 대신 지급',
    });
    expect(await balanceOf(userId)).toBe(5000);

    const audits = await auditsOf(userId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_type: 'admin_account',
      actor_admin_id: admin.id,
      action: 'credit.adjust',
      reason: '현장 환불 대신 지급',
      before_value: { creditBalance: 1000 },
      after_value: { creditBalance: 5000, amount: 4000 },
    });
  });

  it('차감하면 잔액이 줄고 원장 · 관리 기록의 앞뒤 값이 맞는다', async () => {
    const admin = await createAdmin();
    const userId = await createUser(17400);

    const result = await adjustUserCredit({
      admin,
      userId,
      amount: -5000,
      reason: '같은 입금으로 두 번 승인된 충전 정정',
      requestId: 'req-srv-39-adjust-2',
    });

    expect(result).toMatchObject({ balanceBefore: 17400, balanceAfter: 12400, amount: -5000 });
    expect(await balanceOf(userId)).toBe(12400);

    const entries = await ledgerOf(userId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entry_type: 'adjustment',
      amount: -5000,
      balance_after: 12400,
    });
  });

  it('이름이 없는 관리자 계정이어도 응답의 adjustedBy.name 은 세션으로 확인한 이메일이다', async () => {
    const admin = await createAdmin(null);
    const userId = await createUser(0);

    const result = await adjustUserCredit({
      admin,
      userId,
      amount: 1000,
      reason: '이름 없는 관리자 지급',
    });

    // DB 컬럼은 NULL 이 맞고,
    const [rows] = await getPool().query<(RowDataPacket & { name: string | null })[]>(
      'SELECT name FROM admin_accounts WHERE id = ?',
      [admin.id],
    );
    expect(rows[0]?.name).toBeNull();

    // 응답 타입은 string 이라 이메일로 채워서 나가요.
    expect(result.adjustedBy).toEqual({ adminId: admin.id, name: admin.email });
    expect(typeof result.adjustedBy.name).toBe('string');

    // 원장 · 관리 기록은 그대로 관리자 id 로 남아요.
    const entries = await ledgerOf(userId);
    expect(entries[0]).toMatchObject({ adjusted_by_admin_id: admin.id, amount: 1000 });
    const audits = await auditsOf(userId);
    expect(audits[0]).toMatchObject({ actor_admin_id: admin.id, reason: '이름 없는 관리자 지급' });
  });

  it('두 번 조정해도 원장 사슬(앞 항목 잔액 → 다음 항목)이 이어진다', async () => {
    const admin = await createAdmin();
    const userId = await createUser(0);

    await adjustUserCredit({
      admin,
      userId,
      amount: 3000,
      reason: '1차 지급',
    });
    await adjustUserCredit({
      admin,
      userId,
      amount: -1000,
      reason: '2차 차감',
    });

    const entries = await ledgerOf(userId);
    expect(entries.map((entry) => [entry.amount, entry.balance_after])).toEqual([
      [3000, 3000],
      [-1000, 2000],
    ]);
    expect(await balanceOf(userId)).toBe(2000);
    expect(await auditsOf(userId)).toHaveLength(2);
  });

  it('잔액보다 많이 차감하면 409 INSUFFICIENT_CREDIT 이고 아무것도 남지 않는다', async () => {
    const admin = await createAdmin();
    const userId = await createUser(3000);

    await expect(
      adjustUserCredit({
        admin,
        userId,
        amount: -5000,
        reason: '정정',
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CREDIT',
      extra: { balance: 3000, total: 5000, shortfall: 2000 },
    });

    expect(await ledgerOf(userId)).toHaveLength(0);
    expect(await balanceOf(userId)).toBe(3000);
    expect(await auditsOf(userId)).toHaveLength(0);
  });

  it('없는 회원이면 404 NOT_FOUND', async () => {
    const admin = await createAdmin();

    await expect(
      adjustUserCredit({
        admin,
        userId: 9_999_999,
        amount: 1000,
        reason: '지급',
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('탈퇴한 회원이면 404 NOT_FOUND (크레딧을 되살리지 않는다)', async () => {
    const admin = await createAdmin();
    const userId = await createUser(5000, true);

    await expect(
      adjustUserCredit({
        admin,
        userId,
        amount: 1000,
        reason: '지급',
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

    expect(await ledgerOf(userId)).toHaveLength(0);
  });
});
