import { Router, type RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import {
  listMembers,
  setMemberRole,
  verifyMember,
} from '../controllers/class-member.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { loadAppScope, requireClassRole, type AppScopeLocals } from '../middlewares/app-scope.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { memberRoleBody } from '../models/class-member.model.js';
import { ForbiddenError } from '../utils/http-error.js';

/** 캐셔 지정 · 해제는 반장만 해요. (담당 선생님은 목록 · 확인만) */
const requireClassLeader: RequestHandler<
  ParamsDictionary,
  unknown,
  unknown,
  ParsedQs,
  AppScopeLocals
> = (_req, res, next) => {
  if (res.locals.scope.role !== 'class_leader') {
    throw new ForbiddenError({ message: '캐셔 지정은 반장만 할 수 있어요.' });
  }
  next();
};

/**
 * SRV-29: 반 인원 (API 문서 「반 인원」)
 *
 * 앱 토큰 인증 → 앱 공개 확인 → 역할 계산(요청마다) → 그 반 반장 · 담당 선생님인지 순서로 붙여요.
 * - 401 UNAUTHORIZED · TOKEN_EXPIRED / 503 APP_NOT_OPEN / 403 FORBIDDEN / 400 VALIDATION_FAILED
 */
export const classMemberRouter = Router();

const guard = [requireAppAuth, requireAppOpen, loadAppScope, requireClassRole()] as const;

classMemberRouter.get('/:id/members', ...guard, listMembers);

classMemberRouter.post(
  '/:id/members/:userId/role',
  ...guard,
  requireClassLeader,
  validateRequest({ body: memberRoleBody }),
  setMemberRole,
);

classMemberRouter.post('/:id/members/:userId/verify', ...guard, verifyMember);
