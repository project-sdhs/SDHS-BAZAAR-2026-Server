import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type {
  CreditAdjustment,
  creditAdjustmentBody,
  creditAdjustmentParams,
} from '../models/credit-adjustment.model.js';
import * as creditAdjustmentService from '../services/credit-adjustment.service.js';

/** `/admin/users/{userId}/credit-adjustments` 는 관리자 세션 · 범위 · 본문/경로 검증을 모두 거쳐요. */
type CreditAdjustmentLocals = AdminScopeLocals &
  ValidatedRequestLocals<{
    params: typeof creditAdjustmentParams;
    body: typeof creditAdjustmentBody;
  }>;

/** POST /admin/users/{userId}/credit-adjustments — 관리자가 회원 크레딧을 지급 · 차감해요 (201) */
export async function createCreditAdjustment(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, CreditAdjustmentLocals>,
  res: Response<CreditAdjustment, CreditAdjustmentLocals>,
): Promise<void> {
  // requireAdminSession 이 Redis 세션과 관리자 계정을 확인해 두었어요.
  const { account } = res.locals.admin;
  const { userId } = res.locals.validated.params;
  const { amount, reason } = res.locals.validated.body;

  res.status(201).json(
    await creditAdjustmentService.adjustUserCredit({
      // 세션으로 확인한 관리자 (이름이 NULL 이면 응답은 이메일로 채워요 — 서비스가 처리)
      admin: { id: account.id, email: account.email, name: account.name, role: account.role },
      userId: Number(userId),
      amount,
      reason,
      requestId: typeof req.id === 'string' ? req.id : undefined,
    }),
  );
}
