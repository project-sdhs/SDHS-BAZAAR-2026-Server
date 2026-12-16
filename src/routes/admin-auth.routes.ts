import { Router } from 'express';

import { getMe, loginWithGoogle, logout } from '../controllers/admin-auth.controller.js';
import { requireAdminOrigin, requireAdminSession } from '../middlewares/admin-auth.js';
import { loadAdminScope } from '../middlewares/admin-scope.js';
import { rateLimitPolicies } from '../middlewares/rate-limit-policies.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { adminGoogleLoginBody } from '../models/admin-auth.model.js';

/**
 * SRV-33: 백오피스 인증
 *
 * API 문서 「백오피스 인증」의 상태 · 오류를 그대로 따르는 순서예요.
 *
 * 1. Origin 확인 — 로그인은 아직 세션이 없어서 Origin(없으면 Referer)이 ADMIN_WEB_ORIGINS 인지만 봐요. 아니면 403 FORBIDDEN
 * 2. 요청 횟수 제한 — IP 기준 로그인 정책(1분에 300번), 넘으면 429 RATE_LIMITED (Retry-After)
 * 3. 본문 검증 — idToken 이 비었거나 문자열이 아니면 400 VALIDATION_FAILED (fields.idToken)
 * 4. 토큰 확인 · 계정 확인 · 세션 만들기 — 서비스가 해요. (401 UNAUTHORIZED · 403 NOT_ADMIN)
 *    토큰의 audience 는 백오피스 웹 클라이언트 ID(GOOGLE_WEB_CLIENT_IDS)만 받고, 세션을 다시 만들면서
 *    요청 쿠키의 이전 sid 는 폐기해요.
 *
 * 로그아웃 · 내 정보는 세션 쿠키(sid)가 있어야 하고, 로그아웃(POST)은 CSRF 토큰까지 확인해요.
 */
export const adminAuthRouter = Router();

adminAuthRouter.post(
  '/admin/auth/google',
  requireAdminOrigin,
  rateLimitPolicies.login,
  validateRequest({ body: adminGoogleLoginBody }),
  loginWithGoogle,
);

adminAuthRouter.post('/admin/auth/logout', requireAdminSession, logout);

// 담당 범위(scope)는 요청마다 DB 에서 다시 계산해요. (SRV-09)
adminAuthRouter.get('/admin/me', requireAdminSession, loadAdminScope, getMe);
