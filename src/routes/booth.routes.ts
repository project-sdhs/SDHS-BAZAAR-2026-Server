import { Router } from 'express';

import {
  listBooths,
  listFeaturedBooths,
  listPopularBooths,
} from '../controllers/booth.controller.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { boothListQuery } from '../models/booth.model.js';

export const boothRouter = Router();

boothRouter.get('/featured', requireAppOpen, listFeaturedBooths);
boothRouter.get('/popular', requireAppOpen, listPopularBooths);
boothRouter.get('/', validateRequest({ query: boothListQuery }), requireAppOpen, listBooths);
