import { randomUUID } from 'node:crypto';

import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import type { User } from '../../src/models/user.model.js';
import * as adminAccountRepository from '../../src/repositories/admin-account.repository.js';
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

      // 개인 정보는 지우고, 재가입을 막는 로그인 식별자와 잔액(대사 규칙)은 남겨요.
      expect(row.deleted_at).not.toBeNull();
      expect(row.deleted_at?.toISOString()).toBe(result.deletedAt);
      expect(row.name).toBeNull();
      expect(row.email).toBeNull();
      expect(row.google_hosted_domain).toBeNull();
      expect(row.school_member_id).toBeNull();
      expect(row.verified_at).toBeNull();
      expect(row.deposit_code).toBeNull();
      expect(row.last_login_at).toBeNull();
      expect(row.auth_subject).toBe(tag);
      expect(Number(row.credit_balance)).toBe(3000);

      // 탈퇴한 회원은 일반 조회에서 빠지고, 탈퇴 계정 포함 조회로만 보여요.
      expect(await userRepository.findById(userId)).toBeNull();
      const withdrawn = await userRepository.findByAuthIncludingDeleted('google', tag);
      expect(withdrawn?.deletedAt).not.toBeNull();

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

  it('캐셔 · 반장으로 운영 중인 부스가 있으면 409, 부스를 정리하면 탈퇴된다', async () => {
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

      const user = (await userRepository.findById(userId)) as User;
      await expect(deleteMe({ user })).rejects.toSatisfy((error) => {
        expectConflict(error);
        return true;
      });

      // 캐셔 지정을 풀고 반장으로 바꿔도, 반의 부스를 운영하는 동안에는 지울 수 없어요.
      await pool.execute(`DELETE FROM booth_cashiers WHERE user_id = ?`, [userId]);
      await pool.execute(
        `UPDATE school_members SET class_id = ?, is_class_leader = TRUE WHERE id = ?`,
        [classId, memberId],
      );

      await expect(deleteMe({ user })).rejects.toSatisfy((error) => {
        expectConflict(error);
        return true;
      });

      // 반장을 풀면 탈퇴할 수 있어요.
      await pool.execute(`UPDATE school_members SET is_class_leader = FALSE WHERE id = ?`, [
        memberId,
      ]);
      const result = await deleteMe({ user });
      expect(result.forfeitedCredit).toBe(3000);
      expect(await userRepository.findById(userId)).toBeNull();
    } finally {
      await cleanup({ userId, memberId, boothIds });
    }
  });

  it('연결된 백오피스 계정이 있으면 409, 계정을 정리하면 탈퇴된다', async () => {
    const pool = getPool();
    let userId: number | null = null;
    let memberId: number | null = null;

    try {
      ({ userId, memberId } = await createMemberUser(unique('srv19-admin')));
      const [admin] = await pool.execute<ResultSetHeader>(
        `INSERT INTO admin_accounts (email, name, role, user_id) VALUES (?, ?, 'class_leader', ?)`,
        [`admin-${userId}@sdh.hs.kr`, '반장 계정', userId],
      );

      const user = (await userRepository.findById(userId)) as User;
      expect(await adminAccountRepository.findActiveByUserId(userId)).toMatchObject({
        id: admin.insertId,
      });
      await expect(deleteMe({ user })).rejects.toSatisfy((error) => {
        expectConflict(error);
        return true;
      });

      // 관리자가 계정을 비활성화하면 탈퇴할 수 있어요.
      await pool.execute(
        `UPDATE admin_accounts SET disabled_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
        [admin.insertId],
      );
      expect(await adminAccountRepository.findActiveByUserId(userId)).toBeNull();
      const result = await deleteMe({ user });
      expect(result.forfeitedCredit).toBe(3000);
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
