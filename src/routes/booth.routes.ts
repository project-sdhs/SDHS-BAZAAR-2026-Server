import { Router, type RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import { listBooths, listFeaturedBooths } from '../controllers/booth.controller.js';
import { requireAppAuth, type AppAuthLocals } from '../middlewares/app-auth.js';
import { boardDeviceAuth, type BoardDeviceLocals } from '../middlewares/board-device-auth.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { validateRequest, type ValidatedRequestLocals } from '../middlewares/validate-request.js';
import { boothListQuery } from '../models/booth.model.js';

export const boothRouter = Router();

type BoothAuthLocals = AppAuthLocals & BoardDeviceLocals;
type BoothListLocals = BoothAuthLocals & ValidatedRequestLocals<{ query: typeof boothListQuery }>;

const requireBoothReadAuth: RequestHandler<
  ParamsDictionary,
  unknown,
  unknown,
  ParsedQs,
  BoothAuthLocals
> = (req, res, next) => {
  if (/^Board(?:\s|$)/i.test(req.get('authorization') ?? '')) {
    return boardDeviceAuth(req, res, next);
  }

  return requireAppAuth(req, res, next);
};

boothRouter.get('/featured', requireBoothReadAuth, requireAppOpen, listFeaturedBooths);
boothRouter.get<ParamsDictionary, unknown, unknown, ParsedQs, BoothListLocals>(
  '/',
  requireBoothReadAuth,
  validateRequest({ query: boothListQuery }),
  requireAppOpen,
  listBooths,
);
