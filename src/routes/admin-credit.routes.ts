import { Router } from 'express';

import { createCreditAdjustment } from '../controllers/credit-adjustment.controller.js';
import { requireAdminSession } from '../middlewares/admin-auth.js';
import { loadAdminScope, requireAdminRole } from '../middlewares/admin-scope.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { creditAdjustmentBody, creditAdjustmentParams } from '../models/credit-adjustment.model.js';

/**
 * SRV-39: 크레딧 조정 (백오피스 · 관리자만)
 *
 * API 문서 「회원 · 학교 명부」의 `POST /admin/users/{userId}/credit-adjustments` 를 따르는 순서예요.
 *
 * 1. 관리자 세션 — 쿠키 `sid` 가 없거나 만료면 401 UNAUTHORIZED, 바꾸는 요청이라 Origin · CSRF 토큰도 확인해요
 * 2. 담당 범위 계산 — 요청마다 역할을 다시 계산해요 (SRV-09)
 * 3. 관리자 역할 — 선생님 · 반장은 403 NOT_ADMIN (지급 · 차감은 관리자만)
 * 4. 경로 · 본문 검증 — userId 가 1 이상의 정수가 아니거나 amount 가 0 · 정수가 아니고
 *    reason 이 1~200자가 아니면 400 VALIDATION_FAILED (fields 에 필드별 이유)
 * 5. 서비스 — 잔액 부족은 409 INSUFFICIENT_CREDIT, 없는 회원은 404 NOT_FOUND
 */
export const adminCreditRouter = Router();

adminCreditRouter.post(
  '/admin/users/:userId/credit-adjustments',
  requireAdminSession,
  loadAdminScope,
  requireAdminRole(['admin']),
  validateRequest({ params: creditAdjustmentParams, body: creditAdjustmentBody }),
  createCreditAdjustment,
);
