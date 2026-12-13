import type { RequestHandler } from 'express';

import { requireAdminSession } from './admin-auth.js';
import { requireAppAuth } from './app-auth.js';
import { requireAppOpen } from './operation-guard.js';

/**
 * 앱과 백오피스가 함께 쓰는 조회 API 의 인증.
 *
 * - `Authorization: Bearer …` 를 보내면 **앱 토큰**(`requireAppAuth`)으로 확인해요.
 * - 안 보내면 **백오피스 세션 쿠키**(`requireAdminSession`)로 확인해요.
 *
 * 두 곳 중 한 곳만 통과하면 되고, 보낸 쪽이 틀렸으면 다른 쪽으로 넘어가지 않고 그대로 401 이에요.
 * (앱 토큰이 만료됐는데 세션으로 다시 시도하면 앱은 영원히 401 을 못 벗어나요)
 *
 * @example
 * boothMapRouter.get('/locations', requireAppOrAdminSession, requireAppOpenForAppAuth, getBoothLocations);
 */
export const requireAppOrAdminSession: RequestHandler = (req, res, next) => {
  // 두 미들웨어의 res.locals 타입이 달라서 (auth / admin), 같은 RequestHandler 로 맞춰 불러요.
  const handler = (req.get('authorization') === undefined
    ? requireAdminSession
    : requireAppAuth) as unknown as RequestHandler;

  void Promise.resolve(handler(req, res, next)).catch(next);
};

/**
 * 앱 토큰으로 온 요청에만 앱 공개 상태(`requireAppOpen`)를 확인해요.
 * 백오피스 세션 요청은 앱이 비공개여도 조회돼야 해요. (위치 드롭다운 · 관리 화면)
 *
 * `requireAppOrAdminSession` 바로 뒤에 붙여요.
 */
export const requireAppOpenForAppAuth: RequestHandler = (req, res, next) => {
  if (!Object.hasOwn(res.locals, 'auth')) {
    next();
    return;
  }

  requireAppOpen(req, res, next);
};
