import { Router } from 'express';

import { logout, refreshTokens, socialLogin } from '../controllers/auth.controller.js';
import { rateLimitPolicies } from '../middlewares/rate-limit-policies.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { refreshTokenBody, socialLoginBody } from '../models/auth.model.js';

export const authRouter = Router();

// 로그인 · 갱신은 IP 기준으로 횟수를 제한해요. (SRV-12 login 정책: 1분에 300번)
authRouter.post(
  '/social',
  rateLimitPolicies.login,
  validateRequest({ body: socialLoginBody }),
  socialLogin,
);

authRouter.post(
  '/refresh',
  rateLimitPolicies.login,
  validateRequest({ body: refreshTokenBody }),
  refreshTokens,
);

// 로그아웃은 가진 토큰만 폐기할 수 있어서 횟수 제한을 따로 두지 않아요.
authRouter.post('/logout', validateRequest({ body: refreshTokenBody }), logout);
