import { Router } from 'express';

import { getBoothLocations, getBoothMap } from '../controllers/booth-map.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { boothMapQuery } from '../models/booth-map.model.js';

/**
 * SRV-24: 지도 마커 · 건물 · 층 · 구역 조회.
 *
 * API 문서의 400(VALIDATION_FAILED) · 401(UNAUTHORIZED · TOKEN_EXPIRED) · 503(APP_NOT_OPEN)
 * 대로 앱 토큰 인증 → 입력 검증 → 앱 공개 확인 순서로 붙여요.
 *
 * `/map` · `/locations` 는 고정 경로라 부스 상세(SRV-23)의 `/:id` 보다 먼저 붙여요.
 * (상세의 `/:id` 는 `requireAppAuth` 를 먼저 타서, 순서가 바뀌면 토큰 없는 `/booths/map` 이
 * 상세 쪽 401 로 끝나 버려요) `routes/index.ts`
 */
export const boothMapRouter = Router();

boothMapRouter.get(
  '/map',
  requireAppAuth,
  validateRequest({ query: boothMapQuery }),
  requireAppOpen,
  getBoothMap,
);

boothMapRouter.get('/locations', requireAppAuth, requireAppOpen, getBoothLocations);
