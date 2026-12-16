import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type {
  AdminSettings,
  GroupMapping,
  groupMappingBody,
  updateSettingsBody,
} from '../models/admin-settings.model.js';
import * as adminSettingsService from '../services/admin-settings.service.js';

/** 설정을 바꾸는 요청은 백오피스 세션 · 담당 범위 · 본문 검증을 모두 거쳐요. */
type SettingsBodyLocals = AdminScopeLocals &
  ValidatedRequestLocals<{ body: typeof updateSettingsBody }>;

/** 그룹 연결을 바꾸는 요청도 같은 순서를 거쳐요. */
type GroupMappingBodyLocals = AdminScopeLocals &
  ValidatedRequestLocals<{ body: typeof groupMappingBody }>;

/** 에러 응답에 넣을 요청 ID (ReqId 타입은 문자열이에요) */
function requestIdOf(req: Request): string | undefined {
  return typeof req.id === 'string' ? req.id : undefined;
}

/** GET /admin/settings — 지금 설정 (관리자 · 선생님만) */
export async function getAdminSettings(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, AdminScopeLocals>,
  res: Response<AdminSettings, AdminScopeLocals>,
): Promise<void> {
  res.status(200).json(await adminSettingsService.getSettings());
}

/** PATCH /admin/settings — 바꿀 값만 저장하고 바뀐 설정을 돌려줘요. */
export async function updateAdminSettings(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, SettingsBodyLocals>,
  res: Response<AdminSettings, SettingsBodyLocals>,
): Promise<void> {
  const { account } = res.locals.admin;

  const settings = await adminSettingsService.updateSettings(
    { adminId: account.id, role: account.role },
    res.locals.validated.body,
    requestIdOf(req),
  );

  res.status(200).json(settings);
}

/** GET /admin/group-mapping — 반 · 선생님 Google 그룹 연결 */
export async function getGroupMapping(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, AdminScopeLocals>,
  res: Response<GroupMapping, AdminScopeLocals>,
): Promise<void> {
  res.status(200).json(await adminSettingsService.getGroupMapping());
}

/** PUT /admin/group-mapping — 보낸 종류의 그룹 연결을 통째로 바꿔요. */
export async function replaceGroupMapping(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, GroupMappingBodyLocals>,
  res: Response<GroupMapping, GroupMappingBodyLocals>,
): Promise<void> {
  const { account } = res.locals.admin;

  const mapping = await adminSettingsService.replaceGroupMapping(
    { adminId: account.id, role: account.role },
    res.locals.validated.body,
    requestIdOf(req),
  );

  res.status(200).json(mapping);
}
