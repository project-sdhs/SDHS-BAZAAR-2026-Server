import { Router } from 'express';

import { getBoothDetail, listBoothMenus } from '../controllers/booth-detail.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { boothIdParam } from '../middlewares/booth-id-param.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { boothMenuListQuery } from '../models/booth-detail.model.js';

/**
 * SRV-23: 부스 상세 · 메뉴 조회.
 *
 * API 문서의 401(UNAUTHORIZED · TOKEN_EXPIRED) · 404(NOT_FOUND) · 503(APP_NOT_OPEN) 대로
 * 앱 토큰 인증 → 입력 검증 → 앱 공개 확인 순서로 붙여요.
 *
 * `/booths` 에는 고정 경로 라우터(SRV-21 목록 · SRV-24 지도)도 함께 붙어요.
 * `:id` 가 숫자가 아니면 `boothIdParam` 이 `next('route')` 로 넘기니, 고정 경로 라우터를
 * 이 라우터보다 먼저 붙이지 않아도 돼요. (routes/index.ts)
 */
export const boothDetailRouter = Router();

boothDetailRouter.get('/:id', requireAppAuth, boothIdParam, requireAppOpen, getBoothDetail);
boothDetailRouter.get(
  '/:id/menus',
  requireAppAuth,
  boothIdParam,
  validateRequest({ query: boothMenuListQuery }),
  requireAppOpen,
  listBoothMenus,
);
