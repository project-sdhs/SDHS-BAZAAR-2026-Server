import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AppScopeLocals } from '../middlewares/app-scope.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { ClassMember, ClassMemberList, memberRoleBody } from '../models/class-member.model.js';
import * as classMemberService from '../services/class-member.service.js';
import { idParam } from '../utils/id-param.js';

type RoleLocals = AppScopeLocals & ValidatedRequestLocals<{ body: typeof memberRoleBody }>;

/** 요청 ID (req.id). 관리 기록에서 서버 로그와 연결할 때 써요. */
function requestIdOf(req: { id?: unknown }): string | undefined {
  return typeof req.id === 'string' ? req.id : undefined;
}

/** GET /classes/{id}/members — 반 인원 목록 */
export async function listMembers(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, AppScopeLocals>,
  res: Response<ClassMemberList, AppScopeLocals>,
): Promise<void> {
  res.json(await classMemberService.listClassMembers(idParam(req.params, 'id')));
}

/** POST /classes/{id}/members/{userId}/role — 캐셔 지정 · 해제 */
export async function setMemberRole(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, RoleLocals>,
  res: Response<ClassMember, RoleLocals>,
): Promise<void> {
  res.json(
    await classMemberService.setMemberRole({
      classId: idParam(req.params, 'id'),
      userId: idParam(req.params, 'userId'),
      role: res.locals.validated.body.role,
      actor: { userId: res.locals.auth.userId, role: res.locals.scope.role },
      requestId: requestIdOf(req),
    }),
  );
}

/** POST /classes/{id}/members/{userId}/verify — 학생 확인 */
export async function verifyMember(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, AppScopeLocals>,
  res: Response<ClassMember, AppScopeLocals>,
): Promise<void> {
  res.json(
    await classMemberService.verifyMember({
      classId: idParam(req.params, 'id'),
      userId: idParam(req.params, 'userId'),
      actor: { userId: res.locals.auth.userId, role: res.locals.scope.role },
      requestId: requestIdOf(req),
    }),
  );
}
