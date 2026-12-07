import type { Request, Response } from 'express';

import type { RefreshResult, SocialLoginResult } from '../models/auth.model.js';
import { refreshTokenBody, socialLoginBody } from '../models/auth.model.js';
import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import * as authService from '../services/auth.service.js';

// Express 5 는 async 함수에서 던진 에러도 에러 핸들러로 넘겨줘요. 그래서 try/catch 가 없어도 돼요.

/** POST /auth/social — Google · 카카오 · Apple 로그인 */
export async function socialLogin(
  _req: Request,
  res: Response<SocialLoginResult, ValidatedRequestLocals<{ body: typeof socialLoginBody }>>,
): Promise<void> {
  res.json(await authService.socialLogin(res.locals.validated.body));
}

/** POST /auth/refresh — Access 토큰 만료 시 Refresh 토큰으로 새로 발급 */
export async function refreshTokens(
  _req: Request,
  res: Response<RefreshResult, ValidatedRequestLocals<{ body: typeof refreshTokenBody }>>,
): Promise<void> {
  res.json(await authService.refresh(res.locals.validated.body));
}

/** POST /auth/logout — 로그인한 본인의 Refresh 토큰 폐기 (204, 본문 없음) */
export async function logout(
  _req: Request,
  res: Response<void, ValidatedRequestLocals<{ body: typeof refreshTokenBody }> & AppAuthLocals>,
): Promise<void> {
  await authService.logout(res.locals.validated.body, res.locals.auth.userId);
  res.status(204).send();
}
