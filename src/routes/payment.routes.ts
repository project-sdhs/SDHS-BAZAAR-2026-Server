import { Router } from 'express';

import { createPayment, getPayment, getQrPayInfo } from '../controllers/payment.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { idempotent } from '../middlewares/idempotency.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { rateLimitPolicies } from '../middlewares/rate-limit-policies.js';
import { validateRequest } from '../middlewares/validate-request.js';
import {
  createPaymentBody,
  paymentIdParams,
  qrPayParams,
  qrPayQuery,
} from '../models/payment.model.js';

/**
 * SRV-28: QR 결제.
 *
 * API 문서의 상태 표 순서를 따라요.
 * - 인증(401) → 입력 검증(400) → 앱 공개(503) → 횟수 제한(429) 순서로 확인해요.
 * - 결제는 여기에 `Idempotency-Key` 확인(400 · 409 `IDEMPOTENCY_IN_PROGRESS` · 422)이 더 붙어요.
 *
 * `POST /payments` 는 커밋이 끝난 뒤에 200 을 보내요. (청크 없이 한 번에)
 */
export const qrPayRouter = Router();

qrPayRouter.get(
  '/qr/:code',
  requireAppAuth,
  validateRequest({ params: qrPayParams, query: qrPayQuery }),
  requireAppOpen,
  rateLimitPolicies.qr,
  getQrPayInfo,
);

export const paymentRouter = Router();

paymentRouter.post(
  '/',
  requireAppAuth,
  validateRequest({ body: createPaymentBody }),
  requireAppOpen,
  rateLimitPolicies.payment,
  idempotent,
  createPayment,
);

paymentRouter.get(
  '/:id',
  requireAppAuth,
  validateRequest({ params: paymentIdParams }),
  requireAppOpen,
  getPayment,
);
