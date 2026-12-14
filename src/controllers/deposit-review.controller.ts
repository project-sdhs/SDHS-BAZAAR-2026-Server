import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import { uploadedFile } from '../middlewares/upload-file.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type {
  approveChargeBody,
  chargeReviewParams,
  chargeReviewQuery,
  depositImportBody,
  rejectChargeBody,
} from '../models/deposit-review.model.js';
import * as depositReviewService from '../services/deposit-review.service.js';

type ImportLocals = AdminScopeLocals & ValidatedRequestLocals<{ body: typeof depositImportBody }>;
type ReviewQueryLocals = AdminScopeLocals &
  ValidatedRequestLocals<{ query: typeof chargeReviewQuery }>;
type ApproveLocals = AdminScopeLocals &
  ValidatedRequestLocals<{
    params: typeof chargeReviewParams;
    body: typeof approveChargeBody;
  }>;
type RejectLocals = AdminScopeLocals &
  ValidatedRequestLocals<{
    params: typeof chargeReviewParams;
    body: typeof rejectChargeBody;
  }>;

export async function importBankDeposits(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, ImportLocals>,
  res: Response<unknown, ImportLocals>,
): Promise<void> {
  const { account } = res.locals.admin;
  const { depositAccountId } = res.locals.validated.body;
  const file = uploadedFile(req);

  const result = await depositReviewService.importDeposits({
    depositAccountId,
    adminId: account.id,
    adminRole: account.role,
    filename: file.originalname,
    buffer: file.buffer,
    requestId: typeof req.id === 'string' ? req.id : undefined,
  });

  res.status(201).json(result);
}

export async function listChargeReviews(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, ReviewQueryLocals>,
  res: Response<unknown, ReviewQueryLocals>,
): Promise<void> {
  const { status, limit } = res.locals.validated.query;
  res.status(200).json({ items: await depositReviewService.listChargeReviews(status, limit) });
}

export async function approveChargeReview(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, ApproveLocals>,
  res: Response<unknown, ApproveLocals>,
): Promise<void> {
  const { account } = res.locals.admin;
  const { id } = res.locals.validated.params;
  const { bankDepositId } = res.locals.validated.body;

  await depositReviewService.approveCharge({
    chargeRequestId: Number(id),
    bankDepositId,
    adminId: account.id,
    adminRole: account.role,
    requestId: typeof req.id === 'string' ? req.id : undefined,
  });

  res.status(200).json({ id: Number(id), status: 'approved' });
}

export async function rejectChargeReview(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, RejectLocals>,
  res: Response<unknown, RejectLocals>,
): Promise<void> {
  const { account } = res.locals.admin;
  const { id } = res.locals.validated.params;
  const { reason } = res.locals.validated.body;

  await depositReviewService.rejectCharge({
    chargeRequestId: Number(id),
    reason,
    adminId: account.id,
    adminRole: account.role,
    requestId: typeof req.id === 'string' ? req.id : undefined,
  });

  res.status(200).json({ id: Number(id), status: 'rejected' });
}
