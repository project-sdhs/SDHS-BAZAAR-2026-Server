import { createHash } from 'node:crypto';

import type { ResultSetHeader } from 'mysql2';
import { describe, expect, it } from 'vitest';

import { getPool } from '../../src/db/pool.js';
import * as refreshTokenRepository from '../../src/repositories/refresh-token.repository.js';
import * as userRepository from '../../src/repositories/user.repository.js';

/** SRV-18 에서 추가한 회원 · Refresh 토큰 저장소 함수 (실제 MySQL) */
describe('앱 인증 Repository DB 테스트', () => {
  it('회원을 만들고 찾고, 탈퇴한 계정은 살아 있는 회원 조회에서 빠진다', async () => {
    const pool = getPool();
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    let memberId: number | null = null;
    let otherMemberId: number | null = null;
    let userId: number | null = null;

    try {
      const [member] = await pool.execute<ResultSetHeader>(
        `INSERT INTO school_members (email, name, member_type, source)
         VALUES (?, ?, ?, ?)`,
        [`srv18-${unique}@sdh.hs.kr`, '테스트 학생', 'student', 'manual'],
      );
      memberId = member.insertId;

      const [otherMember] = await pool.execute<ResultSetHeader>(
        `INSERT INTO school_members (email, name, member_type, source)
         VALUES (?, ?, ?, ?)`,
        [`srv18-other-${unique}@sdh.hs.kr`, '다른 학생', 'student', 'manual'],
      );
      otherMemberId = otherMember.insertId;

      userId = await userRepository.insert({
        authProvider: 'google',
        authSubject: `srv18-${unique}`,
        email: `srv18-${unique}@sdh.hs.kr`,
        googleHostedDomain: 'sdh.hs.kr',
        name: '테스트 학생',
        schoolMemberId: memberId,
      });

      const created = await userRepository.findById(userId);
      expect(created).toMatchObject({
        id: userId,
        authProvider: 'google',
        email: `srv18-${unique}@sdh.hs.kr`,
        googleHostedDomain: 'sdh.hs.kr',
        schoolMemberId: memberId,
      });
      expect(created?.verifiedAt).not.toBeNull();
      expect(created?.lastLoginAt).not.toBeNull();

      // 다시 로그인하면 last_login_at 이 갱신돼요.
      const before = created?.lastLoginAt;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await userRepository.updateLastLogin(userId);
      const after = await userRepository.findById(userId);
      expect(new Date(after?.lastLoginAt ?? 0).getTime()).toBeGreaterThan(
        new Date(before ?? 0).getTime(),
      );

      // 이미 연결된 회원은 다른 명부로 바꾸지 않아요. (관리자가 정한 연결을 로그인이 덮어쓰지 않게)
      await userRepository.linkSchoolMember(userId, otherMemberId);
      expect((await userRepository.findById(userId))?.schoolMemberId).toBe(memberId);

      // 명부에 없던 회원은 연결해요.
      const unlinkedId = await userRepository.insert({
        authProvider: 'kakao',
        authSubject: `srv18-kakao-${unique}`,
        email: `srv18-kakao-${unique}@sdh.hs.kr`,
        googleHostedDomain: null,
        name: null,
        schoolMemberId: null,
      });

      try {
        await userRepository.linkSchoolMember(unlinkedId, otherMemberId);
        expect((await userRepository.findById(unlinkedId))?.schoolMemberId).toBe(otherMemberId);
      } finally {
        await pool.execute('DELETE FROM users WHERE id = ?', [unlinkedId]);
      }

      // 탈퇴하면 살아 있는 회원 조회(findByAuth)에서 빠져요. (ERD 규칙 39: 같은 OAuth 로 오면 새 계정)
      await pool.execute('UPDATE users SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
        userId,
      ]);
      expect(await userRepository.findByAuth('google', `srv18-${unique}`)).toBeNull();

      // 탈퇴한 회원과 같은 (provider, subject) 로 새 회원을 만들 수 있어요.
      const againId = await userRepository.insert({
        authProvider: 'google',
        authSubject: `srv18-${unique}`,
        email: `srv18-${unique}@sdh.hs.kr`,
        googleHostedDomain: 'sdh.hs.kr',
        name: '테스트 학생',
        schoolMemberId: null,
      });
      expect(againId).not.toBe(userId);
      expect((await userRepository.findByAuth('google', `srv18-${unique}`))?.id).toBe(againId);

      await pool.execute('DELETE FROM users WHERE id = ?', [againId]);
    } finally {
      if (userId !== null) {
        await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
      }
      if (memberId !== null) {
        await pool.execute('DELETE FROM school_members WHERE id = ?', [memberId]);
      }
      if (otherMemberId !== null) {
        await pool.execute('DELETE FROM school_members WHERE id = ?', [otherMemberId]);
      }
    }
  });

  it('Refresh 토큰을 저장하고, 회전 · 재사용 폐기를 기록한다', async () => {
    const pool = getPool();
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    let userId: number | null = null;

    try {
      const [user] = await pool.execute<ResultSetHeader>(
        `INSERT INTO users (auth_provider, auth_subject, email)
         VALUES (?, ?, ?)`,
        ['apple', `srv18-token-${unique}`, `srv18-token-${unique}@example.test`],
      );
      userId = user.insertId;

      const hashOf = (value: string) => createHash('sha256').update(value).digest('hex');

      const firstTokenId = await refreshTokenRepository.insert({
        userId,
        tokenHash: hashOf(`first-${unique}`),
        platform: 'ios',
        ttlSeconds: 60 * 60,
      });

      const stored = await refreshTokenRepository.findByTokenHash(hashOf(`first-${unique}`));
      expect(stored).toMatchObject({
        id: firstTokenId,
        userId,
        platform: 'ios',
        revokedAt: null,
        revokedReason: null,
        replacedById: null,
      });
      expect(new Date(stored?.expiresAt ?? 0).getTime()).toBeGreaterThan(Date.now());

      const secondTokenId = await refreshTokenRepository.insert({
        userId,
        tokenHash: hashOf(`second-${unique}`),
        platform: null,
        ttlSeconds: 60 * 60,
      });

      // 회전: 예전 토큰에 폐기 시각 · 이유 · 새 토큰 id 를 남겨요.
      await refreshTokenRepository.revokeById(firstTokenId, 'rotated', {
        replacedById: secondTokenId,
      });
      const rotated = await refreshTokenRepository.findByTokenHash(hashOf(`first-${unique}`));
      expect(rotated?.revokedReason).toBe('rotated');
      expect(rotated?.revokedAt).not.toBeNull();
      expect(rotated?.replacedById).toBe(secondTokenId);

      // 이미 폐기된 토큰은 이유를 덮어쓰지 않아요.
      await refreshTokenRepository.revokeById(firstTokenId, 'logout');
      expect((await refreshTokenRepository.findById(firstTokenId))?.revokedReason).toBe('rotated');

      // 탈취 의심: 회원의 살아 있는 토큰을 모두 끊어요. (이미 폐기된 것은 그대로)
      await refreshTokenRepository.revokeActiveByUserId(userId, 'reuse_detected');
      const remaining = await refreshTokenRepository.findByTokenHash(hashOf(`second-${unique}`));
      expect(remaining?.revokedReason).toBe('reuse_detected');
      expect((await refreshTokenRepository.findById(firstTokenId))?.revokedReason).toBe('rotated');
    } finally {
      if (userId !== null) {
        // refresh_tokens 는 users 를 참조하므로 먼저 지워요.
        await pool.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
        await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
      }
    }
  });
});
