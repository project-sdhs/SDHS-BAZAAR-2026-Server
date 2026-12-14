import { Router } from 'express';

import {
  exportMembers,
  getClasses,
  getMembers,
  verifyMembers,
} from '../controllers/admin-member.controller.js';
import { requireAdminSession } from '../middlewares/admin-auth.js';
import { loadAdminScope, requireAdminRole } from '../middlewares/admin-scope.js';
import { validateRequest } from '../middlewares/validate-request.js';
import {
  classesQuery,
  membersExportQuery,
  membersQuery,
  verifyMembersBody,
} from '../models/admin-member.model.js';

/**
 * SRV-36: 회원 · 학교 명부 (백오피스)
 *
 * 네 API 모두 백오피스 세션(`sid` 쿠키)이 필요하고 **관리자 · 선생님만** 볼 수 있어요.
 * - 쿠키가 없거나 세션이 만료 · 막힌 계정이면 401 UNAUTHORIZED
 * - 반장은 403 NOT_ADMIN (회원 · 통계 · 내보내기는 관리자 화면이에요)
 * - POST 는 Origin · X-CSRF-Token 까지 확인해요. (SRV-06)
 *
 * 경로가 `/` 로 시작해요. (`/admin/classes` · `/admin/members`) 그래서 `index.ts` 에서 루트에 붙여요.
 */
export const adminMemberRouter = Router();

adminMemberRouter.get(
  '/admin/classes',
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin', 'teacher']),
  validateRequest({ query: classesQuery }),
  getClasses,
);

// `/members/export` 는 고정 경로라 `/members` 보다 먼저 붙여요.
adminMemberRouter.get(
  '/admin/members/export',
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin', 'teacher']),
  validateRequest({ query: membersExportQuery }),
  exportMembers,
);

adminMemberRouter.get(
  '/admin/members',
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin', 'teacher']),
  validateRequest({ query: membersQuery }),
  getMembers,
);

adminMemberRouter.post(
  '/admin/members/verify',
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin', 'teacher']),
  validateRequest({ body: verifyMembersBody }),
  verifyMembers,
);
