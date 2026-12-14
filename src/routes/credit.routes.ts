import { Router } from 'express';

import { getMyCredit, getTransactions } from '../controllers/credit.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { transactionsQuery } from '../models/credit.model.js';

/**
 * SRV-25: 크레딧 잔액 · 거래 내역
 *
 * 두 API 모두 앱 로그인(Access 토큰)과 앱 공개 상태가 필요해요.
 * - 토큰이 없거나 위조면 401 UNAUTHORIZED, 만료면 401 TOKEN_EXPIRED
 * - 앱이 아직 공개되지 않았으면 503 APP_NOT_OPEN
 */
export const creditRouter = Router();

creditRouter.get('/me/credit', requireAppAuth, requireAppOpen, getMyCredit);

// 쿼리(type · limit · cursor)가 틀리면 400 VALIDATION_FAILED (fields 에 칸별 이유)
creditRouter.get(
  '/transactions',
  requireAppAuth,
  requireAppOpen,
  validateRequest({ query: transactionsQuery }),
  getTransactions,
);
