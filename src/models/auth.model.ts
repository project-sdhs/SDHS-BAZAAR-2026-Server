import { z } from 'zod';

import type { AppUser } from './app-user.model.js';
import type { AuthProvider } from './user.model.js';

/**
 * SRV-18: 앱 소셜 로그인 · 토큰 갱신 · 로그아웃의 요청/응답 모양
 */

const bodyError = { error: '요청 본문은 JSON 객체로 보내 주세요.' };

const providerSchema = z.enum(['google', 'kakao', 'apple'], {
  error: 'provider 는 google · kakao · apple 중 하나로 보내 주세요.',
});

/**
 * 앱이 소셜 SDK 에서 받은 토큰.
 * Google · Apple 은 ID 토큰, 카카오는 Access 토큰을 보내요.
 */
const providerTokenSchema = z
  .string({ error: 'token 은 문자열로 보내 주세요.' })
  .trim()
  .min(1, 'token 이 비어 있어요.')
  .max(4096, 'token 은 4096자까지 보낼 수 있어요.');

const platformSchema = z.enum(['ios', 'android', 'web'], {
  error: 'platform 은 ios · android · web 중 하나로 보내 주세요.',
});

/** POST /auth/social 본문 */
export const socialLoginBody = z.object(
  {
    provider: providerSchema,
    token: providerTokenSchema,
    // 로그인한 기기. refresh_tokens.platform 에 적어 두고, 토큰을 갱신해도 그대로 이어받아요.
    platform: platformSchema.optional(),
  },
  bodyError,
);

/** POST /auth/refresh · POST /auth/logout 본문 */
export const refreshTokenBody = z.object(
  {
    refreshToken: z
      .string({ error: 'refreshToken 은 문자열로 보내 주세요.' })
      .trim()
      .min(1, 'refreshToken 이 비어 있어요.')
      .max(512, 'refreshToken 은 512자까지 보낼 수 있어요.'),
  },
  bodyError,
);

/** Authorization 헤더에 쓰는 토큰 종류 (API 명세 tokenType) */
export const TOKEN_TYPE = 'Bearer';

/** 로그인 · 갱신 응답의 토큰 묶음 (API 명세 필드 이름 그대로) */
export interface IssuedTokens {
  /** Authorization: Bearer <accessToken> 으로 보내는 JWT */
  accessToken: string;
  /** accessToken 이 만료될 때까지 남은 초 (1800 = 30분) */
  accessTokenExpiresIn: number;
  /** /auth/refresh · /auth/logout 에 보내는 무작위 문자열 (서버에는 해시만 저장) */
  refreshToken: string;
  /** refreshToken 이 만료될 때까지 남은 초 (1209600 = 14일) */
  refreshTokenExpiresIn: number;
  /** 토큰 종류. 항상 "Bearer" */
  tokenType: typeof TOKEN_TYPE;
}

export type SocialLoginInput = z.infer<typeof socialLoginBody>;
export type RefreshTokenInput = z.infer<typeof refreshTokenBody>;

/** POST /auth/social 응답 — user 는 GET /users/me 와 같은 모양이에요. */
export type SocialLoginResult = IssuedTokens & {
  /** 이번 로그인으로 회원이 새로 만들어졌는지 */
  isNewUser: boolean;
  user: AppUser;
};

/** POST /auth/refresh 응답 */
export type RefreshResult = IssuedTokens;

/** 검증을 통과한 소셜 계정 정보 (provider 토큰을 확인한 결과) */
export interface SocialIdentity {
  provider: AuthProvider;
  /** provider 안에서 계정을 구분하는 값 (Google · Apple 은 sub, 카카오는 회원 번호) */
  subject: string;
  email: string | null;
  name: string | null;
  /** provider 가 이메일을 확인해 줬는지. 학교 명부 자동 연결은 확인된 이메일만 써요. */
  emailVerified: boolean;
  /** Google Workspace 계정이면 소속 도메인(예: sdh.hs.kr), 아니면 null */
  googleHostedDomain: string | null;
}
