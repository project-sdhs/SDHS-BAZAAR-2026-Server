import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import {
  adminAdmintIdParams,
  createAdminAccountBody,
  updateAdminAccountBody,
  type AdminAccountList,
  type AdminAccountSummary,
} from '../models/admin-account-admin.model.js';
import * as adminAccountService from '../services/admin-account-admin.service.js';

/**
 * SRV-43: 관리자 계정 컨트롤러
 *
 * GET    /admin/admins       — 계정 목록
 * POST   /admin/admins       — 계정 추가 (201)
 * PATCH  /admin/admins/{id}  — 계정 수정 (200)
 * DELETE /admin/admins/{id}  — 계정 삭제 (204, 본문 없음)
 */

type AdminLocals = AdminScopeLocals & { adminScope: AdminScopeLocals['adminScope'] };
type ListLocals = AdminLocals;
type CreateLocals = AdminLocals & ValidatedRequestLocals<{ body: typeof createAdminAccountBody }>;
type UpdateLocals = AdminLocals &
  ValidatedRequestLocals<{
    params: typeof adminAdmintIdParams;
    body: typeof updateAdminAccountBody;
  }>;
type DeleteLocals = AdminLocals & ValidatedRequestLocals<{ params: typeof adminAdmintIdParams }>;

/** 요청 ID (req.id) — 관리 기록과 서버 로그를 연결해요. */
function requestIdOf(req: Request): string | undefined {
  return typeof req.id === 'string' ? req.id : undefined;
}

/** GET /admin/admins — 살아 있는 관리자 계정 전체 */
export async function listAdminAccounts(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, ListLocals>,
  res: Response<AdminAccountList, ListLocals>,
): Promise<void> {
  res.json(await adminAccountService.listAdminAccounts());
}

/** POST /admin/admins — 계정 추가 */
export async function createAdminAccount(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, CreateLocals>,
  res: Response<AdminAccountSummary, CreateLocals>,
): Promise<void> {
  res.status(201).json(
    await adminAccountService.createAdminAccount(res.locals.validated.body, {
      operator: res.locals.admin.account,
      requestId: requestIdOf(req),
    }),
  );
}

/** PATCH /admin/admins/{id} — 계정 수정 */
export async function updateAdminAccount(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, UpdateLocals>,
  res: Response<AdminAccountSummary, UpdateLocals>,
): Promise<void> {
  const { params, body } = res.locals.validated;

  res.json(
    await adminAccountService.updateAdminAccount(params.id, body, {
      operator: res.locals.admin.account,
      requestId: requestIdOf(req),
    }),
  );
}

/** DELETE /admin/admins/{id} — 계정 삭제 (204) */
export async function deleteAdminAccount(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, DeleteLocals>,
  res: Response<void, DeleteLocals>,
): Promise<void> {
  await adminAccountService.deleteAdminAccount(res.locals.validated.params.id, {
    operator: res.locals.admin.account,
    requestId: requestIdOf(req),
  });

  res.status(204).end();
}
