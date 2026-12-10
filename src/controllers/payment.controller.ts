import type { Request, Response } from 'express';
import type { ParsedQs } from 'qs';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import { IDEMPOTENCY_HEADER, requestHashOf } from '../middlewares/idempotency.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type {
  createPaymentBody,
  PaymentDetail,
  paymentIdParams,
  PaymentReceipt,
  QrPayInfo,
  qrPayParams,
  qrPayQuery,
} from '../models/payment.model.js';
import * as paymentService from '../services/payment.service.js';
import { BadRequestError } from '../utils/http-error.js';

/**
 * SRV-28: QR 결제 컨트롤러
 *
 * GET /pay/qr/{code}  — QR 로 결제 화면 정보
 * POST /payments      — 결제
 * GET /payments/{id}  — 결제 상세
 */

type QrPayLocals = AppAuthLocals &
  ValidatedRequestLocals<{ params: typeof qrPayParams; query: typeof qrPayQuery }>;

type CreatePaymentLocals = AppAuthLocals &
  ValidatedRequestLocals<{ body: typeof createPaymentBody }>;

type PaymentDetailLocals = AppAuthLocals &
  ValidatedRequestLocals<{ params: typeof paymentIdParams }>;

/** GET /pay/qr/{code}?src= — 200 이면 주문을 받는 중이에요. */
export async function getQrPayInfo(
  _req: Request<{ code: string }, unknown, unknown, ParsedQs, QrPayLocals>,
  res: Response<QrPayInfo, QrPayLocals>,
): Promise<void> {
  const { params, query } = res.locals.validated;

  res.json(
    await paymentService.getQrPayInfo(
      params.code,
      query.src ?? 'print',
      res.locals.auth.user.creditBalance,
    ),
  );
}

/** POST /payments — 결제 (커밋이 끝난 뒤 200) */
export async function createPayment(
  req: Request<Record<string, string>, unknown, unknown, ParsedQs, CreatePaymentLocals>,
  res: Response<PaymentReceipt, CreatePaymentLocals>,
): Promise<void> {
  const header = req.get(IDEMPOTENCY_HEADER);

  if (header === undefined) {
    // middleware(idempotent)가 먼저 막지만, 컨트롤러만 따로 쓰는 경우에도 같은 400 을 돌려줘요.
    throw new BadRequestError({
      fields: { [IDEMPOTENCY_HEADER]: '요청마다 새로 만든 UUID v4 가 필요해요.' },
    });
  }

  res.status(200).json(
    await paymentService.createPayment({
      userId: res.locals.auth.userId,
      buyerName: res.locals.auth.user.name ?? '',
      idempotencyKey: header.toLowerCase(),
      requestHash: requestHashOf(req.method, req.originalUrl, req.body),
      body: res.locals.validated.body,
    }),
  );
}

/** GET /payments/{id} — 내 결제 상세 */
export async function getPayment(
  _req: Request<{ id: string }, unknown, unknown, ParsedQs, PaymentDetailLocals>,
  res: Response<PaymentDetail, PaymentDetailLocals>,
): Promise<void> {
  res.json(await paymentService.getPayment(res.locals.auth.userId, res.locals.validated.params.id));
}
