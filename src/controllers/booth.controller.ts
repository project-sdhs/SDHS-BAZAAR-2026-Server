import type { Request, Response } from 'express';

import {
  boothListQuery,
  type BoothSummary,
  type PopularBoothsResponse,
} from '../models/booth.model.js';
import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import * as boothService from '../services/booth.service.js';
import * as boothPopularService from '../services/booth-popular.service.js';

export async function listBooths(
  _req: Request,
  res: Response<
    { items: BoothSummary[] },
    ValidatedRequestLocals<{ query: typeof boothListQuery }>
  >,
): Promise<void> {
  const items = await boothService.listBooths(res.locals.validated.query);
  res.json({ items });
}

export async function listFeaturedBooths(
  _req: Request,
  res: Response<{ items: BoothSummary[] }>,
): Promise<void> {
  const items = await boothService.listFeaturedBooths();
  res.json({ items });
}

export async function listPopularBooths(
  _req: Request,
  res: Response<PopularBoothsResponse>,
): Promise<void> {
  res.json(await boothPopularService.getPopularBooths());
}
