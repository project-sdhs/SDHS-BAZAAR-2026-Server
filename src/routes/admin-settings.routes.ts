import { Router } from 'express';

import {
  getAdminSettings,
  getGroupMapping,
  replaceGroupMapping,
  updateAdminSettings,
} from '../controllers/admin-settings.controller.js';
import { requireAdminSession } from '../middlewares/admin-auth.js';
import { loadAdminScope, requireAdminRole } from '../middlewares/admin-scope.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { groupMappingBody, updateSettingsBody } from '../models/admin-settings.model.js';

/**
 * SRV-42: 설정 — 바자회 설정 · Google 그룹 연결
 *
 * API 문서 「설정」의 4개 API 를 그대로 따라요.
 * - GET   /admin/settings       : 지금 설정 (기간 · 앱 공개 · 입금 계좌 · 입금자명 규칙 · 한도 · QR 정책)
 * - PATCH /admin/settings       : 바꿀 값만 저장
 * - GET   /admin/group-mapping  : 반 · 선생님 그룹 연결
 * - PUT   /admin/group-mapping  : 그룹 연결을 통째로 교체
 *
 * 1. 백오피스 세션 — 없으면 401 UNAUTHORIZED (POST · PUT · PATCH 는 Origin · CSRF 도 확인해요)
 * 2. 역할 · 담당 범위 — 관리자 · 선생님만 통과, 반장은 403 NOT_ADMIN
 * 3. 본문 검증 — 틀린 값은 400 VALIDATION_FAILED (fields)
 *
 * 설정은 바자회 전체에 걸리는 값이라 담당 부스 · 반으로 나누지 않아요.
 */
export const adminSettingsRouter = Router();

adminSettingsRouter.use(requireAdminSession, loadAdminScope);

const adminOnly = requireAdminRole(['admin', 'teacher']);

adminSettingsRouter.get('/settings', adminOnly, getAdminSettings);

adminSettingsRouter.patch(
  '/settings',
  adminOnly,
  validateRequest({ body: updateSettingsBody }),
  updateAdminSettings,
);

adminSettingsRouter.get('/group-mapping', adminOnly, getGroupMapping);

adminSettingsRouter.put(
  '/group-mapping',
  adminOnly,
  validateRequest({ body: groupMappingBody }),
  replaceGroupMapping,
);
