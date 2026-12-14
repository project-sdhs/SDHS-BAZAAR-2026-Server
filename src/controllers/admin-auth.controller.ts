import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import {
  clearAdminSessionCookie,
  readAdminSessionCookie,
  setAdminSessionCookie,
  type AdminAuthLocals,
} from '../middlewares/admin-auth.js';
import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { AdminProfile, adminGoogleLoginBody } from '../models/admin-auth.model.js';
import * as adminAuthService from '../services/admin-auth.service.js';

/** `POST /admin/auth/google` 요청은 Origin 확인 · 본문 검증을 거쳐요. (아직 세션이 없어요) */
type AdminLoginLocals = ValidatedRequestLocals<{ body: typeof adminGoogleLoginBody }>;

/**
 * POST /admin/auth/google — Google 로그인 (200)
 *
 * 성공하면 세션 쿠키(sid)를 심고, 담당 범위 · CSRF 토큰을 돌려줘요.
 * 요청에 실려 온 이전 세션(같은 브라우저의 sid)은 폐기하고 **새 sid · CSRF 토큰**을 발급해요.
 * 계정이 없거나 사용 중지면 403 NOT_ADMIN, 토큰이 잘못됐으면 401 UNAUTHORIZED.
 */
export async function loginWithGoogle(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, AdminLoginLocals>,
  res: Response<AdminProfile, AdminLoginLocals>,
): Promise<void> {
  const { idToken } = res.locals.validated.body;

  const { profile, sessionId } = await adminAuthService.loginWithGoogle(
    idToken,
    readAdminSessionCookie(req),
  );
  setAdminSessionCookie(res, sessionId);

  res.status(200).json(profile);
}

/** POST /admin/auth/logout — 로그아웃 (204, 본문 없음) — 이 세션만 지우고 쿠키도 지워요. */
export async function logout(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, AdminAuthLocals>,
  res: Response<void, AdminAuthLocals>,
): Promise<void> {
  await adminAuthService.logout(res.locals.admin.sessionId);
  clearAdminSessionCookie(res);

  res.status(204).send();
}

/**
 * GET /admin/me — 로그인한 관리자 정보 (200)
 *
 * 새로고침한 백오피스 화면이 세션 · 담당 범위 · CSRF 토큰을 다시 받는 API 예요.
 */
export function getMe(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, AdminScopeLocals>,
  res: Response<AdminProfile, AdminScopeLocals>,
): void {
  const { account, session } = res.locals.admin;

  res
    .status(200)
    .json(adminAuthService.toAdminProfile(account, res.locals.adminScope, session.csrfToken));
}
