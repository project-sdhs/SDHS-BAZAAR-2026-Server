import type { Request, Response } from 'express';

import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import type {
  AdminPaymentPage,
  AdminPaymentRanking,
  AdminPaymentRefundInput,
  AdminPaymentRefundResult,
  AdminPaymentsExportQuery,
  AdminPaymentsQuery,
  AdminPaymentsRankingQuery,
} from '../models/admin-payment.model.js';
import * as adminPaymentService from '../services/admin-payment.service.js';

/**
 * SRV-41: 결제 내역 · 집계 (백오피스)
 *
 * 세션 · CSRF 확인은 `requireAdminSession`(SRV-06)이, 담당 범위는 `loadAdminScope`(SRV-09)가 해요.
 * 컨트롤러는 검증된 쿼리 · 본문(`res.locals.validated`)과 범위(`res.locals.adminScope`)만 써요.
 */

/** 검증을 통과한 요청의 res.locals (validateRequest 가 채워요) */
interface ValidatedLocals<T> {
  validated: T;
}

/** GET /admin/payments — 결제 내역 한 페이지 + 통계 (200) */
export async function getPayments(
  _req: Request,
  res: Response<
    AdminPaymentPage,
    AdminScopeLocals & ValidatedLocals<{ query: AdminPaymentsQuery }>
  >,
): Promise<void> {
  const { query } = res.locals.validated;

  res.status(200).json(await adminPaymentService.listPayments(res.locals.adminScope, query));
}

/** GET /admin/payments/ranking — 그날 부스별 순위 (200) */
export async function getPaymentRanking(
  _req: Request,
  res: Response<
    AdminPaymentRanking,
    AdminScopeLocals & ValidatedLocals<{ query: AdminPaymentsRankingQuery }>
  >,
): Promise<void> {
  const { query } = res.locals.validated;

  res.status(200).json(await adminPaymentService.getPaymentRanking(res.locals.adminScope, query));
}

/** POST /admin/payments/{id}/refund — 환불 (200) */
export async function refundPayment(
  req: Request,
  res: Response<
    AdminPaymentRefundResult,
    AdminScopeLocals & ValidatedLocals<{ params: { id: string }; body: AdminPaymentRefundInput }>
  >,
): Promise<void> {
  const { params, body } = res.locals.validated;

  res.status(200).json(
    await adminPaymentService.refundPayment({
      admin: res.locals.admin.account,
      scope: res.locals.adminScope,
      paymentId: Number(params.id),
      reason: body.reason,
      requestId: typeof req.id === 'string' ? req.id : undefined,
    }),
  );
}

/**
 * GET /admin/payments/export — 결제 내역 CSV (200 `text/csv`)
 *
 * 파일 이름에 오늘(한국 날짜)을 넣어요. 브라우저가 바로 내려받아요.
 */
export async function exportPayments(
  _req: Request,
  res: Response<string, AdminScopeLocals & ValidatedLocals<{ query: AdminPaymentsExportQuery }>>,
): Promise<void> {
  const { query } = res.locals.validated;
  const csv = await adminPaymentService.exportPaymentsCsv(res.locals.adminScope, query);

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${paymentsCsvFileName()}"`);
  res.status(200).send(csv);
}

/** 오늘(Asia/Seoul) 날짜의 CSV 파일 이름 — payments-2026-10-23.csv */
export function paymentsCsvFileName(now: Date = new Date()): string {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  return `payments-${date}.csv`;
}
