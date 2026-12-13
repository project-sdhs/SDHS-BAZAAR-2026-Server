import type { Request, Response } from 'express';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type {
  CreditSummary,
  CreditTransactionPage,
  transactionsQuery,
} from '../models/credit.model.js';
import * as creditHistoryService from '../services/credit-history.service.js';

/** GET /me/credit — 지금 잔액 · 사용액 · 충전 대기 금액 (200) */
export async function getMyCredit(
  _req: Request,
  res: Response<CreditSummary, AppAuthLocals>,
): Promise<void> {
  res.status(200).json(await creditHistoryService.getCreditSummary(res.locals.auth.userId));
}

/** GET /transactions — 거래 내역 (200: items · nextCursor) */
export async function getTransactions(
  _req: Request,
  res: Response<
    CreditTransactionPage,
    AppAuthLocals & ValidatedRequestLocals<{ query: typeof transactionsQuery }>
  >,
): Promise<void> {
  const { type, limit, cursor } = res.locals.validated.query;

  res.status(200).json(
    await creditHistoryService.getTransactions({
      userId: res.locals.auth.userId,
      type,
      limit,
      cursor,
    }),
  );
}
