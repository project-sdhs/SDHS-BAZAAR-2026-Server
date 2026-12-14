import { createAdminSession, deleteAdminSession } from '../db/admin-session.js';
import type { AdminAccount } from '../models/admin-account.model.js';
import type { AdminProfile } from '../models/admin-auth.model.js';
import type { AdminScope } from '../models/admin-scope.model.js';
import { toAdminScopePayload } from '../models/admin-scope.model.js';
import * as adminAccountRepository from '../repositories/admin-account.repository.js';
import { ForbiddenError, UnauthorizedError } from '../utils/http-error.js';
import { computeAdminScope } from './admin-scope.service.js';
import { verifySocialToken } from './social-token.service.js';

/**
 * SRV-33: 백오피스 인증
 *
 * - 로그인은 Google ID 토큰 하나로 해요. 앱 로그인(SRV-18)과 같은 검증기(social-token.service)를
 *   그대로 써서 서명 · 만료 · audience(GOOGLE_CLIENT_IDS)를 확인해요.
 * - 확인한 이메일이 **이미 만들어 둔 관리자 계정**(admin_accounts)과 같아야 로그인돼요.
 *   명부(school_members)에 있기만 한 학생 · 선생님은 백오피스 계정이 없으면 403 NOT_ADMIN 이에요. (DB-07 · SRV-09)
 * - 세션은 Redis 에 두고(sid 쿠키, 12시간), 응답에 csrfToken 을 담아 보내요. (SRV-06)
 */

/** 백오피스 계정이 아니거나 쓸 수 없을 때 (API 문서 403 NOT_ADMIN) */
const NOT_ADMIN_MESSAGE = '이 계정으로는 백오피스에 로그인할 수 없어요. 관리자에게 문의해 주세요.';

/** 구글 계정의 이메일을 확인하지 못했을 때 (401 UNAUTHORIZED — 토큰이 우리 용도로는 부족해요) */
const NO_EMAIL_MESSAGE = '구글 계정의 이메일을 확인하지 못했어요. 다시 로그인해 주세요.';

/** 관리자 계정 · 담당 범위 · 세션의 CSRF 토큰을 API 응답 모양으로 바꿔요. */
export function toAdminProfile(
  account: AdminAccount,
  scope: AdminScope,
  csrfToken: string,
): AdminProfile {
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    role: scope.role,
    scope: toAdminScopePayload(scope),
    csrfToken,
  };
}

export interface AdminLoginResult {
  /** 응답 본문 (API 문서 「백오피스 인증」) */
  profile: AdminProfile;
  /** sid 쿠키에 담을 세션 id. 컨트롤러가 쿠키를 심어요. */
  sessionId: string;
}

/**
 * POST /admin/auth/google — Google ID 토큰으로 백오피스에 로그인해요.
 *
 * 1. 토큰을 확인해 이메일을 꺼내요. 이메일이 없거나 확인되지 않았으면 401 UNAUTHORIZED
 * 2. 그 이메일의 관리자 계정을 찾아요. 없거나 삭제 · 사용 중지면 403 NOT_ADMIN
 * 3. 마지막 로그인 시각을 남기고(Redis 세션과 별개) 세션을 만들어요.
 */
export async function loginWithGoogle(idToken: string): Promise<AdminLoginResult> {
  const identity = await verifySocialToken('google', idToken);
  const email = identity.email;

  if (email === null || !identity.emailVerified) {
    throw new UnauthorizedError({ message: NO_EMAIL_MESSAGE });
  }

  // findByEmail 은 대소문자를 맞춰 비교하고, 삭제된(deleted_at) 계정은 돌려주지 않아요.
  const account = await adminAccountRepository.findByEmail(email);
  if (account === null || account.disabledAt !== null) {
    throw new ForbiddenError({ code: 'NOT_ADMIN', message: NOT_ADMIN_MESSAGE });
  }

  // 로그인 기록은 세션과 따로 남겨요. (누가 언제 들어왔는지 DB 에서 볼 수 있게)
  await adminAccountRepository.updateLastLogin(account.id);

  const { sessionId, session } = await createAdminSession(account.id);
  const scope = await computeAdminScope(account);

  return { profile: toAdminProfile(account, scope, session.csrfToken), sessionId };
}

/**
 * POST /admin/auth/logout — 지금 세션 하나를 지워요.
 * 미들웨어(requireAdminSession)가 세션을 확인한 뒤라서 없을 일이 거의 없어요.
 */
export async function logout(sessionId: string): Promise<void> {
  await deleteAdminSession(sessionId);
}
