import type { Request, Response } from 'express';
import type { ParsedQs } from 'qs';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { BoothIdLocals } from '../middlewares/booth-id-param.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { BoothDetail, BoothMenu, boothMenuListQuery } from '../models/booth-detail.model.js';
import * as boothDetailService from '../services/booth-detail.service.js';

type BoothParams = { id: string };

/** 경로의 부스 id 는 `boothIdParam` 미들웨어가 숫자로 바꿔 res.locals 에 담아요. */
type BoothDetailLocals = AppAuthLocals & BoothIdLocals;

/** `/booths/:id/menus` 요청은 앱 토큰 인증과 쿼리 검증을 모두 거쳐요. */
type BoothMenusLocals = BoothDetailLocals &
  ValidatedRequestLocals<{ query: typeof boothMenuListQuery }>;

/** GET /booths/{id} — 부스 상세 (소개 · 운영진 포함) */
export async function getBoothDetail(
  _req: Request<BoothParams, unknown, unknown, ParsedQs, BoothDetailLocals>,
  res: Response<BoothDetail, BoothDetailLocals>,
): Promise<void> {
  res.json(await boothDetailService.getBoothDetail(res.locals.boothId));
}

/** GET /booths/{id}/menus — 부스 메뉴 (판매 중 필터) */
export async function listBoothMenus(
  _req: Request<BoothParams, unknown, unknown, ParsedQs, BoothMenusLocals>,
  res: Response<{ items: BoothMenu[] }, BoothMenusLocals>,
): Promise<void> {
  const items = await boothDetailService.listBoothMenus(
    res.locals.boothId,
    res.locals.validated.query,
  );

  res.json({ items });
}
