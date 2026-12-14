import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';

import { getKakaoAppId, getProviderAudiences } from '../config/social.js';
import type { SocialIdentity } from '../models/auth.model.js';
import type { AuthProvider } from '../models/user.model.js';
import { InternalServerError, UnauthorizedError } from '../utils/http-error.js';

/**
 * SRV-18: 소셜 로그인 토큰 검증
 *
 * - Google · Apple 은 앱에서 받은 ID 토큰(JWT)을 각 회사의 공개키(JWKS)로 확인해요.
 * - 카카오는 앱에서 받은 Access 토큰을 카카오 API 에 물어서 확인해요.
 *   먼저 토큰 정보 API 로 `app_id`(우리 앱이 발급한 토큰인지)를 확인하고, 그다음 회원 정보를 읽어요.
 * - 네트워크를 타는 부분은 deps 로 바꿀 수 있어서, 테스트에서는 가짜 키 · 가짜 fetch 를 넣어요.
 */

/** Google ID 토큰의 iss (두 가지 모양을 모두 받아요) */
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

const APPLE_ISSUER = 'https://appleid.apple.com';

const KAKAO_USER_API = 'https://kapi.kakao.com/v2/user/me';

/** Access 토큰 정보(만료 · 우리 앱 발급 여부)를 확인하는 API */
const KAKAO_TOKEN_INFO_API = 'https://kapi.kakao.com/v1/user/access_token_info';

/** provider 가 토큰을 확인해 주지 못했을 때 앱에 보여 줄 문장 */
const INVALID_TOKEN_MESSAGE = '소셜 로그인 정보를 확인하지 못했어요. 다시 로그인해 주세요.';

/** 토큰 확인에 걸린 시간 제한 (카카오 API · 공개키 내려받기) */
const REQUEST_TIMEOUT_MS = 5_000;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SocialTokenVerifierDeps {
  /** Google 공개키. 테스트에서는 createLocalJWKSet 으로 만든 가짜 키를 넣어요. */
  googleJwks?: JWTVerifyGetKey;
  /** Apple 공개키 */
  appleJwks?: JWTVerifyGetKey;
  /** 카카오 API 를 부르는 fetch. 테스트에서는 가짜 함수를 넣어요. */
  fetch?: FetchLike;
}

/**
 * 한 번의 검증에만 적용할 조건. (SRV-33 백오피스 로그인의 audience 제한)
 * 비우면 provider 별 기본 설정(config/social)을 그대로 써요.
 */
export interface SocialTokenVerifyOptions {
  /**
   * 허용할 audience 목록. 넘기면 기본 목록 대신 이 목록만 확인해요.
   * 백오피스는 웹 클라이언트 토큰만 받아야 해서 GOOGLE_WEB_CLIENT_IDS 를 넘겨요.
   */
  audiences?: readonly string[];
}

export type SocialTokenVerifier = (
  provider: AuthProvider,
  token: string,
  options?: SocialTokenVerifyOptions,
) => Promise<SocialIdentity>;

function invalidToken(): UnauthorizedError {
  return new UnauthorizedError({ message: INVALID_TOKEN_MESSAGE });
}

/**
 * 서명 · 만료 · audience 문제는 "앱이 보낸 토큰이 잘못됨"(401)이에요.
 * 그 밖의 에러(공개키 서버에 못 붙는 등)는 서버 쪽 문제라 그대로 올려서 500 으로 처리해요.
 */
function tokenError(error: unknown): unknown {
  return error instanceof errors.JOSEError ? invalidToken() : error;
}

/** 토큰의 sub 은 비어 있지 않은 문자열이어야 해요. */
function subjectOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidToken();
  }
  return value;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 이메일은 소문자로 맞춰서 저장해요. (명부(school_members) 이메일과 비교하기 쉽게) */
function emailOf(value: unknown): string | null {
  const email = stringOrNull(value);
  return email === null ? null : email.toLowerCase();
}

async function verifyGoogle(
  token: string,
  jwks: JWTVerifyGetKey | undefined,
  keys: () => JWTVerifyGetKey,
  audiences?: readonly string[],
): Promise<SocialIdentity> {
  const clientIds = audiences ?? getProviderAudiences('google') ?? [];

  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwks ?? keys(), {
      issuer: GOOGLE_ISSUERS,
      audience: [...clientIds],
      algorithms: ['RS256'],
    }));
  } catch (error) {
    throw tokenError(error);
  }

  return {
    provider: 'google',
    subject: subjectOf(payload.sub),
    email: emailOf(payload.email),
    name: stringOrNull(payload.name),
    // Google 은 확인한 이메일에만 true 를 줘요.
    emailVerified: payload.email_verified === true,
    googleHostedDomain: stringOrNull(payload.hd),
  };
}

async function verifyApple(
  token: string,
  jwks: JWTVerifyGetKey | undefined,
  keys: () => JWTVerifyGetKey,
): Promise<SocialIdentity> {
  const clientIds = getProviderAudiences('apple') ?? [];

  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwks ?? keys(), {
      issuer: APPLE_ISSUER,
      audience: clientIds,
      algorithms: ['RS256'],
    }));
  } catch (error) {
    throw tokenError(error);
  }

  return {
    provider: 'apple',
    subject: subjectOf(payload.sub),
    email: emailOf(payload.email),
    // Apple 은 이름을 토큰에 넣지 않아요. 앱이 처음 로그인할 때 받은 이름을 따로 보관해야 해요.
    name: null,
    // Apple 은 확인한 이메일에 email_verified 를 넣어 줘요. (문자열 "true" 로 올 때도 있어요)
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    googleHostedDomain: null,
  };
}

/** 카카오 /v2/user/me 응답에서 읽어 낸 값 */
interface KakaoProfile {
  subject: string;
  email: string | null;
  name: string | null;
  emailVerified: boolean;
}

/** 카카오 /v2/user/me 응답에서 필요한 값만 꺼내요. */
function readKakaoProfile(body: unknown): KakaoProfile {
  if (typeof body !== 'object' || body === null) {
    throw new InternalServerError({ message: '카카오 로그인 응답을 읽지 못했어요.' });
  }

  const {
    id,
    kakao_account: account,
    properties,
  } = body as {
    id?: unknown;
    kakao_account?: unknown;
    properties?: unknown;
  };

  const subject = typeof id === 'number' || typeof id === 'string' ? subjectOf(String(id)) : null;
  if (subject === null) {
    throw new InternalServerError({ message: '카카오 로그인 응답에 회원 번호가 없어요.' });
  }

  const accountObject =
    typeof account === 'object' && account !== null
      ? (account as { email?: unknown; is_email_verified?: unknown; profile?: unknown })
      : {};
  const profile =
    typeof accountObject.profile === 'object' && accountObject.profile !== null
      ? (accountObject.profile as { nickname?: unknown })
      : {};
  const legacyProfile =
    typeof properties === 'object' && properties !== null
      ? (properties as { nickname?: unknown })
      : {};

  return {
    subject,
    email: emailOf(accountObject.email),
    name: stringOrNull(profile.nickname) ?? stringOrNull(legacyProfile.nickname),
    emailVerified: accountObject.is_email_verified === true,
  };
}

async function fetchKakao(doFetch: FetchLike, url: string, token: string): Promise<unknown> {
  let response: Response;
  try {
    response = await doFetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // 카카오 API 에 붙지 못한 것은 앱의 토큰 문제가 아니에요. (500)
    throw new InternalServerError({
      message: '카카오 로그인 확인 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
    });
  }

  // 401 은 "이 Access 토큰이 만료됐거나 잘못됨"이에요.
  if (response.status === 401 || response.status === 403) {
    throw invalidToken();
  }
  if (!response.ok) {
    throw new InternalServerError({ message: '카카오 로그인 확인에 실패했어요.' });
  }

  try {
    return await response.json();
  } catch {
    throw new InternalServerError({ message: '카카오 로그인 응답을 읽지 못했어요.' });
  }
}

/**
 * 카카오 토큰 정보 API 의 `app_id` 가 우리 앱 ID 와 같은지 확인해요. (ERD 규칙 40 · 리뷰)
 * 다르면 다른 앱(악성 앱 포함)이 받은 토큰이라 우리 앱에 그 사람으로 로그인할 수 없어요. (401)
 */
function assertKakaoAppId(body: unknown): void {
  if (typeof body !== 'object' || body === null) {
    throw new InternalServerError({ message: '카카오 토큰 정보를 읽지 못했어요.' });
  }

  const { app_id: appId } = body as { app_id?: unknown };
  if (typeof appId !== 'number' && typeof appId !== 'string') {
    throw new InternalServerError({ message: '카카오 토큰 정보에 앱 ID 가 없어요.' });
  }

  // 앱 ID 는 숫자로 오지만 env 는 문자열이라 둘 다 문자열로 맞춰 비교해요.
  if (String(appId) !== getKakaoAppId()) {
    throw invalidToken();
  }
}

async function verifyKakao(token: string, doFetch: FetchLike): Promise<SocialIdentity> {
  // 1) 이 토큰이 우리 앱(KAKAO_APP_ID)에서 발급된 것인지 먼저 확인해요.
  assertKakaoAppId(await fetchKakao(doFetch, KAKAO_TOKEN_INFO_API, token));

  // 2) 우리 앱 토큰이면 회원 정보를 읽어요.
  const profile = readKakaoProfile(await fetchKakao(doFetch, KAKAO_USER_API, token));
  return {
    provider: 'kakao',
    subject: profile.subject,
    email: profile.email,
    name: profile.name,
    emailVerified: profile.emailVerified,
    googleHostedDomain: null,
  };
}

/**
 * provider 별 토큰 검증기를 만들어요.
 * 인자를 비우면 실제 Google · Apple 공개키와 fetch 를 써요.
 */
export function createSocialTokenVerifier(deps: SocialTokenVerifierDeps = {}): SocialTokenVerifier {
  let googleJwks = deps.googleJwks;
  let appleJwks = deps.appleJwks;

  const googleKeys = () =>
    (googleJwks ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
      timeoutDuration: REQUEST_TIMEOUT_MS,
    }));
  const appleKeys = () =>
    (appleJwks ??= createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'), {
      timeoutDuration: REQUEST_TIMEOUT_MS,
    }));
  const doFetch: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));

  return async (provider, token, options) => {
    switch (provider) {
      case 'google':
        return verifyGoogle(token, googleJwks, googleKeys, options?.audiences);
      case 'apple':
        return verifyApple(token, appleJwks, appleKeys);
      case 'kakao':
        return verifyKakao(token, doFetch);
    }
  };
}

/** 서버가 실제로 쓰는 검증기 (Google · Apple 공개키, 카카오 API) */
export const verifySocialToken = createSocialTokenVerifier();
