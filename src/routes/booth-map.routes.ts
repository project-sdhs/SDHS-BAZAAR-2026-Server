import { Router } from 'express';

import { getBoothLocations, getBoothMap } from '../controllers/booth-map.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { boothMapQuery } from '../models/booth-map.model.js';

/**
 * SRV-24: 지도 마커 · 건물 · 층 · 구역 조회.
 *
 * 앱 토큰 인증 → 입력 검증 → 앱 공개 확인 순서로 처리해요.
 * 고정 경로라서 부스 상세의 `/:id` 보다 먼저 붙여요.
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
