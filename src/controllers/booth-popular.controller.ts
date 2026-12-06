import type { Request, Response } from 'express';

import type { AppAuthLocals } from '../middlewares/app-auth.js';
import type { BoothPopularResponse } from '../models/booth-popular.model.js';
import * as boothPopularService from '../services/booth-popular.service.js';

/** GET /booths/popular — 오늘 완료된 결제가 많은 부스 상위 10개 */
export async function getPopularBooths(
  _req: Request,
  res: Response<BoothPopularResponse, AppAuthLocals>,
): Promise<void> {
  res.json(await boothPopularService.getPopularBooths());
}
