import type { Request, Response } from 'express';

import type { ValidatedRequestLocals } from '../middlewares/validate-request.js';
import type { BoothSummary } from '../models/booth-detail.model.js';
import type { boothListQuery } from '../models/booth.model.js';
import * as boothService from '../services/booth.service.js';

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
