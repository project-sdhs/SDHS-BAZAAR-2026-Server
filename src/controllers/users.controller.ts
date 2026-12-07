import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { AppUser, DeleteMeResult, deleteMeBody } from '../models/app-user.model.js';
import * as usersService from '../services/users.service.js';

/** GET /users/me — 내 정보 (로그인 응답의 user 와 같은 모양) */
export async function getMe(_req: Request, res: Response<AppUser, AppAuthLocals>): Promise<void> {
  res.status(200).json(await usersService.getMe(res.locals.auth.user));
}

/** DELETE /users/me — 내 계정 삭제 (200: deletedAt · forfeitedCredit) */
export async function deleteMe(
  req: Request<
    ParamsDictionary,
    unknown,
    unknown,
    ParsedQs,
    AppAuthLocals & ValidatedRequestLocals<{ body: typeof deleteMeBody }>
  >,
  res: Response<
    DeleteMeResult,
    AppAuthLocals & ValidatedRequestLocals<{ body: typeof deleteMeBody }>
  >,
): Promise<void> {
  res.status(200).json(
    await usersService.deleteMe({
      user: res.locals.auth.user,
      reason: res.locals.validated.body.reason,
      requestId: typeof req.id === 'string' ? req.id : undefined,
    }),
  );
}
