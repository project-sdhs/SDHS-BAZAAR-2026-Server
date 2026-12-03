import { createHash, randomBytes } from 'node:crypto';

import { SignJWT } from 'jose';
import type { PoolConnection } from 'mysql2/promise';

import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  getAccessTokenSecret,
} from '../config/auth.js';
import { isSchoolEmail } from '../config/social.js';
import { withTransaction } from '../db/transaction.js';
import type {
  AuthUser,
  IssuedTokens,
  RefreshResult,
  SocialIdentity,
  SocialLoginInput,
  SocialLoginResult,
} from '../models/auth.model.js';
import type { RefreshTokenPlatform } from '../models/refresh-token.model.js';
import type { SchoolMember } from '../models/school-member.model.js';
import type { User } from '../models/user.model.js';
import * as refreshTokenRepository from '../repositories/refresh-token.repository.js';
import * as schoolMemberRepository from '../repositories/school-member.repository.js';
import * as userRepository from '../repositories/user.repository.js';
import { ForbiddenError, InternalServerError, UnauthorizedError } from '../utils/http-error.js';
import { verifySocialToken } from './social-token.service.js';

/**
 * SRV-18: 앱 인증
 *
 * - POST /auth/social  : 소셜 토큰을 확인하고 회원을 찾거나 만들고, Access · Refresh 토큰을 발급해요.
 * - POST /auth/refresh : Refresh 토큰을 확인하고 새 토큰으로 바꿔 줘요. (한 번 쓴 토큰은 다시 못 써요)
 * - POST /auth/logout  : Refresh 토큰을 폐기해요.
 */

/** 로그인이 만료됐을 때 앱에 보여 줄 문장 (앱은 이때 로그인 화면으로 돌아가요) */
const LOGIN_EXPIRED_MESSAGE = '로그인이 만료됐어요. 다시 로그인해 주세요.';

/** 예측할 수 없는 Refresh 토큰을 만들어요. (32바이트 → base64url 43자) */
function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/** DB 에는 토큰 원문 대신 SHA-256 해시만 저장해요. (DB 가 새어도 토큰을 만들 수 없게) */
function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 회원 id 로 Access 토큰(HS256 JWT)을 만들어요. app-auth 미들웨어가 같은 비밀키로 확인해요. */
async function signAccessToken(userId: number): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000);

  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(String(userId))
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + ACCESS_TOKEN_TTL_SECONDS)
    .sign(getAccessTokenSecret());
}

/** 로그인 응답에 넣을 회원 정보만 골라요. */
function toAuthUser(user: User): AuthUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    schoolMemberId: user.schoolMemberId,
  };
}

interface IssuedSession extends IssuedTokens {
  refreshTokenId: number;
}

/** Access 토큰과 (새) Refresh 토큰을 만들어요. refresh_tokens 저장은 같은 트랜잭션에서 해요. */
async function issueSession(
  userId: number,
  platform: RefreshTokenPlatform | null,
  connection?: PoolConnection,
): Promise<IssuedSession> {
  const refreshToken = newRefreshToken();

  const refreshTokenId = await refreshTokenRepository.insert(
    {
      userId,
      tokenHash: hashRefreshToken(refreshToken),
      platform,
      ttlSeconds: REFRESH_TOKEN_TTL_SECONDS,
    },
    connection,
  );

  return {
    accessToken: await signAccessToken(userId),
    refreshToken,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenId,
  };
}

/**
 * 학교 명부(school_members)에서 같은 이메일을 찾아요.
 * provider 가 확인해 준 학교 계정 이메일(@sdh.hs.kr)일 때만 찾아요.
 */
async function findSchoolMember(identity: SocialIdentity): Promise<SchoolMember | null> {
  if (!identity.emailVerified || identity.email === null || !isSchoolEmail(identity.email)) {
    return null;
  }

  return schoolMemberRepository.findByEmail(identity.email);
}

/**
 * 소셜 로그인. 처음 보는 계정이면 회원을 만들고, 이미 있으면 마지막 로그인 시각만 남겨요.
 * 탈퇴한 계정은 새로 만들지 않고 403 으로 막아요. (같은 소셜 계정으로 다시 가입해 탈퇴를 피하지 못하게)
 */
export async function socialLogin(input: SocialLoginInput): Promise<SocialLoginResult> {
  const identity = await verifySocialToken(input.provider, input.token);
  const schoolMember = await findSchoolMember(identity);

  return withTransaction(async (connection) => {
    const existing = await userRepository.findByAuthIncludingDeleted(
      identity.provider,
      identity.subject,
      connection,
    );

    if (existing !== null && existing.deletedAt !== null) {
      throw new ForbiddenError({
        message: '탈퇴한 계정이에요. 같은 계정으로는 다시 로그인할 수 없어요.',
      });
    }

    let userId: number;
    if (existing === null) {
      userId = await userRepository.insert(
        {
          authProvider: identity.provider,
          authSubject: identity.subject,
          email: identity.email,
          googleHostedDomain: identity.googleHostedDomain,
          name: identity.name,
          schoolMemberId: schoolMember?.id ?? null,
        },
        connection,
      );
    } else {
      userId = existing.id;
      if (existing.schoolMemberId === null && schoolMember !== null) {
        await userRepository.linkSchoolMember(userId, schoolMember.id, connection);
      }
      await userRepository.updateLastLogin(userId, connection);
    }

    const user = await userRepository.findById(userId, connection);
    if (user === null) {
      // 방금 만들었거나 잠근 회원이라 나올 수 없어요. (DB 가 이상한 경우)
      throw new InternalServerError();
    }

    const session = await issueSession(userId, input.platform ?? null, connection);
    return {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      expiresIn: session.expiresIn,
      user: toAuthUser(user),
    };
  });
}

/**
 * Refresh 토큰을 새 것으로 바꿔 줘요. (회전)
 * - 한 번 쓴 토큰은 'rotated' 로 폐기되고, 다시 보내면 401 이에요.
 * - 폐기된 토큰을 또 보내면 탈취 의심이라 그 회원의 살아 있는 토큰을 모두 끊어요. ('reuse_detected')
 * - 만료 · 폐기 · 탈퇴 회원은 401 이에요.
 */
export async function refresh(input: { refreshToken: string }): Promise<RefreshResult> {
  const tokenHash = hashRefreshToken(input.refreshToken);

  return withTransaction(async (connection) => {
    const stored = await refreshTokenRepository.findByTokenHash(tokenHash, connection);

    if (stored === null) {
      throw new UnauthorizedError({ message: LOGIN_EXPIRED_MESSAGE });
    }

    if (stored.revokedAt !== null) {
      // 이미 회전으로 바뀐 토큰이 다시 왔어요. 같은 토큰이 두 곳에서 쓰인 것으로 보고 모두 끊어요.
      if (stored.revokedReason === 'rotated') {
        await refreshTokenRepository.revokeActiveByUserId(
          stored.userId,
          'reuse_detected',
          connection,
        );
      }
      throw new UnauthorizedError({ message: LOGIN_EXPIRED_MESSAGE });
    }

    if (new Date(stored.expiresAt).getTime() <= Date.now()) {
      throw new UnauthorizedError({ message: LOGIN_EXPIRED_MESSAGE });
    }

    const user = await userRepository.findById(stored.userId, connection);
    if (user === null) {
      // 탈퇴한 회원은 남은 토큰도 쓸 수 없어요.
      await refreshTokenRepository.revokeById(stored.id, 'account_deleted', { connection });
      throw new UnauthorizedError({ message: LOGIN_EXPIRED_MESSAGE });
    }

    const session = await issueSession(user.id, stored.platform, connection);
    await refreshTokenRepository.revokeById(stored.id, 'rotated', {
      connection,
      replacedById: session.refreshTokenId,
    });

    return {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      expiresIn: session.expiresIn,
    };
  });
}

/**
 * 로그아웃: Refresh 토큰을 폐기해요.
 * 이미 폐기됐거나 없는 토큰이어도 성공으로 처리해요. (앱이 두 번 보내도 문제 없게)
 */
export async function logout(input: { refreshToken: string }): Promise<void> {
  const stored = await refreshTokenRepository.findByTokenHash(hashRefreshToken(input.refreshToken));

  if (stored === null || stored.revokedAt !== null) {
    return;
  }

  await refreshTokenRepository.revokeById(stored.id, 'logout');
}
