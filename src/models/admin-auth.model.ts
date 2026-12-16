import { z } from 'zod';

import type { AdminRole } from './admin-account.model.js';
import type { AdminScopePayload } from './admin-scope.model.js';

/**
 * SRV-33: 백오피스 Google 로그인 · 로그아웃 · 내 정보의 요청/응답 모양
 *
 * API 문서 「백오피스 인증」의 응답 필드 이름을 그대로 써요.
 */

const bodyError = { error: '요청 본문은 JSON 객체로 보내 주세요.' };

/**
 * POST /admin/auth/google 본문.
 *
 * 백오피스 화면이 Google 로그인 SDK 에서 받은 ID 토큰(JWT)을 보내요.
 * 앱 로그인(POST /auth/social)이 `token` 에 ID 토큰을 담는 것과 같은 값을, 백오피스는
 * provider 가 Google 하나뿐이라 `idToken` 이라는 이름으로 받아요.
 */
export const adminGoogleLoginBody = z.object(
  {
    idToken: z
      .string({ error: 'idToken 은 문자열로 보내 주세요.' })
      .trim()
      .min(1, 'idToken 이 비어 있어요.')
      .max(4096, 'idToken 은 4096자까지 보낼 수 있어요.'),
  },
  bodyError,
);

export type AdminGoogleLoginInput = z.infer<typeof adminGoogleLoginBody>;

/**
 * POST /admin/auth/google · GET /admin/me 응답 (API 문서 「백오피스 인증」)
 *
 * 담당 범위(scope)는 요청마다 DB 에서 다시 계산해요. (SRV-09 · admin-scope.service)
 */
export interface AdminProfile {
  /** 관리자 계정 id (admin_accounts.id) — 앱 회원 id 와 달라요. */
  id: number;
  /**
   * 계정 이름. 응답에서는 **항상 문자열**이에요. (API 문서 AdminMe.name)
   * DB-07 의 이름은 비어 있을 수 있어서, 계정에 이름이 없으면 이메일을 넣어요. (adminNameOf)
   */
  name: string;
  /** Google 계정 이메일 (소문자) */
  email: string;
  /** 관리자 · 선생님 · 반장 */
  role: AdminRole;
  /** 담당 부스 · 반과 결제 · 입금 검토 권한 */
  scope: AdminScopePayload;
  /** 백오피스가 바꾸는 요청에 X-CSRF-Token 헤더로 보내는 값 (세션마다 달라요) */
  csrfToken: string;
}
