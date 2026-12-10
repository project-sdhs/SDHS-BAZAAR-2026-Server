import type { Request, Response } from 'express';
import type { ParsedQs } from 'qs';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { BoothLocations, BoothMap, boothMapQuery } from '../models/booth-map.model.js';
import * as boothMapService from '../services/booth-map.service.js';

/** `/booths/map` 요청은 앱 토큰 인증과 쿼리 검증을 모두 거쳐요. */
type BoothMapLocals = AppAuthLocals & ValidatedRequestLocals<{ query: typeof boothMapQuery }>;

/** GET /booths/map — 그 층의 부스 마커 (거리 · 도보 시간) */
export async function getBoothMap(
  _req: Request<Record<string, string>, unknown, unknown, ParsedQs, BoothMapLocals>,
  res: Response<BoothMap, BoothMapLocals>,
): Promise<void> {
  res.json(await boothMapService.getBoothMap(res.locals.validated.query));
}

/** GET /booths/locations — 건물 · 층 · 구역 목록 */
export async function getBoothLocations(
  _req: Request<Record<string, string>, unknown, unknown, ParsedQs, AppAuthLocals>,
  res: Response<BoothLocations, AppAuthLocals>,
): Promise<void> {
  res.json(await boothMapService.getLocations());
}
