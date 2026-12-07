import { createHash, randomBytes } from 'node:crypto';

import { SignJWT } from 'jose';
import type { PoolConnection } from 'mysql2/promise';

import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  getAccessTokenSecret,
} from '../config/auth.js';
import { SCHOOL_EMAIL_DOMAIN, isSchoolEmail } from '../config/social.js';
import { withTransaction } from '../db/transaction.js';
import type {
  IssuedTokens,
  RefreshResult,
  SocialIdentity,
  SocialLoginInput,
  SocialLoginResult,
} from '../models/auth.model.js';
import { TOKEN_TYPE } from '../models/auth.model.js';
import type { RefreshTokenPlatform } from '../models/refresh-token.model.js';
import * as bazaarSettingsRepository from '../repositories/bazaar-settings.repository.js';
import * as refreshTokenRepository from '../repositories/refresh-token.repository.js';
import * as schoolMemberRepository from '../repositories/school-member.repository.js';
import * as userRepository from '../repositories/user.repository.js';
import { InternalServerError, UnauthorizedError } from '../utils/http-error.js';
import { buildAppUser } from './app-user.service.js';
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

/** 로그인 응답에 넣을 회원 정보는 app-user 서비스가 GET /users/me 와 같은 모양으로 만들어요. */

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
    accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
    refreshToken,
    refreshTokenExpiresIn: REFRESH_TOKEN_TTL_SECONDS,
    tokenType: TOKEN_TYPE,
    refreshTokenId,
  };
}

/**
 * 학교 명부 자동 연결 대상인지. (ERD 규칙 37)
 * 학교 Google Workspace 계정(`hd` 가 학교 도메인)이 확인한 학교 이메일일 때만 연결해요.
 * 카카오 · Apple · 개인 Gmail 은 이메일이 같아도 연결하지 않아요.
 */
function isSchoolGoogleAccount(identity: SocialIdentity): boolean {
  return (
    identity.provider === 'google' &&
    identity.emailVerified &&
    identity.googleHostedDomain === SCHOOL_EMAIL_DOMAIN &&
    isSchoolEmail(identity.email)
  );
}

/**
 * 학교 명부에 아직 연결되지 않은 회원이면 명부에 연결해요. (ERD 규칙 37)
 * - 사용자 행을 먼저 잠근 뒤 이 함수를 불러요. 여기서는 구성원 행을 잠가요. (사용자 → 구성원 순서)
 * - 그 명부에 이미 다른 살아 있는 회원이 붙어 있으면 연결하지 않고 방문객으로 남겨요.
 */
async function linkSchoolMember(
  userId: number,
  currentSchoolMemberId: number | null,
  identity: SocialIdentity,
  connection: PoolConnection,
): Promise<void> {
  if (currentSchoolMemberId !== null || identity.email === null) {
    return;
  }
  if (!isSchoolGoogleAccount(identity)) {
    return;
  }

  const member = await schoolMemberRepository.findByEmail(identity.email, connection);
  if (member === null) {
    return;
  }

  const owner = await userRepository.findBySchoolMemberId(member.id, connection);
  if (owner !== null && owner.id !== userId) {
    return;
  }

  await userRepository.linkSchoolMember(userId, member.id, connection);
}

/**
 * 소셜 로그인. 처음 보는 계정이면 회원을 만들고, 이미 있으면 마지막 로그인 시각만 남겨요.
 * 탈퇴한 계정(deleted_at)은 없는 회원이라 같은 OAuth 로 오면 새 계정을 만들어요. (ERD 규칙 39)
 * 응답의 user 는 GET /users/me 와 같은 모양이라, 앱이 로그인 직후 따로 /users/me 를 부르지 않아도 돼요.
 */
export async function socialLogin(input: SocialLoginInput): Promise<SocialLoginResult> {
  const identity = await verifySocialToken(input.provider, input.token);

  const session = await withTransaction(async (connection) => {
    let existing = await userRepository.findByAuth(identity.provider, identity.subject, connection);

    // ERD 규칙 39: 없는 회원은 FOR UPDATE 로 잠을 수 없어서, 설정 1행을 잠근 뒤 다시 찾아요.
    // (READ COMMITTED 라 잠그지 않으면 거의 동시에 온 첫 로그인이 둘 다 "없음"을 보고 회원을 둘 만듦)
    if (existing === null) {
      await bazaarSettingsRepository.lockSingleton(connection);
      existing = await userRepository.findByAuth(identity.provider, identity.subject, connection);
    }

    const isNewUser = existing === null;

    let userId: number;
    if (existing === null) {
      userId = await userRepository.insert(
        {
          authProvider: identity.provider,
          authSubject: identity.subject,
          email: identity.email,
          googleHostedDomain: identity.googleHostedDomain,
          name: identity.name,
          schoolMemberId: null,
        },
        connection,
      );
      await linkSchoolMember(userId, null, identity, connection);
    } else {
      userId = existing.id;
      await linkSchoolMember(userId, existing.schoolMemberId, identity, connection);
      await userRepository.updateLastLogin(userId, connection);
    }

    const user = await userRepository.findById(userId, connection);
    if (user === null) {
      // 방금 만들었거나 잠근 회원이라 나올 수 없어요. (DB 가 이상한 경우)
      throw new InternalServerError();
    }

    const issued = await issueSession(userId, input.platform ?? null, connection);
    return { user, issued, isNewUser };
  });

  // 회원 정보는 트랜잭션이 끝난 뒤에 읽어요. (방금 만든 회원도 커밋된 뒤에 보여요)
  const user = await buildAppUser(session.user);

  return {
    accessToken: session.issued.accessToken,
    accessTokenExpiresIn: session.issued.accessTokenExpiresIn,
    refreshToken: session.issued.refreshToken,
    refreshTokenExpiresIn: session.issued.refreshTokenExpiresIn,
    tokenType: session.issued.tokenType,
    isNewUser: session.isNewUser,
    user,
  };
}

/**
 * Refresh 토큰을 새 것으로 바꿔 줘요. (회전)
 * - 한 번 쓴 토큰은 'rotated' 로 폐기되고, 다시 보내면 401 이에요.
 * - 폐기된 토큰(회전 · 로그아웃 모두)을 또 보내면 탈취 의심이라 그 회원의 살아 있는 토큰을 모두 끊어요. ('reuse_detected')
 * - 만료 · 폐기 · 탈퇴 회원은 401 이에요.
 *
 * 폐기는 트랜잭션 안에서 기록하고 커밋한 뒤에 401 을 던져요. (401 을 안에서 던지면 ROLLBACK 이라 폐기가 사라짐)
 */
export async function refresh(input: { refreshToken: string }): Promise<RefreshResult> {
  const tokenHash = hashRefreshToken(input.refreshToken);

  const result = await withTransaction(async (connection): Promise<RefreshResult | null> => {
    const stored = await refreshTokenRepository.findByTokenHash(tokenHash, connection);

    if (stored === null) {
      return null;
    }

    if (stored.revokedAt !== null) {
      // 이미 폐기된 토큰이 다시 왔어요. (회전 · 로그아웃 모두) 같은 토큰이 두 곳에서 쓰인 것으로 보고 모두 끊어요.
      await refreshTokenRepository.revokeActiveByUserId(
        stored.userId,
        'reuse_detected',
        connection,
      );
      return null;
    }

    if (new Date(stored.expiresAt).getTime() <= Date.now()) {
      return null;
    }

    const user = await userRepository.findById(stored.userId, connection);
    if (user === null) {
      // 탈퇴한 회원은 남은 토큰도 쓸 수 없어요.
      await refreshTokenRepository.revokeById(stored.id, 'account_deleted', { connection });
      return null;
    }

    const session = await issueSession(user.id, stored.platform, connection);
    await refreshTokenRepository.revokeById(stored.id, 'rotated', {
      connection,
      replacedById: session.refreshTokenId,
    });

    // 내부 값(refreshTokenId)은 빼고 API 명세의 토큰 묶음만 돌려줘요.
    return {
      accessToken: session.accessToken,
      accessTokenExpiresIn: session.accessTokenExpiresIn,
      refreshToken: session.refreshToken,
      refreshTokenExpiresIn: session.refreshTokenExpiresIn,
      tokenType: session.tokenType,
    };
  });

  if (result === null) {
    throw new UnauthorizedError({ message: LOGIN_EXPIRED_MESSAGE });
  }

  return result;
}

/**
 * 로그아웃: 로그인한 본인의 Refresh 토큰만 폐기해요. (API 명세: 권한은 로그인한 사용자 본인 것만)
 * 이미 폐기됐거나 없는 토큰, 다른 사람 토큰이어도 204 로 조용히 끝내요. (앱이 두 번 보내도 문제 없게)
 */
export async function logout(input: { refreshToken: string }, userId: number): Promise<void> {
  const stored = await refreshTokenRepository.findByTokenHash(hashRefreshToken(input.refreshToken));

  if (stored === null || stored.revokedAt !== null || stored.userId !== userId) {
    return;
  }

  await refreshTokenRepository.revokeById(stored.id, 'logout');
}
