import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { connectRedis, disconnectRedis } from '../../src/db/redis.js';
import type { AdminAccount } from '../../src/models/admin-account.model.js';
import {
  createAdminAccount,
  deleteAdminAccount,
  listAdminAccounts,
  updateAdminAccount,
} from '../../src/services/admin-account-admin.service.js';

/**
 * SRV-43: 관리자 계정 관리 (실제 MySQL 8)
 *
 * 이메일 중복, 담당 범위 집합 교체, 마지막 관리자 보호, 계정 삭제의 매핑 정리는
 * 진짜 DB 에서만 확인할 수 있어요. 만든 행은 테스트 끝에 지워요.
 */

const createdAdmins: number[] = [];
const createdUsers: number[] = [];
const createdBooths: number[] = [];

/** 서비스에 넘기는 "로그인한 관리자" (테스트가 만든 관리자 계정) */
function operatorOf(admin: AdminAccount) {
  return { id: admin.id, email: admin.email, name: admin.name, role: admin.role };
}

let sequence = 0;

function uniqueEmail(prefix: string): string {
  sequence += 1;
  return `${prefix}-${process.pid}-${Date.now()}-${sequence}@sdh.hs.kr`;
}

async function insert(table: string, row: Record<string, unknown>): Promise<number> {
  const columns = Object.keys(row);
  const [result] = await getPool().query<ResultSetHeader>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(row),
  );

  return result.insertId;
}

async function createAdminRow(overrides: Record<string, unknown> = {}): Promise<AdminAccount> {
  const id = await insert('admin_accounts', {
    email: uniqueEmail('admin'),
    name: '정하늘',
    role: 'admin',
    scope_all: 1,
    can_review_payments: 1,
    can_review_charges: 1,
    ...overrides,
  });
  createdAdmins.push(id);

  const [rows] = await getPool().query<
    (RowDataPacket & {
      id: number;
      email: string;
      name: string | null;
      role: AdminAccount['role'];
    })[]
  >('SELECT id, email, name, role FROM admin_accounts WHERE id = ?', [id]);

  return {
    id: rows[0].id,
    email: rows[0].email,
    name: rows[0].name,
    role: rows[0].role,
    scopeAll: true,
    canReviewPayments: true,
    canReviewCharges: true,
    userId: null,
    disabledAt: null,
    lastLoginAt: null,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
  };
}

async function createBooth(): Promise<number> {
  const id = await insert('booths', {
    name: '타코야끼',
    open_time: '10:00:00',
    close_time: '15:00:00',
    booth_code: String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'),
  });
  createdBooths.push(id);

  return id;
}

async function createUser(): Promise<number> {
  const id = await insert('users', {
    auth_provider: 'google',
    auth_subject: uniqueEmail('sub'),
    name: '이재원',
  });
  createdUsers.push(id);

  return id;
}

async function aliveBoothIds(adminId: number): Promise<number[]> {
  const [rows] = await getPool().execute<(RowDataPacket & { booth_id: number })[]>(
    `SELECT booth_id FROM admin_account_booths
     WHERE admin_id = ? AND deleted_at IS NULL
     ORDER BY booth_id`,
    [adminId],
  );

  return rows.map((row) => row.booth_id);
}

async function auditActionsOf(adminId: number): Promise<string[]> {
  const [rows] = await getPool().execute<(RowDataPacket & { action: string })[]>(
    `SELECT action FROM audit_logs
     WHERE target_type = 'admin_accounts' AND target_id = ?
     ORDER BY id`,
    [adminId],
  );

  return rows.map((row) => row.action);
}

describe('admin-account-admin.service (실제 DB)', () => {
  let operator: AdminAccount;

  beforeAll(async () => {
    // 계정 삭제는 그 계정의 백오피스 세션을 지워요. (Redis)
    await connectRedis();
    operator = await createAdminRow({ email: uniqueEmail('operator') });
  });

  beforeEach(() => {
    createdAdmins.length = 0;
  });

  afterEach(async () => {
    const ids = createdAdmins.filter((id) => id !== operator.id);

    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(', ');
      await getPool().query(
        `DELETE FROM audit_logs WHERE target_type = 'admin_accounts' AND target_id IN (${placeholders})`,
        ids,
      );
      await getPool().query(
        `DELETE FROM admin_account_booths WHERE admin_id IN (${placeholders})`,
        ids,
      );
      await getPool().query(
        `DELETE FROM admin_account_classes WHERE admin_id IN (${placeholders})`,
        ids,
      );
      await getPool().query(`DELETE FROM admin_accounts WHERE id IN (${placeholders})`, ids);
    }
  });

  afterAll(async () => {
    if (createdBooths.length > 0) {
      const placeholders = createdBooths.map(() => '?').join(', ');
      await getPool().query(
        `DELETE FROM admin_account_booths WHERE booth_id IN (${placeholders})`,
        createdBooths,
      );
      await getPool().query(`DELETE FROM booths WHERE id IN (${placeholders})`, createdBooths);
    }
    if (createdUsers.length > 0) {
      const placeholders = createdUsers.map(() => '?').join(', ');
      await getPool().query(
        `DELETE FROM admin_accounts WHERE user_id IN (${placeholders})`,
        createdUsers,
      );
      await getPool().query(`DELETE FROM users WHERE id IN (${placeholders})`, createdUsers);
    }
    await getPool().query('DELETE FROM audit_logs WHERE target_type = ? AND target_id = ?', [
      'admin_accounts',
      operator.id,
    ]);
    await getPool().query('DELETE FROM admin_accounts WHERE id = ?', [operator.id]);
    await disconnectRedis();
    await closePool();
  });

  it('관리자로 추가하면 범위 · 검토 권한이 항상 전체이고 관리 기록이 남는다', async () => {
    const created = await createAdminAccount(
      { email: uniqueEmail('new-admin'), name: '박도현', role: 'admin', scope: { all: false } },
      { operator: operatorOf(operator) },
    );

    createdAdmins.push(created.id);

    expect(created).toMatchObject({
      role: 'admin',
      scope: { all: true, boothIds: [], canReviewPayments: true, canReviewCharges: true },
    });

    const [rows] = await getPool().execute<
      (RowDataPacket & { scope_all: number; can_review_payments: number })[]
    >('SELECT scope_all, can_review_payments FROM admin_accounts WHERE id = ?', [created.id]);
    expect(rows[0]).toMatchObject({ scope_all: 1, can_review_payments: 1 });
    expect(await auditActionsOf(created.id)).toEqual(['admin_account.create']);
  });

  it('선생님의 담당 부스는 집합을 통째로 교체한다 (빠진 부스는 지우고 새 부스는 넣는다)', async () => {
    const first = await createBooth();
    const second = await createBooth();

    const created = await createAdminAccount(
      { email: uniqueEmail('teacher'), role: 'teacher', scope: { boothIds: [first, second] } },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(created.id);

    expect(await aliveBoothIds(created.id)).toEqual([first, second].sort((a, b) => a - b));

    const updated = await updateAdminAccount(
      created.id,
      { scope: { boothIds: [second] } },
      { operator: operatorOf(operator) },
    );

    expect(updated.scope.boothIds).toEqual([second]);
    expect(await aliveBoothIds(created.id)).toEqual([second]);

    // 뺀 부스의 매핑 행은 지우지 않고 soft delete 해요. (이력)
    const [rows] = await getPool().execute<
      (RowDataPacket & { booth_id: number; deleted_at: Date | null })[]
    >(
      'SELECT booth_id, deleted_at FROM admin_account_booths WHERE admin_id = ? ORDER BY booth_id',
      [created.id],
    );
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.deleted_at === null)).toHaveLength(1);
  });

  it('이미 쓰는 이메일이면 409 CONFLICT', async () => {
    const created = await createAdminAccount(
      { email: uniqueEmail('dup'), role: 'teacher' },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(created.id);

    await expect(
      createAdminAccount(
        { email: created.email, role: 'teacher' },
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('반장 계정은 앱 회원이 필수이고 담당 범위는 저장하지 않는다', async () => {
    const userId = await createUser();

    const created = await createAdminAccount(
      { email: uniqueEmail('leader'), role: 'class_leader', userId },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(created.id);

    expect(created.scope).toEqual({
      all: false,
      boothIds: [],
      canReviewPayments: false,
      canReviewCharges: false,
    });
    expect(await aliveBoothIds(created.id)).toEqual([]);

    await expect(
      createAdminAccount(
        { email: uniqueEmail('leader2'), role: 'class_leader' },
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
  });

  it('목록은 살아 있는 계정만 담당 부스와 함께 id 순으로 돌려준다', async () => {
    const booth = await createBooth();
    const created = await createAdminAccount(
      { email: uniqueEmail('list'), role: 'teacher', scope: { boothIds: [booth] } },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(created.id);

    const list = await listAdminAccounts();
    const found = list.items.find((item) => item.id === created.id);

    expect(found).toMatchObject({ role: 'teacher', scope: { boothIds: [booth] } });
    expect(list.items.map((item) => item.id)).toEqual(
      [...list.items.map((item) => item.id)].sort((a, b) => a - b),
    );
  });

  it('계정을 지우면 204 대신 soft delete 되고 담당 범위 매핑도 함께 지워진다', async () => {
    const booth = await createBooth();
    const created = await createAdminAccount(
      { email: uniqueEmail('delete'), role: 'teacher', scope: { boothIds: [booth] } },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(created.id);

    await deleteAdminAccount(created.id, { operator: operatorOf(operator) });

    const [rows] = await getPool().execute<(RowDataPacket & { deleted_at: Date | null })[]>(
      'SELECT deleted_at FROM admin_accounts WHERE id = ?',
      [created.id],
    );
    expect(rows[0].deleted_at).not.toBeNull();
    expect(await aliveBoothIds(created.id)).toEqual([]);
    expect(await auditActionsOf(created.id)).toEqual([
      'admin_account.create',
      'admin_account.delete',
    ]);

    // 지운 계정은 목록에도 팔호 없다
    const list = await listAdminAccounts();
    expect(list.items.some((item) => item.id === created.id)).toBe(false);
  });

  it('자기 계정과 마지막 관리자는 지울 수 없다 (409)', async () => {
    await expect(
      deleteAdminAccount(operator.id, { operator: operatorOf(operator) }),
    ).rejects.toMatchObject({ status: 409 });

    // 마지막 관리자: 다른 계정이 지우려 해도 관리자 수가 1명이면 막아요.
    await expect(
      deleteAdminAccount(operator.id, {
        operator: { id: 999_999, email: 'ghost@sdh.hs.kr', name: null, role: 'admin' },
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
});
