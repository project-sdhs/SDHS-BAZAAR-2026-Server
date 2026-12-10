import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import { IDEMPOTENCY_HEADER } from '../middlewares/idempotency.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { ChargeRequest, chargeBody, chargeIdParams } from '../models/charge.model.js';
import * as chargeService from '../services/charge.service.js';

/** `/credits/charge` 요청은 앱 토큰 인증 · 본문 검증 · 중복 요청 막기를 모두 거쳐요. */
type ChargeBodyLocals = AppAuthLocals & ValidatedRequestLocals<{ body: typeof chargeBody }>;

/** `/credits/charge/:id` 요청은 앱 토큰 인증 · 경로 검증을 거쳐요. */
type ChargeIdLocals = AppAuthLocals & ValidatedRequestLocals<{ params: typeof chargeIdParams }>;

/** POST /credits/charge — 충전 요청 (201 새로 만듦 · 200 이미 대기 중인 요청) */
export async function createCharge(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, ChargeBodyLocals>,
  res: Response<ChargeRequest, ChargeBodyLocals>,
): Promise<void> {
  const { userId } = res.locals.auth;
  const { amount } = res.locals.validated.body;

  // 중복 요청 막기 미들웨어가 확인한 키를 요청 행에 남겨요. (같은 요청인지 나중에 볼 수 있게)
  const idempotencyKey = (req.get(IDEMPOTENCY_HEADER) ?? '').toLowerCase();

  const { created, request } = await chargeService.createCharge({
    userId,
    amount,
    idempotencyKey,
  });

  res.status(created ? 201 : 200).json(request);
}

/** GET /credits/charge/{id} — 충전 요청 상태 (없거나 내 요청이 아니면 404) */
export async function getCharge(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, ChargeIdLocals>,
  res: Response<ChargeRequest, ChargeIdLocals>,
): Promise<void> {
  const { userId } = res.locals.auth;
  const { id } = res.locals.validated.params;

  res.status(200).json(await chargeService.getCharge(userId, Number(id)));
}
