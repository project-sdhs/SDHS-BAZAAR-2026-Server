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
import { latestSync, syncMembers } from '../services/member-sync.service.js';

/**
 * SRV-36: 회원 · 학교 명부 (백오피스)
 *
 * 네 API 모두 백오피스 세션(`sid` 쿠키)이 필요해요.
 * - 쿠키가 없거나 세션이 만료 · 막힌 계정이면 401 UNAUTHORIZED
 * - 반 목록(`GET /admin/classes`)은 관리자 · 선생님만 봐요. 반장은 403 NOT_ADMIN
 * - 회원 목록 · CSV · 일괄 확인은 반장도 **자기 반**에 한해 할 수 있어요.
 *   (담당 범위는 loadAdminScope 의 `AdminScope.classIds` 이고, 다른 반을 콕 집어 물으면 403 FORBIDDEN)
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
  requireAdminRole(['admin', 'teacher', 'class_leader']),
  validateRequest({ query: membersExportQuery }),
  exportMembers,
);

adminMemberRouter.get(
  '/admin/members',
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin', 'teacher', 'class_leader']),
  validateRequest({ query: membersQuery }),
  getMembers,
);

adminMemberRouter.post(
  '/admin/members/verify',
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin', 'teacher', 'class_leader']),
  validateRequest({ body: verifyMembersBody }),
  verifyMembers,
);

const syncGuard = [
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin', 'teacher']),
] as const;

adminMemberRouter.get('/admin/members/sync', ...syncGuard, async (_req, res) => {
  res.json({ lastRun: await latestSync() });
});

adminMemberRouter.post('/admin/members/sync', ...syncGuard, async (_req, res) => {
  res.json(await syncMembers(res.locals.admin.account));
});
