import { Router } from 'express';

import { getPopularBooths } from '../controllers/booth-popular.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';

/**
 * SRV-22: 인기 부스 상위 10 조회.
 *
 * API 문서의 401(UNAUTHORIZED · TOKEN_EXPIRED) · 503(APP_NOT_OPEN) 대로
 * 앱 토큰 인증 → 앱 공개 확인 순서로 붙여요. 쿼리 · 본문은 받지 않아요.
 *
 * `/booths` 에는 부스 상세(SRV-23)의 `/:id` 같은 경로 변수 라우터도 함께 붙어요.
 * `/popular` 은 고정 경로라서 `/:id` 보다 먼저 등록해야 "popular" 를 부스 id 로 읽지 않아요.
 * (routes/index.ts 에서 이 라우터를 먼저 붙여요)
 */
export const boothPopularRouter = Router();

boothPopularRouter.get('/popular', requireAppAuth, requireAppOpen, getPopularBooths);
