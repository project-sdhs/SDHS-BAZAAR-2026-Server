import type { Request, Response } from 'express';
import type { ParsedQs } from 'qs';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type {
  BoothLocationsResponse,
  BoothMapResponse,
  boothMapQuery,
} from '../models/booth-map.model.js';
import * as boothMapService from '../services/booth-map.service.js';

type BoothMapLocals = AppAuthLocals & ValidatedRequestLocals<{ query: typeof boothMapQuery }>;

/** GET /booths/map — 선택한 층의 부스 마커를 거리순으로 조회 */
export async function getBoothMap(
  _req: Request<unknown, unknown, unknown, ParsedQs, BoothMapLocals>,
  res: Response<BoothMapResponse, BoothMapLocals>,
): Promise<void> {
  res.json(await boothMapService.getBoothMap(res.locals.validated.query));
}

/** GET /booths/locations — 건물 · 층 · 구역 목록 조회 */
export async function getBoothLocations(
  _req: Request,
  res: Response<BoothLocationsResponse, AppAuthLocals>,
): Promise<void> {
  res.json(await boothMapService.getBoothLocations());
}
