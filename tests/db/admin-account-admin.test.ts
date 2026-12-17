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
 * 이메일 중복, 앱 회원 연결(사용자당 계정 하나), 담당 범위 집합 교체와 관리 기록의 이전 값,
 * 응답 scope 의 실제 권한 계산, 마지막 관리자 보호, 계정 삭제의 매핑 정리를 진짜 DB 에서 확인해요.
 * 만든 행은 테스트 끝에 지워요.
 */

const createdAdmins: number[] = [];
const createdUsers: number[] = [];
const createdBooths: number[] = [];
const createdClasses: number[] = [];
const createdMembers: number[] = [];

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

async function createBooth(classId: number | null = null): Promise<number> {
  const id = await insert('booths', {
    name: '타코야끼',
    open_time: '10:00:00',
    close_time: '15:00:00',
    booth_code: String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'),
    ...(classId === null ? {} : { class_id: classId }),
  });
  createdBooths.push(id);

  return id;
}

async function createUser(schoolMemberId: number | null = null): Promise<number> {
  const id = await insert('users', {
    auth_provider: 'google',
    auth_subject: uniqueEmail('sub'),
    name: '이재원',
    ...(schoolMemberId === null ? {} : { school_member_id: schoolMemberId }),
  });
  createdUsers.push(id);

  return id;
}

/** 반장 회원 (반장 플래그가 켜진 학교 명부 + 앱 회원) */
async function createClassLeaderUser(): Promise<{
  userId: number;
  classId: number;
  boothId: number;
}> {
  sequence += 1;
  const classId = await insert('classes', {
    grade: 2,
    class_no: (sequence % 30) + 1,
  });
  createdClasses.push(classId);

  const memberId = await insert('school_members', {
    email: uniqueEmail('leader-member'),
    name: '이재원',
    member_type: 'student',
    class_id: classId,
    is_class_leader: 1,
    source: 'manual',
  });
  createdMembers.push(memberId);

  const userId = await createUser(memberId);
  const boothId = await createBooth(classId);

  return { userId, classId, boothId };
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

interface AuditSnapshot {
  scope: {
    all: boolean;
    boothIds: number[];
    canReviewPayments: boolean;
    canReviewCharges: boolean;
  };
}

/** 계정의 관리 기록 (마지막 한 건) — before · after 값 */
async function lastAuditOf(
  adminId: number,
  action: string,
): Promise<{ before: AuditSnapshot | null; after: AuditSnapshot | null }> {
  const [rows] = await getPool().execute<
    (RowDataPacket & {
      before_value: string | AuditSnapshot | null;
      after_value: string | AuditSnapshot | null;
    })[]
  >(
    `SELECT before_value, after_value FROM audit_logs
     WHERE target_type = 'admin_accounts' AND target_id = ? AND action = ?
     ORDER BY id DESC
     LIMIT 1`,
    [adminId, action],
  );

  const row = rows[0];

  return {
    before: toSnapshot(row?.before_value),
    after: toSnapshot(row?.after_value),
  };
}

/** JSON 칼럼은 mysql2 가 객체로 돌려줘요. 문자열이면 풀어서 봐요. */
function toSnapshot(value: string | AuditSnapshot | null | undefined): AuditSnapshot | null {
  if (value === null || value === undefined) {
    return null;
  }

  return typeof value === 'string' ? (JSON.parse(value) as AuditSnapshot) : value;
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
    if (createdMembers.length > 0) {
      const placeholders = createdMembers.map(() => '?').join(', ');
      await getPool().query(
        `DELETE FROM school_members WHERE id IN (${placeholders})`,
        createdMembers,
      );
    }
    if (createdClasses.length > 0) {
      const placeholders = createdClasses.map(() => '?').join(', ');
      await getPool().query(`DELETE FROM classes WHERE id IN (${placeholders})`, createdClasses);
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
      { email: uniqueEmail('new-admin'), name: '박도현', role: 'admin', scope: { all: true } },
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

  it('선생님의 담당 부스는 집합을 통째로 교체하고, 관리 기록에 이전 · 이후 값이 각각 남는다', async () => {
    const first = await createBooth();
    const second = await createBooth();

    const created = await createAdminAccount(
      { email: uniqueEmail('teacher'), role: 'teacher', scope: { boothIds: [first, second] } },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(created.id);

    expect(await aliveBoothIds(created.id)).toEqual([first, second].sort((a, b) => a - b));

    // 응답 scope 는 실제 권한(선생님 = 전체)이에요.
    expect(created.scope).toEqual({
      all: true,
      boothIds: [],
      canReviewPayments: true,
      canReviewCharges: true,
    });

    const updated = await updateAdminAccount(
      created.id,
      { scope: { boothIds: [second] } },
      { operator: operatorOf(operator) },
    );

    expect(updated.scope.boothIds).toEqual([]);
    expect(await aliveBoothIds(created.id)).toEqual([second]);

    // 관리 기록의 before 에는 바꾸기 전 담당 부스, after 에는 바꾼 뒤 담당 부스가 남아요. (ERD 규칙 9)
    const { before, after } = await lastAuditOf(created.id, 'admin_account.update');
    expect(before?.scope.boothIds).toEqual([first, second].sort((a, b) => a - b));
    expect(after?.scope.boothIds).toEqual([second]);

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

  it('반장 계정은 이 API 로 만들 수 없다 (400 VALIDATION_FAILED)', async () => {
    const userId = await createUser();

    await expect(
      createAdminAccount(
        // 서비스는 본문 검사를 지난 값만 받지만, 서비스만 직접 부르는 곳도 있어 한 번 더 막아요.
        { email: uniqueEmail('leader'), role: 'class_leader', userId } as never,
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
  });

  it('앱 회원 연결은 역할과 상관없이 한 계정에만 붙고, 없는 · 탈퇴한 회원은 400 이다', async () => {
    const userId = await createUser();

    // 선생님 계정에도 같은 규칙이 적용돼요. (ERD 규칙 45 — 사용자당 살아 있는 계정 하나)
    const first = await createAdminAccount(
      { email: uniqueEmail('linked'), role: 'teacher', userId },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(first.id);

    await expect(
      createAdminAccount(
        { email: uniqueEmail('linked2'), role: 'teacher', userId },
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    // 없는 회원은 외래 키 오류(500)가 아니라 검증 오류(400)예요.
    await expect(
      createAdminAccount(
        { email: uniqueEmail('missing'), role: 'teacher', userId: 999_999_999 },
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });

    // 탈퇴한 회원도 연결할 수 없어요.
    await getPool().execute('UPDATE users SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
      userId,
    ]);
    await getPool().execute(
      'UPDATE admin_accounts SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [first.id],
    );

    await expect(
      createAdminAccount(
        { email: uniqueEmail('withdrawn'), role: 'admin', userId },
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
  });

  it('목록의 scope 는 /admin/me 와 같은 실제 권한이다 — 선생님 전체, 반장은 반장 플래그의 담당 부스', async () => {
    const teacher = await createAdminAccount(
      { email: uniqueEmail('list'), role: 'teacher' },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(teacher.id);

    const leader = await createClassLeaderUser();
    const leaderAdminId = await insert('admin_accounts', {
      email: uniqueEmail('leader'),
      name: '이재원',
      role: 'class_leader',
      scope_all: 0,
      can_review_payments: 0,
      can_review_charges: 0,
      user_id: leader.userId,
    });
    createdAdmins.push(leaderAdminId);

    const list = await listAdminAccounts();
    const foundTeacher = list.items.find((item) => item.id === teacher.id);
    const foundLeader = list.items.find((item) => item.id === leaderAdminId);

    expect(foundTeacher?.scope).toEqual({
      all: true,
      boothIds: [],
      canReviewPayments: true,
      canReviewCharges: true,
    });
    // 반장은 저장된 지정이 아니라 반장 플래그의 반 · 부스가 실제 범위예요.
    expect(foundLeader?.scope).toEqual({
      all: false,
      boothIds: [leader.boothId],
      canReviewPayments: false,
      canReviewCharges: false,
    });
    expect(list.items.map((item) => item.id)).toEqual(
      [...list.items.map((item) => item.id)].sort((a, b) => a - b),
    );
  });

  it('범위 · 검토 권한에 false 를 보내도 역할에 맞게 true 로 정규화한다 (생성 · 수정)', async () => {
    const teacher = await createAdminAccount(
      {
        email: uniqueEmail('normalize'),
        role: 'teacher',
        scope: { all: false, canReviewPayments: false, canReviewCharges: false },
      },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(teacher.id);

    // 입력을 거절하지 않고, 역할(선생님)의 실제 권한(전체 · 검토 권한)으로 저장 · 응답해요.
    expect(teacher.scope).toEqual({
      all: true,
      boothIds: [],
      canReviewPayments: true,
      canReviewCharges: true,
    });

    const updated = await updateAdminAccount(
      teacher.id,
      { scope: { all: false, canReviewPayments: false, canReviewCharges: false } },
      { operator: operatorOf(operator) },
    );

    expect(updated.scope).toEqual({
      all: true,
      boothIds: [],
      canReviewPayments: true,
      canReviewCharges: true,
    });

    const [rows] = await getPool().execute<
      (RowDataPacket & {
        scope_all: number;
        can_review_payments: number;
        can_review_charges: number;
      })[]
    >(
      'SELECT scope_all, can_review_payments, can_review_charges FROM admin_accounts WHERE id = ?',
      [teacher.id],
    );
    expect(rows[0]).toMatchObject({
      scope_all: 1,
      can_review_payments: 1,
      can_review_charges: 1,
    });
  });

  it('기존 반장 계정은 일반 PATCH 로 회원 연결 · 담당 부스를 바꿀 수 없다 (400) — 이름 수정은 연결을 유지한다', async () => {
    const leader = await createClassLeaderUser();
    const leaderAdminId = await insert('admin_accounts', {
      email: uniqueEmail('leader-lock'),
      name: '이재원',
      role: 'class_leader',
      scope_all: 0,
      can_review_payments: 0,
      can_review_charges: 0,
      user_id: leader.userId,
    });
    createdAdmins.push(leaderAdminId);

    const otherUserId = await createUser();

    // role 을 생략해도 연결 · 범위는 반장 지정(SRV-38)만 바꿔요.
    await expect(
      updateAdminAccount(leaderAdminId, { userId: null }, { operator: operatorOf(operator) }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    await expect(
      updateAdminAccount(
        leaderAdminId,
        { userId: otherUserId },
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    await expect(
      updateAdminAccount(
        leaderAdminId,
        { scope: { boothIds: [leader.boothId] } },
        { operator: operatorOf(operator) },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });

    // DB 의 user_id 와 담당 부스 매핑이 그대로예요. (ERD 규칙 45 — 반장은 user_id 필수 · 저장 매핑 미사용)
    const [rows] = await getPool().execute<(RowDataPacket & { user_id: number | null })[]>(
      'SELECT user_id FROM admin_accounts WHERE id = ?',
      [leaderAdminId],
    );
    expect(rows[0].user_id).toBe(leader.userId);
    expect(await aliveBoothIds(leaderAdminId)).toEqual([]);

    // 이름만 고치는 정상 수정은 연결 · 권한을 그대로 두고, 응답 scope 는 반장 플래그의 실제 범위예요.
    const updated = await updateAdminAccount(
      leaderAdminId,
      { name: '이재원(반장)' },
      { operator: operatorOf(operator) },
    );
    expect(updated.name).toBe('이재원(반장)');
    expect(updated.role).toBe('class_leader');
    expect(updated.scope).toEqual({
      all: false,
      boothIds: [leader.boothId],
      canReviewPayments: false,
      canReviewCharges: false,
    });

    const [after] = await getPool().execute<(RowDataPacket & { user_id: number | null })[]>(
      'SELECT user_id FROM admin_accounts WHERE id = ?',
      [leaderAdminId],
    );
    expect(after[0].user_id).toBe(leader.userId);
    expect(await aliveBoothIds(leaderAdminId)).toEqual([]);
  });

  it('계정을 지우면 soft delete 되고 담당 범위 매핑도 지워지며, 관리 기록 before 에 이전 매핑이 남는다', async () => {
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

    // 지운 계정의 관리 기록 before 에는 지우기 전 담당 부스가 남아 있어요. (ERD 규칙 9)
    const { before, after } = await lastAuditOf(created.id, 'admin_account.delete');
    expect(before?.scope.boothIds).toEqual([booth]);
    expect(after).toBeNull();

    // 지운 계정은 목록에도 없어요.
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

  it('커밋 뒤 Redis 세션 정리가 실패해도 삭제는 그대로 끝난다 (204)', async () => {
    const created = await createAdminAccount(
      { email: uniqueEmail('redis-down'), role: 'teacher' },
      { operator: operatorOf(operator) },
    );
    createdAdmins.push(created.id);

    // Redis 연결을 끊어 커밋 뒤 세션 정리가 실패하게 만들어요.
    await disconnectRedis();

    try {
      await expect(
        deleteAdminAccount(created.id, { operator: operatorOf(operator) }),
      ).resolves.toBeUndefined();
    } finally {
      await connectRedis();
    }

    const [rows] = await getPool().execute<(RowDataPacket & { deleted_at: Date | null })[]>(
      'SELECT deleted_at FROM admin_accounts WHERE id = ?',
      [created.id],
    );
    expect(rows[0].deleted_at).not.toBeNull();
  });
});
