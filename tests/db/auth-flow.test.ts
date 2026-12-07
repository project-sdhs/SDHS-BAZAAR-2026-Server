import { createHash } from 'node:crypto';

import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import type { SocialIdentity } from '../../src/models/auth.model.js';
import * as refreshTokenRepository from '../../src/repositories/refresh-token.repository.js';
import * as authService from '../../src/services/auth.service.js';
import { UnauthorizedError } from '../../src/utils/http-error.js';

// 소셜 로그인은 provider 토큰을 네트워크로 확인해요. DB 테스트에서는 확인 결과만 가짜로 넣고
// 그 뒤(트랜잭션 · 잠금 · 저장)는 실제 MySQL 로 돌려요.
const fakeVerifier = vi.hoisted(() => ({ verifySocialToken: vi.fn() }));
vi.mock('../../src/services/social-token.service.js', () => fakeVerifier);

/** 첫 로그인 두 개를 겹치게 만들려고 INSERT 앞에 잠깐 기다리는 시간 (ms) */
const insertDelay = vi.hoisted(() => ({ ms: 0 }));
vi.mock('../../src/repositories/user.repository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/repositories/user.repository.js')>();
  return {
    ...actual,
    insert: async (...args: Parameters<typeof actual.insert>) => {
      if (insertDelay.ms > 0) {
        await new Promise((resolve) => setTimeout(resolve, insertDelay.ms));
      }
      return actual.insert(...args);
    },
  };
});

// Access 토큰을 만드는 데 필요한 비밀키. CI DB 작업에는 .env 가 없어서 여기서 채워요.
process.env.JWT_ACCESS_SECRET ??= 'db-test-secret-0123456789-abcdefghijklmnop';

interface IdRow extends RowDataPacket {
  id: number;
}

interface TokenRow extends RowDataPacket {
  revoked_reason: string | null;
  replaced_by_id: number | null;
}

const pool = getPool();

function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function unique(prefix: string): string {
  return `srv18-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function googleIdentity(overrides: Partial<SocialIdentity> = {}): SocialIdentity {
  return {
    provider: 'google',
    subject: unique('sub'),
    email: null,
    name: '테스트 학생',
    emailVerified: false,
    googleHostedDomain: null,
    ...overrides,
  };
}

async function insertUser(authSubject: string): Promise<number> {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO users (auth_provider, auth_subject, email)
     VALUES (?, ?, ?)`,
    ['google', authSubject, `${authSubject}@example.test`],
  );
  return result.insertId;
}

async function insertToken(userId: number, value: string): Promise<number> {
  return refreshTokenRepository.insert({
    userId,
    tokenHash: hashOf(value),
    platform: 'android',
    ttlSeconds: 60 * 60,
  });
}

async function tokenRow(id: number): Promise<TokenRow | undefined> {
  const [rows] = await pool.execute<TokenRow[]>(
    'SELECT revoked_reason, replaced_by_id FROM refresh_tokens WHERE id = ?',
    [id],
  );
  return rows[0];
}

async function usersWithAuth(subject: string): Promise<IdRow[]> {
  const [rows] = await pool.execute<IdRow[]>(
    `SELECT id FROM users WHERE auth_provider = 'google' AND auth_subject = ? ORDER BY id`,
    [subject],
  );
  return rows;
}

afterAll(async () => {
  await closePool();
});

describe('앱 인증 서비스 DB 테스트 (실제 MySQL)', () => {
  it('같은 계정으로 첫 로그인이 동시에 와도 회원은 하나만 생긴다', async () => {
    const identity = googleIdentity();
    fakeVerifier.verifySocialToken.mockResolvedValue(identity);
    const createdUserIds: number[] = [];

    // 두 로그인이 둘 다 "회원 없음"을 본 뒤에 INSERT 하도록, INSERT 앞에서 잠깐 기다리게 해요.
    // 설정 행 잠금이 없으면 둘 다 INSERT 해서 회원이 둘 생기고, 잠금이 있으면 한 명만 생겨요.
    insertDelay.ms = 300;

    try {
      const pending = [
        authService.socialLogin({ provider: 'google', token: 'token-1', platform: 'android' }),
        authService.socialLogin({ provider: 'google', token: 'token-2', platform: 'ios' }),
      ];

      const [first, second] = await Promise.all(pending);
      createdUserIds.push(first.user.id, second.user.id);

      // 두 로그인이 같은 회원으로 들어가요. (설정 1행 잠금 → 다시 찾기)
      expect(first.user.id).toBe(second.user.id);
      const rows = await usersWithAuth(identity.subject);
      expect(rows.map((row) => row.id)).toEqual([first.user.id]);
    } finally {
      insertDelay.ms = 0;
      for (const userId of new Set(createdUserIds)) {
        await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
        await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
      }
    }
  });

  it('탈퇴한 계정으로 다시 로그인하면 새 계정이 생긴다 (ERD 규칙 39)', async () => {
    const identity = googleIdentity();
    fakeVerifier.verifySocialToken.mockResolvedValue(identity);
    const withdrawnId = await insertUser(identity.subject);
    let newUserId: number | null = null;

    try {
      await pool.execute('UPDATE users SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
        withdrawnId,
      ]);

      const result = await authService.socialLogin({ provider: 'google', token: 'token' });
      newUserId = result.user.id;

      expect(result.isNewUser).toBe(true);
      expect(newUserId).not.toBe(withdrawnId);
      expect((await usersWithAuth(identity.subject)).map((row) => row.id)).toEqual([
        withdrawnId,
        newUserId,
      ]);
    } finally {
      for (const userId of [withdrawnId, newUserId]) {
        if (userId !== null) {
          await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
          await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
        }
      }
    }
  });

  it('재사용을 감지한 폐기는 401 을 돌려주기 전에 커밋돼 남는다', async () => {
    const userId = await insertUser(unique('reuse'));
    const firstToken = unique('first-token');

    try {
      await insertToken(userId, firstToken);

      // 1) 처음 갱신: 성공하고 예전 토큰은 rotated 로 폐기돼요.
      const rotated = await authService.refresh({ refreshToken: firstToken });
      const [oldRow, newRow] = await Promise.all([
        refreshTokenRepository.findByTokenHash(hashOf(firstToken)),
        refreshTokenRepository.findByTokenHash(hashOf(rotated.refreshToken)),
      ]);
      expect(oldRow?.revokedReason).toBe('rotated');
      expect(oldRow?.replacedById).toBe(newRow?.id);

      // 2) 이미 회전된 토큰을 다시 보내면 401 이고, 남은 토큰은 reuse_detected 로 폐기돼요.
      await expect(authService.refresh({ refreshToken: firstToken })).rejects.toBeInstanceOf(
        UnauthorizedError,
      );

      // 401 을 던지면서 트랜잭션이 ROLLBACK 되면 이 폐기가 사라져요. 커밋됐는지 DB 에서 확인해요.
      const [againOld, againNew] = await Promise.all([tokenRow(oldRow!.id), tokenRow(newRow!.id)]);
      expect(againOld?.revoked_reason).toBe('rotated');
      expect(againNew?.revoked_reason).toBe('reuse_detected');
    } finally {
      await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
      await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
    }
  });

  it('로그아웃으로 폐기된 토큰이 다시 오면 다른 기기 토큰도 모두 끊는다', async () => {
    const userId = await insertUser(unique('logout-reuse'));
    const loggedOut = unique('logged-out-token');
    const otherDevice = unique('other-device-token');

    try {
      await insertToken(userId, loggedOut);
      const otherDeviceId = await insertToken(userId, otherDevice);

      await authService.logout({ refreshToken: loggedOut }, userId);

      await expect(authService.refresh({ refreshToken: loggedOut })).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
      expect((await tokenRow(otherDeviceId))?.revoked_reason).toBe('reuse_detected');
    } finally {
      await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
      await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
    }
  });

  it('학교 hd Google 계정은 같은 이메일의 명부에 연결하고, 학생 입금 코드는 학번이다', async () => {
    const email = `${unique('student')}@sdh.hs.kr`;
    const [member] = await pool.execute<ResultSetHeader>(
      `INSERT INTO school_members (email, name, member_type, student_no, source)
       VALUES (?, ?, 'student', ?, 'manual')`,
      [email, '테스트 학생', '2205'],
    );
    const identity = googleIdentity({
      email,
      emailVerified: true,
      googleHostedDomain: 'sdh.hs.kr',
    });
    fakeVerifier.verifySocialToken.mockResolvedValue(identity);
    let userId: number | null = null;

    try {
      const result = await authService.socialLogin({ provider: 'google', token: 'token' });
      userId = result.user.id;

      expect(result.user).toMatchObject({
        assigned: true,
        verified: true,
        schoolAccount: true,
        studentNo: '2205',
        // 학생은 학번이 곧 입금 코드예요. (users.deposit_code 는 비어 있음)
        depositCode: '2205',
      });

      const [rows] = await pool.execute<RowDataPacket[]>(
        'SELECT school_member_id FROM users WHERE id = ?',
        [userId],
      );
      expect(rows[0]?.school_member_id).toBe(member.insertId);
    } finally {
      if (userId !== null) {
        await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
        await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
      }
      await pool.execute('DELETE FROM school_members WHERE id = ?', [member.insertId]);
    }
  });

  it('명부 한 줄에 이미 다른 회원이 붙어 있으면 새 회원은 연결하지 않는다', async () => {
    const email = `${unique('taken')}@sdh.hs.kr`;
    const [member] = await pool.execute<ResultSetHeader>(
      `INSERT INTO school_members (email, name, member_type, student_no, source)
       VALUES (?, ?, 'student', ?, 'manual')`,
      [email, '이미 연결된 학생', '2206'],
    );
    const ownerId = await insertUser(unique('owner'));
    await pool.execute('UPDATE users SET school_member_id = ? WHERE id = ?', [
      member.insertId,
      ownerId,
    ]);

    const identity = googleIdentity({
      email,
      emailVerified: true,
      googleHostedDomain: 'sdh.hs.kr',
    });
    fakeVerifier.verifySocialToken.mockResolvedValue(identity);
    let userId: number | null = null;

    try {
      const result = await authService.socialLogin({ provider: 'google', token: 'token' });
      userId = result.user.id;

      expect(result.user).toMatchObject({ assigned: false, studentNo: null, verified: false });
      const [rows] = await pool.execute<RowDataPacket[]>(
        'SELECT school_member_id FROM users WHERE id = ?',
        [userId],
      );
      expect(rows[0]?.school_member_id).toBeNull();
    } finally {
      if (userId !== null) {
        await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
        await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
      }
      await pool.execute('DELETE FROM users WHERE id = ?', [ownerId]);
      await pool.execute('DELETE FROM school_members WHERE id = ?', [member.insertId]);
    }
  });

  it('카카오 계정은 학교 이메일이어도 명부에 연결하지 않는다', async () => {
    const email = `${unique('kakao')}@sdh.hs.kr`;
    const [member] = await pool.execute<ResultSetHeader>(
      `INSERT INTO school_members (email, name, member_type, student_no, source)
       VALUES (?, ?, 'student', ?, 'manual')`,
      [email, '카카오로 온 학생', '2207'],
    );
    const identity: SocialIdentity = {
      provider: 'kakao',
      subject: unique('kakao-sub'),
      email,
      name: '카카오로 온 학생',
      emailVerified: true,
      googleHostedDomain: null,
    };
    fakeVerifier.verifySocialToken.mockResolvedValue(identity);
    let userId: number | null = null;

    try {
      const result = await authService.socialLogin({ provider: 'kakao', token: 'token' });
      userId = result.user.id;

      expect(result.user).toMatchObject({
        assigned: false,
        studentNo: null,
        schoolAccount: false,
      });
      const [rows] = await pool.execute<RowDataPacket[]>(
        'SELECT school_member_id FROM users WHERE id = ?',
        [userId],
      );
      expect(rows[0]?.school_member_id).toBeNull();
    } finally {
      if (userId !== null) {
        await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
        await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
      }
      await pool.execute('DELETE FROM school_members WHERE id = ?', [member.insertId]);
    }
  });
});
