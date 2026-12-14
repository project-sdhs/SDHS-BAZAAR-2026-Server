import { Router } from 'express';

import {
  approveChargeReview,
  importBankDeposits,
  listChargeReviews,
  rejectChargeReview,
} from '../controllers/deposit-review.controller.js';
import { requireAdminSession } from '../middlewares/admin-auth.js';
import { loadAdminScope, requireAdminCapability } from '../middlewares/admin-scope.js';
import { CSV_MAX_BYTES, uploadSingleFile } from '../middlewares/upload-file.js';
import { validateRequest } from '../middlewares/validate-request.js';
import {
  approveChargeBody,
  chargeReviewParams,
  chargeReviewQuery,
  depositImportBody,
  rejectChargeBody,
} from '../models/deposit-review.model.js';

/** SRV-40: 은행 입금 CSV 가져오기 · 충전 요청 수동 확인 */
export const depositReviewRouter = Router();

depositReviewRouter.post(
  '/admin/deposits/import',
  requireAdminSession,
  loadAdminScope,
  requireAdminCapability('charges'),
  ...uploadSingleFile(CSV_MAX_BYTES),
  validateRequest({ body: depositImportBody }),
  importBankDeposits,
);

depositReviewRouter.get(
  '/admin/charges/review',
  requireAdminSession,
  loadAdminScope,
  requireAdminCapability('charges'),
  validateRequest({ query: chargeReviewQuery }),
  listChargeReviews,
);

depositReviewRouter.post(
  '/admin/charges/:id/approve',
  requireAdminSession,
  loadAdminScope,
  requireAdminCapability('charges'),
  validateRequest({ params: chargeReviewParams, body: approveChargeBody }),
  approveChargeReview,
);

depositReviewRouter.post(
  '/admin/charges/:id/reject',
  requireAdminSession,
  loadAdminScope,
  requireAdminCapability('charges'),
  validateRequest({ params: chargeReviewParams, body: rejectChargeBody }),
  rejectChargeReview,
);
