import { Router } from 'express';

import {
  createAdminAccount,
  deleteAdminAccount,
  listAdminAccounts,
  updateAdminAccount,
} from '../controllers/admin-account-admin.controller.js';
import { requireAdminSession } from '../middlewares/admin-auth.js';
import { loadAdminScope, requireAdminRole } from '../middlewares/admin-scope.js';
import { validateRequest } from '../middlewares/validate-request.js';
import {
  adminAdmintIdParams,
  createAdminAccountBody,
  updateAdminAccountBody,
} from '../models/admin-account-admin.model.js';

/**
 * SRV-43: 설정 — 관리자 계정 추가 · 수정 · 삭제
 *
 * API 문서 「설정」의 4개 API 그대로예요.
 * - GET    /admin/admins       : 계정 목록
 * - POST   /admin/admins       : 계정 추가
 * - PATCH  /admin/admins/{id}  : 계정 수정
 * - DELETE /admin/admins/{id}  : 계정 삭제
 *
 * 1. 백오피스 세션 — 없으면 401 UNAUTHORIZED (POST · PATCH · DELETE 는 Origin · CSRF 도 확인해요)
 * 2. 역할 — **관리자(admin)만** 통과, 선생님 · 반장은 403 NOT_ADMIN
 * 3. 본문 · 경로 검증 — 틀린 값은 400 VALIDATION_FAILED (fields)
 * 4. 마지막 관리자 보호 · 자기 계정 삭제 금지 — 409 CONFLICT
 */
export const adminAccountRouter = Router();

adminAccountRouter.use(requireAdminSession, loadAdminScope);

const adminOnly = requireAdminRole(['admin']);

adminAccountRouter.get('/admins', adminOnly, listAdminAccounts);

adminAccountRouter.post(
  '/admins',
  adminOnly,
  validateRequest({ body: createAdminAccountBody }),
  createAdminAccount,
);

adminAccountRouter.patch(
  '/admins/:id',
  adminOnly,
  validateRequest({ params: adminAdmintIdParams, body: updateAdminAccountBody }),
  updateAdminAccount,
);

adminAccountRouter.delete(
  '/admins/:id',
  adminOnly,
  validateRequest({ params: adminAdmintIdParams }),
  deleteAdminAccount,
);
