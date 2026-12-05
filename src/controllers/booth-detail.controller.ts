import type { Request, Response } from 'express';
import type { ParsedQs } from 'qs';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { BoothDetail, BoothMenu, boothMenuListQuery } from '../models/booth-detail.model.js';
import * as boothDetailService from '../services/booth-detail.service.js';

type BoothParams = { id: string };

/** `/booths/:id/menus` 요청은 앱 토큰 인증과 쿼리 검증을 모두 거쳐요. */
type BoothMenusLocals = AppAuthLocals &
  ValidatedRequestLocals<{ query: typeof boothMenuListQuery }>;

/** GET /booths/{id} — 부스 상세 (소개 · 운영진 포함) */
export async function getBoothDetail(
  req: Request<BoothParams, unknown, unknown, ParsedQs, AppAuthLocals>,
  res: Response<BoothDetail, AppAuthLocals>,
): Promise<void> {
  res.json(await boothDetailService.getBoothDetail(req.params.id));
}

/** GET /booths/{id}/menus — 부스 메뉴 (판매 중 필터) */
export async function listBoothMenus(
  req: Request<BoothParams, unknown, unknown, ParsedQs, BoothMenusLocals>,
  res: Response<{ items: BoothMenu[] }, BoothMenusLocals>,
): Promise<void> {
  const items = await boothDetailService.listBoothMenus(req.params.id, res.locals.validated.query);

  res.json({ items });
}
