import { randomUUID } from 'node:crypto';

import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import type { User } from '../../src/models/user.model.js';
import * as chargeRequestRepository from '../../src/repositories/charge-request.repository.js';
import * as refreshTokenRepository from '../../src/repositories/refresh-token.repository.js';
import * as userRepository from '../../src/repositories/user.repository.js';
import { deleteMe } from '../../src/services/users.service.js';

/** SRV-19 계정 삭제 · 내 정보 (실제 MySQL) */

interface IdRow extends RowDataPacket {
  id: number;
}

interface UserRow extends RowDataPacket {
  name: string | null;
  email: string | null;
  google_hosted_domain: string | null;
  school_member_id: number | null;
  verified_at: Date | null;
  deposit_code: string | null;
  credit_balance: string | number;
  last_login_at: Date | null;
  auth_subject: string;
  deleted_at: Date | null;
}

interface RefreshTokenRow extends RowDataPacket {
  revoked_reason: string | null;
  revoked_at: Date | null;
}

interface PushTokenRow extends RowDataPacket {
  deleted_at: Date | null;
}

interface CashierRow extends RowDataPacket {
  deleted_at: Date | null;
}

interface ClassLeaderRow extends RowDataPacket {
  is_class_leader: number;
}

interface DisabledRow extends RowDataPacket {
  disabled_at: Date | null;
}

interface AdminRow extends RowDataPacket {
  id: number;
  disabled_at: Date | null;
}

interface AuditLogRow extends RowDataPacket {
  actor_type: string;
  actor_user_id: number | null;
  actor_role: string;
  action: string;
  target_type: string | null;
  target_id: number | null;
  before_value: unknown;
  after_value: unknown;
  reason: string | null;
}

interface ConflictErrorLike {
  status: number;
  code: string;
}

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** 테스트가 만든 행을 지워요. (users 를 가리키는 행을 먼저 지워 FK 를 지켜요) */
async function cleanup({
  userId,
  memberId,
  boothIds = [],
  depositAccountId,
}: {
  userId?: number | null;
  memberId?: number | null;
  boothIds?: number[];
  depositAccountId?: number | null;
}): Promise<void> {
  const pool = getPool();

  if (userId != null) {
    await pool.execute(`DELETE FROM audit_logs WHERE actor_user_id = ?`, [userId]);
    await pool.execute(`DELETE FROM refresh_tokens WHERE user_id = ?`, [userId]);
    await pool.execute(`DELETE FROM push_tokens WHERE user_id = ?`, [userId]);
    await pool.execute(`DELETE FROM charge_requests WHERE user_id = ?`, [userId]);
    await pool.execute(`DELETE FROM credit_ledger_entries WHERE user_id = ?`, [userId]);
    await pool.execute(`DELETE FROM admin_accounts WHERE user_id = ?`, [userId]);
    await pool.execute(`DELETE FROM booth_cashiers WHERE user_id = ?`, [userId]);
    await pool.execute(`DELETE FROM users WHERE id = ?`, [userId]);
  }
  for (const boothId of boothIds) {
    await pool.execute(`DELETE FROM booth_cashiers WHERE booth_id = ?`, [boothId]);
    await pool.execute(`DELETE FROM booths WHERE id = ?`, [boothId]);
  }
  if (depositAccountId != null) {
    await pool.execute(`DELETE FROM deposit_accounts WHERE id = ?`, [depositAccountId]);
  }
  if (memberId != null) {
    await pool.execute(`DELETE FROM school_members WHERE id = ?`, [memberId]);
  }
}

/** 명부에 연결된 회원을 만들어요. (개인 정보 · 잔액 · 입금 코드가 모두 있는 상태) */
async function createMemberUser(
  prefix: string,
): Promise<{ userId: number; memberId: number; tag: string }> {
  const pool = getPool();
  const tag = unique(prefix);

  const [member] = await pool.execute<ResultSetHeader>(
    `INSERT INTO school_members (email, name, member_type, source)
     VALUES (?, ?, 'student', 'manual')`,
    [`${tag}@sdh.hs.kr`, '탈퇴 테스트 학생'],
  );

  const userId = await userRepository.insert({
    authProvider: 'google',
    authSubject: tag,
    email: `${tag}@sdh.hs.kr`,
    googleHostedDomain: 'sdh.hs.kr',
    name: '탈퇴 테스트 학생',
    schoolMemberId: member.insertId,
  });

  await pool.execute(
    `UPDATE users
     SET deposit_code = ?, credit_balance = ?, last_login_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?`,
    ['V7777', 3000, userId],
  );

  return { userId, memberId: member.insertId, tag };
}

function expectConflict(error: unknown): void {
  const { status, code } = error as ConflictErrorLike;
  expect(status).toBe(409);
  expect(code).toBe('CONFLICT');
}

describe('계정 삭제 (DB)', () => {
  afterAll(async () => {
    await closePool();
  });

  it('탈퇴 처리하고 개인 정보를 지우며, Refresh 토큰 · 푸시 기기 · 관리 기록을 함께 남긴다', async () => {
    const pool = getPool();
    let userId: number | null = null;
    let memberId: number | null = null;
    let tag: string;

    try {
      ({ userId, memberId, tag } = await createMemberUser('srv19'));

      // 남은 로그인 수단 · 알림 기기
      const tokenHash = 'a'.repeat(64);
      await refreshTokenRepository.insert({
        userId,
        tokenHash,
        platform: 'android',
        ttlSeconds: 3600,
      });
      await pool.execute(
        `INSERT INTO push_tokens (user_id, platform, token) VALUES (?, 'android', ?)`,
        [userId, `push-${tag}`],
      );

      const user = await userRepository.findById(userId);
      expect(user).not.toBeNull();

      const result = await deleteMe({
        user: user as User,
        reason: '  졸업해서 탈퇴합니다  ',
        requestId: 'req-db-1',
      });

      // 응답: 탈퇴 시각 + 소멸한 크레딧
      expect(result.forfeitedCredit).toBe(3000);
      expect(new Date(result.deletedAt).toString()).not.toBe('Invalid Date');

      const [rows] = await pool.execute<UserRow[]>(`SELECT * FROM users WHERE id = ?`, [userId]);
      expect(rows).toHaveLength(1);
      const row = rows[0];

      // 이름 · 이메일만 지우고, 입금 코드 · 구성원 연결 · 확인 기록 · 마지막 로그인 · 도메인은 남겨요. (ERD 규칙 43)
      expect(row.deleted_at).not.toBeNull();
      expect(row.deleted_at?.toISOString()).toBe(result.deletedAt);
      expect(row.name).toBeNull();
      expect(row.email).toBeNull();
      expect(row.deposit_code).toBe('V7777');
      expect(row.school_member_id).toBe(memberId);
      expect(row.google_hosted_domain).toBe('sdh.hs.kr');
      expect(row.verified_at).not.toBeNull();
      expect(row.last_login_at).not.toBeNull();
      expect(row.auth_subject).toBe(tag);
      expect(Number(row.credit_balance)).toBe(3000);

      // 탈퇴한 회원은 일반 조회(findById)에서 빠지고, 행은 deleted_at 으로 남아요.
      expect(await userRepository.findById(userId)).toBeNull();
      const [withdrawnRows] = await pool.execute<UserRow[]>(
        `SELECT deleted_at FROM users WHERE id = ?`,
        [userId],
      );
      expect(withdrawnRows[0]?.deleted_at).not.toBeNull();

      // 살아 있던 Refresh 토큰은 account_deleted 로 끊겨요.
      const [tokenRows] = await pool.execute<RefreshTokenRow[]>(
        `SELECT revoked_reason, revoked_at FROM refresh_tokens WHERE token_hash = ?`,
        [tokenHash],
      );
      expect(tokenRows[0].revoked_reason).toBe('account_deleted');
      expect(tokenRows[0].revoked_at).not.toBeNull();

      // 푸시 기기 등록도 지워져요.
      const [pushRows] = await pool.execute<PushTokenRow[]>(
        `SELECT deleted_at FROM push_tokens WHERE user_id = ?`,
        [userId],
      );
      expect(pushRows[0].deleted_at).not.toBeNull();

      // 관리 기록: 앱 회원이 스스로 지운 것으로 남아요. (전후 값 · 사유 · 요청 ID)
      const [auditRows] = await pool.execute<AuditLogRow[]>(
        `SELECT * FROM audit_logs WHERE actor_user_id = ? ORDER BY id DESC LIMIT 1`,
        [userId],
      );
      expect(auditRows).toHaveLength(1);
      const audit = auditRows[0];
      expect(audit).toMatchObject({
        actor_type: 'user',
        actor_user_id: userId,
        actor_role: 'student',
        action: 'user.delete',
        target_type: 'users',
        target_id: userId,
        reason: '졸업해서 탈퇴합니다',
      });
      expect(audit.before_value).toMatchObject({ name: '탈퇴 테스트 학생', creditBalance: 3000 });
      expect(audit.after_value).toMatchObject({ forfeitedCredit: 3000, anonymized: true });
    } finally {
      await cleanup({ userId, memberId });
    }
  });

  it('처리 중인 충전 요청이 있으면 409 이고 회원을 바꾸지 않는다', async () => {
    const pool = getPool();
    let userId: number | null = null;
    let memberId: number | null = null;
    let depositAccountId: number | null = null;

    try {
      ({ userId, memberId } = await createMemberUser(unique('srv19-charge')));

      const [account] = await pool.execute<ResultSetHeader>(
        `INSERT INTO deposit_accounts (bank_name, account_no, holder_name) VALUES (?, ?, ?)`,
        ['예시은행', `000-${Date.now()}`, '디지텍 학생회'],
      );
      depositAccountId = account.insertId;
      await pool.execute(
        `INSERT INTO charge_requests
           (user_id, deposit_account_id, idempotency_key, amount,
            depositor_name, depositor_name_normalized, status)
         VALUES (?, ?, ?, 5000, 'V7777 탈퇴 테스트 학생', 'V7777탈퇴테스트학생', 'pending')`,
        [userId, depositAccountId, randomUUID()],
      );

      const user = (await userRepository.findById(userId)) as User;
      expect(await chargeRequestRepository.findOpenByUserId(userId)).toMatchObject({
        status: 'pending',
      });

      await expect(deleteMe({ user })).rejects.toSatisfy((error) => {
        expectConflict(error);
        return true;
      });

      // 아무것도 바뀌지 않았어요.
      const stillThere = await userRepository.findById(userId);
      expect(stillThere?.email).not.toBeNull();
      const [auditRows] = await pool.execute<RowDataPacket[]>(
        `SELECT id FROM audit_logs WHERE actor_user_id = ?`,
        [userId],
      );
      expect(auditRows).toHaveLength(0);
    } finally {
      await cleanup({ userId, memberId, depositAccountId });
    }
  });

  it('캐셔 · 반장으로 운영 중인 부스가 있어도 탈퇴되고, 반장 표시 · 캐셔 행 · 반장 웹 계정이 꺼진다', async () => {
    const pool = getPool();
    let userId: number | null = null;
    let memberId: number | null = null;
    const boothIds: number[] = [];

    try {
      ({ userId, memberId } = await createMemberUser(unique('srv19-booth')));
      const [classes] = await pool.query<IdRow[]>('SELECT id FROM classes ORDER BY id LIMIT 1');
      const classId = classes[0].id;

      const [booth] = await pool.execute<ResultSetHeader>(
        `INSERT INTO booths (class_id, name, open_time, close_time, booth_code)
         VALUES (?, ?, '10:00:00', '15:00:00', ?)`,
        [
          classId,
          '탈퇴 테스트 부스',
          String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'),
        ],
      );
      boothIds.push(booth.insertId);
      await pool.execute(`INSERT INTO booth_cashiers (booth_id, user_id) VALUES (?, ?)`, [
        booth.insertId,
        userId,
      ]);
      await pool.execute(
        `UPDATE school_members SET class_id = ?, is_class_leader = TRUE WHERE id = ?`,
        [classId, memberId],
      );
      const [admin] = await pool.execute<ResultSetHeader>(
        `INSERT INTO admin_accounts (email, name, role, user_id) VALUES (?, ?, 'class_leader', ?)`,
        [`admin-${userId}@sdh.hs.kr`, '반장 계정', userId],
      );
      const adminId = admin.insertId;

      const user = (await userRepository.findById(userId)) as User;
      const result = await deleteMe({ user });
      expect(result.forfeitedCredit).toBe(3000);
      expect(await userRepository.findById(userId)).toBeNull();

      // 탈퇴를 막는 대신 같은 트랜잭션에서 권한을 꺼요.
      const [cashiers] = await pool.execute<CashierRow[]>(
        `SELECT deleted_at FROM booth_cashiers WHERE user_id = ?`,
        [userId],
      );
      expect(cashiers).toHaveLength(1);
      expect(cashiers[0].deleted_at).not.toBeNull();

      const [memberRows] = await pool.execute<ClassLeaderRow[]>(
        `SELECT is_class_leader FROM school_members WHERE id = ?`,
        [memberId],
      );
      expect(memberRows[0].is_class_leader).toBe(0);

      const [adminRows] = await pool.execute<DisabledRow[]>(
        `SELECT disabled_at FROM admin_accounts WHERE id = ?`,
        [adminId],
      );
      expect(adminRows[0].disabled_at).not.toBeNull();
    } finally {
      await cleanup({ userId, memberId, boothIds });
    }
  });

  it('선생님 웹 계정은 꺼지 않고, 반장 웹 계정만 꺼진다', async () => {
    const pool = getPool();
    let userId: number | null = null;
    let memberId: number | null = null;
    let teacherAdminId: number | null = null;
    let leaderAdminId: number | null = null;

    try {
      ({ userId, memberId } = await createMemberUser(unique('srv19-admin')));
      const [teacher] = await pool.execute<ResultSetHeader>(
        `INSERT INTO admin_accounts (email, name, role, user_id) VALUES (?, ?, 'teacher', ?)`,
        [`teacher-${userId}@sdh.hs.kr`, '선생님 계정', userId],
      );
      teacherAdminId = teacher.insertId;
      const [leader] = await pool.execute<ResultSetHeader>(
        `INSERT INTO admin_accounts (email, name, role, user_id) VALUES (?, ?, 'class_leader', ?)`,
        [`leader-${userId}@sdh.hs.kr`, '반장 계정', userId],
      );
      leaderAdminId = leader.insertId;

      const user = (await userRepository.findById(userId)) as User;
      const result = await deleteMe({ user });
      expect(result.forfeitedCredit).toBe(3000);

      const [rows] = await pool.execute<AdminRow[]>(
        `SELECT id, disabled_at FROM admin_accounts WHERE user_id = ? ORDER BY id`,
        [userId],
      );
      expect(rows.find((row) => row.id === teacherAdminId)?.disabled_at).toBeNull();
      expect(rows.find((row) => row.id === leaderAdminId)?.disabled_at).not.toBeNull();
    } finally {
      await cleanup({ userId, memberId });
    }
  });

  it('다른 연결이 회원 행을 잠그고 잔액을 바꾸면, 그 커밋 뒤에 탈퇴하고 바뀐 잔액을 소멸액으로 쓴다', async () => {
    const pool = getPool();
    let userId: number | null = null;
    let memberId: number | null = null;
    const blocker = await pool.getConnection();
    let released = false;

    try {
      ({ userId, memberId } = await createMemberUser(unique('srv19-lock')));
      const user = (await userRepository.findById(userId)) as User;
      expect(user.creditBalance).toBe(3000);

      // 다른 연결이 회원 행을 잠그고 잔액을 5000 으로 바꿔 둔 채 커밋을 미뤄요.
      await blocker.beginTransaction();
      await blocker.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
      await blocker.execute('UPDATE users SET credit_balance = 5000 WHERE id = ?', [userId]);

      const deletion = deleteMe({ user });
      // 탈퇴가 회원 행 잠금에서 기다리는지 확인해요.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await blocker.commit();
      blocker.release();
      released = true;

      const result = await deletion;
      // 탈퇴 전에 읽어 둔 3000 이 아니라, 잠금이 풀린 뒤 읽은 5000 이 소멸액이에요.
      expect(result.forfeitedCredit).toBe(5000);
    } finally {
      if (!released) {
        await blocker.rollback().catch(() => undefined);
        blocker.release();
      }
      await cleanup({ userId, memberId });
    }
  });

  it('같은 계정 탈퇴 두 번을 동시에 보내면 하나만 성공한다', async () => {
    let userId: number | null = null;
    let memberId: number | null = null;

    try {
      ({ userId, memberId } = await createMemberUser(unique('srv19-concurrent')));
      const user = (await userRepository.findById(userId)) as User;

      const results = await Promise.allSettled([deleteMe({ user }), deleteMe({ user })]);

      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expectConflict(rejected[0].reason);

      const [auditRows] = await getPool().execute<RowDataPacket[]>(
        `SELECT id FROM audit_logs WHERE actor_user_id = ?`,
        [userId],
      );
      expect(auditRows).toHaveLength(1);
    } finally {
      await cleanup({ userId, memberId });
    }
  });

  it('같은 계정을 두 번 지우면 두 번째는 409 이다', async () => {
    let userId: number | null = null;
    let memberId: number | null = null;

    try {
      ({ userId, memberId } = await createMemberUser(unique('srv19-twice')));
      const user = (await userRepository.findById(userId)) as User;

      const first = await deleteMe({ user });
      expect(first.forfeitedCredit).toBe(3000);

      // 첫 요청이 잠그기 전에 읽어 둔 토큰으로 한 번 더 와도 (미들웨어를 이미 통과한 경우) 409 예요.
      await expect(deleteMe({ user })).rejects.toSatisfy((error) => {
        expectConflict(error);
        return true;
      });
    } finally {
      await cleanup({ userId, memberId });
    }
  });
});
