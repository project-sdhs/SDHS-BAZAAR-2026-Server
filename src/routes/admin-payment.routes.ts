import { Router } from 'express';

import {
  exportPayments,
  getPaymentRanking,
  getPayments,
  refundPayment,
} from '../controllers/admin-payment.controller.js';
import { requireAdminSession } from '../middlewares/admin-auth.js';
import {
  loadAdminScope,
  requireAdminRefundPermission,
  requireAdminRole,
} from '../middlewares/admin-scope.js';
import { validateRequest } from '../middlewares/validate-request.js';
import {
  adminPaymentIdParams,
  adminPaymentRefundBody,
  adminPaymentsExportQuery,
  adminPaymentsQuery,
  adminPaymentsRankingQuery,
} from '../models/admin-payment.model.js';

/**
 * SRV-41: 결제 내역 · 집계 (백오피스)
 *
 * API 문서 「결제 내역 · 집계」의 네 API 그대로예요.
 * - GET  /admin/payments             : 결제 내역 목록 · 통계
 * - GET  /admin/payments/ranking     : 부스별 순위
 * - POST /admin/payments/{id}/refund : 환불 (크레딧으로 되돌림)
 * - GET  /admin/payments/export      : 목록과 같은 조건의 CSV
 *
 * 1. 백오피스 세션 — 없거나 만료면 401 UNAUTHORIZED (환불은 Origin · X-CSRF-Token 도 확인해요)
 * 2. 담당 범위 — 관리자 · 선생님은 전체, 반장은 자기 반 부스만 (SRV-09)
 * 3. 역할 · 권한
 *    - 목록 · CSV: 관리자 · 선생님 · 반장 (반장은 자기 부스만, 다른 부스를 콕 집으면 403 FORBIDDEN)
 *    - 순위: 관리자 · 선생님 (반장은 403 NOT_ADMIN)
 *    - 환불: 관리자 · 결제 검토 권한자(`canReviewPayments`)는 모든 부스, 담당 선생님 · 반장은
 *      자기 부스 결제만이에요. 다른 부스는 403 FORBIDDEN (ERD `payment_refunds` 처리자)
 * 4. 경로 · 쿼리 · 본문 검증 — 틀린 값은 400 VALIDATION_FAILED (fields)
 * 5. 서비스 — 없는 결제 404 NOT_FOUND, 이미 환불 · 환불 기간 지남 409 CONFLICT
 *
 * 경로가 `/admin/payments` 로 시작해요. 그래서 `index.ts` 에서 루트에 붙여요.
 */
export const adminPaymentRouter = Router();

/** 세션 · 범위 확인은 네 API 가 모두 먼저 해요. (라우터 전체에 붙이면 없는 경로까지 가로채서 한 줄씩 붙여요) */
const guard = [requireAdminSession, loadAdminScope] as const;

/** 고정 경로(`/export` · `/ranking`)를 먼저 붙여요. (`/:id` 를 쓰는 라우터보다 앞) */
adminPaymentRouter.get(
  '/admin/payments/export',
  ...guard,
  requireAdminRole(['admin', 'teacher', 'class_leader']),
  validateRequest({ query: adminPaymentsExportQuery }),
  exportPayments,
);

adminPaymentRouter.get(
  '/admin/payments/ranking',
  ...guard,
  requireAdminRole(['admin', 'teacher']),
  validateRequest({ query: adminPaymentsRankingQuery }),
  getPaymentRanking,
);

adminPaymentRouter.get(
  '/admin/payments',
  ...guard,
  requireAdminRole(['admin', 'teacher', 'class_leader']),
  validateRequest({ query: adminPaymentsQuery }),
  getPayments,
);

adminPaymentRouter.post(
  '/admin/payments/:id/refund',
  ...guard,
  requireAdminRefundPermission(),
  validateRequest({ params: adminPaymentIdParams, body: adminPaymentRefundBody }),
  refundPayment,
);
