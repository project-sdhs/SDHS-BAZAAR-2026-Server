import { Router } from 'express';

import { createCharge, getCharge } from '../controllers/charge.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { idempotent } from '../middlewares/idempotency.js';
import { requireAppOpen, requireEventPeriod } from '../middlewares/operation-guard.js';
import { rateLimitPolicies } from '../middlewares/rate-limit-policies.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { chargeBody, chargeIdParams } from '../models/charge.model.js';

/**
 * SRV-26: 크레딧 충전 요청 · 상태 조회
 *
 * API 문서 「충전 요청」의 상태 · 오류를 그대로 따르는 순서예요.
 *
 * 1. 앱 토큰 인증 — 없거나 위조면 401 UNAUTHORIZED, 만료면 401 TOKEN_EXPIRED
 * 2. 앱 공개 확인 — 비공개면 503 APP_NOT_OPEN
 * 3. 본문 검증 — amount 가 정수가 아니면 400 VALIDATION_FAILED (fields.amount)
 * 4. 행사 종료 확인 — 종료 뒤에는 409 EVENT_ENDED
 * 5. 요청 횟수 제한 — 10분에 5번 넘으면 429 RATE_LIMITED (Retry-After)
 * 6. 중복 요청 막기 — 같은 Idempotency-Key 는 첫 응답 그대로, 처리 중이면 409 IDEMPOTENCY_IN_PROGRESS
 *
 * 금액 한도(최소 · 최대 · 보유 한도)와 처리 중인 요청 확인은 서비스가 해요.
 */
export const chargeRouter = Router();

chargeRouter.post(
  '/credits/charge',
  requireAppAuth,
  requireAppOpen,
  validateRequest({ body: chargeBody }),
  requireEventPeriod,
  rateLimitPolicies.charge,
  idempotent,
  createCharge,
);

chargeRouter.get(
  '/credits/charge/:id',
  requireAppAuth,
  requireAppOpen,
  validateRequest({ params: chargeIdParams }),
  getCharge,
);
