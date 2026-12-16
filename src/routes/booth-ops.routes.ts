import { requireAdminSession } from '../middlewares/admin-auth.js';
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { Router, type RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';
import { z } from 'zod';

import type { AdminAuthLocals } from '../middlewares/admin-auth.js';
import { requireAppOrAdminSession } from '../middlewares/app-or-admin-auth.js';
import type { AppAuthLocals } from '../middlewares/app-auth.js';
import { boardDeviceAuth } from '../middlewares/board-device-auth.js';
import { requireAppOpen } from '../middlewares/operation-guard.js';
import { openSseStream, sseHub } from '../middlewares/sse.js';
import { IMAGE_MAX_BYTES, uploadedFile, uploadSingleFile } from '../middlewares/upload-file.js';
import { validateRequest, type ValidatedRequestLocals } from '../middlewares/validate-request.js';
import {
  changeMenuList,
  changeOrdering,
  createMenu,
  readOps,
  readMenuSnapshot,
  readPayments,
  requireBooth,
  requireMenu,
  updateMenu,
  type Operator,
} from '../repositories/booth-ops.repository.js';
import { canAccessAdminBooth, computeAdminScope } from '../services/admin-scope.service.js';
import { computeAppScope } from '../services/app-scope.service.js';
import { saveImage } from '../services/image.service.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../utils/http-error.js';
import { idParam } from '../utils/id-param.js';

type OpsLocals = { boothId: number; operator: Operator };
type OpsBodyLocals<Schema extends z.ZodType> = OpsLocals & ValidatedRequestLocals<{ body: Schema }>;
type MenuBodyLocals<Schema extends z.ZodType> = OpsBodyLocals<Schema> & { menuId: number };

const menuFields = z.strictObject({
  name: z.string().trim().min(1).max(30),
  description: z
    .string()
    .trim()
    .max(40)
    .nullable()
    .transform((value) => (value === '' ? null : value)),
  price: z.number().int().min(1).max(100_000),
  onSale: z.boolean(),
});
const createBody = menuFields.extend({
  description: menuFields.shape.description.default(null),
  onSale: z.boolean().default(true),
});
const editBody = menuFields.partial().refine((body) => Object.keys(body).length > 0, {
  message: '수정할 메뉴 정보를 하나 이상 보내 주세요.',
});
const saleBody = z.strictObject({ onSale: z.boolean() });
const orderingBody = z.strictObject({ paused: z.boolean() });
const paymentNumber = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().max(2_147_483_647));
const paymentsQuery = z.object({
  no: paymentNumber.optional(),
  cursor: paymentNumber.optional(),
  limit: paymentNumber.pipe(z.number().max(100)).default(20),
});

const authenticate: RequestHandler = (req, res, next) => {
  if (/^Board(?:\s|$)/i.test(req.get('authorization') ?? '')) {
    // 기기 토큰의 폐기 상태는 확인하지만 운영 권한은 사람 계정에만 부여해요.
    return (boardDeviceAuth as unknown as RequestHandler)(req, res, next);
  }
  return requireAppOrAdminSession(req, res, next);
};

function authorize(stream = false): RequestHandler {
  return async (req, res, next) => {
    let boothId: number;
    try {
      boothId = idParam(req.params, 'id');
    } catch (error) {
      if (stream && error instanceof BadRequestError) throw new NotFoundError();
      throw error;
    }

    const locals = res.locals as Partial<AdminAuthLocals & AppAuthLocals>;
    const requestId = typeof req.id === 'string' ? req.id : undefined;
    let operator: Operator;
    if (locals.admin) {
      const { account } = locals.admin;
      const scope = await computeAdminScope(account);
      if (!canAccessAdminBooth(scope, boothId)) throw new ForbiddenError();
      operator = {
        actor: { type: 'admin_account', adminId: account.id, role: account.role },
        ...(requestId ? { requestId } : {}),
      };
    } else if (locals.auth) {
      const { user, userId } = locals.auth;
      const scope = await computeAppScope(user);
      const booth = scope.operatingBooths.find((item) => item.boothId === boothId);
      if (!booth) throw new ForbiddenError();
      operator = {
        actor: { type: 'user', userId, role: booth.role },
        ...(requestId ? { requestId } : {}),
      };
    } else {
      throw new ForbiddenError();
    }

    res.locals.boothId = boothId;
    res.locals.operator = operator;
    next();
  };
}

const validateMenuId: RequestHandler = (req, res, next) => {
  res.locals.menuId = idParam(req.params, 'menuId');
  next();
};

async function publishMenu(boothId: number): Promise<void> {
  sseHub.publish(`board:${boothId}`, 'menu.updated', await readMenuSnapshot(boothId));
}

export const boothOpsRouter = Router();

boothOpsRouter.get('/:id/ops', authenticate, authorize(), requireAppOpen, async (_req, res) => {
  res.json(await readOps(res.locals.boothId as number));
});

boothOpsRouter.patch<
  ParamsDictionary,
  unknown,
  unknown,
  ParsedQs,
  OpsBodyLocals<typeof orderingBody>
>(
  '/:id/ordering',
  authenticate,
  authorize(),
  validateRequest({ body: orderingBody }),
  requireAppOpen,
  async (_req, res) => {
    const boothId = res.locals.boothId;
    const { paused } = res.locals.validated.body;
    const { changed, closeTime, ops } = await changeOrdering(boothId, paused, res.locals.operator);
    if (changed) {
      sseHub.publish(`board:${boothId}`, 'booth.status', {
        boothId,
        status: ops.status,
        orderingPaused: ops.orderingPaused,
        pausedAt: ops.pausedAt,
        closeTime,
      });
    }
    res.json(ops);
  },
);

boothOpsRouter.patch<ParamsDictionary, unknown, unknown, ParsedQs, MenuBodyLocals<typeof saleBody>>(
  '/:id/menus/:menuId/sale',
  authenticate,
  authorize(),
  validateMenuId,
  validateRequest({ body: saleBody }),
  requireAppOpen,
  async (_req, res) => {
    const boothId = res.locals.boothId;
    const { body } = res.locals.validated;
    const menu = await updateMenu(
      boothId,
      res.locals.menuId,
      body,
      res.locals.operator,
      'menu.sale_update',
    );
    await publishMenu(boothId);
    res.json(menu);
  },
);

export const adminMenuRouter = Router();

function registerMenuRoutes(
  router: Router,
  session: RequestHandler[],
  ...guards: RequestHandler[]
) {
  router.post<ParamsDictionary, unknown, unknown, ParsedQs, OpsBodyLocals<typeof createBody>>(
    '/:id/menus',
    ...session,
    authorize(),
    validateRequest({ body: createBody }),
    ...guards,
    async (_req, res) => {
      const boothId = res.locals.boothId;
      const { body } = res.locals.validated;
      const menu = await createMenu(boothId, body, res.locals.operator);
      await publishMenu(boothId);
      res.status(201).json(menu);
    },
  );

  router.patch<ParamsDictionary, unknown, unknown, ParsedQs, MenuBodyLocals<typeof editBody>>(
    '/:id/menus/:menuId',
    ...session,
    authorize(),
    validateMenuId,
    validateRequest({ body: editBody }),
    ...guards,
    async (_req, res) => {
      const boothId = res.locals.boothId;
      const { body } = res.locals.validated;
      const menu = await updateMenu(
        boothId,
        res.locals.menuId,
        body,
        res.locals.operator,
        'menu.update',
      );
      await publishMenu(boothId);
      res.json(menu);
    },
  );

  router.post(
    '/:id/menus/:menuId/image',
    ...session,
    authorize(),
    validateMenuId,
    ...guards,
    ...uploadSingleFile(IMAGE_MAX_BYTES),
    async (req, res) => {
      const boothId = res.locals.boothId as number;
      const menuId = res.locals.menuId as number;
      await requireBooth(boothId);
      await requireMenu(boothId, menuId);
      const uploadDir = req.app.locals.uploadDir as string;
      const saved = await saveImage(uploadedFile(req).buffer, { uploadDir, folder: 'menus' });
      const imageUrl = `/files/${saved.path}`;
      try {
        await updateMenu(
          boothId,
          menuId,
          { imageUrl },
          res.locals.operator as Operator,
          'menu.image_update',
        );
      } catch (error) {
        await rm(path.join(uploadDir, saved.path), { force: true }).catch(() => undefined);
        throw error;
      }
      await publishMenu(boothId);
      res.json({ imageUrl });
    },
  );
}
registerMenuRoutes(boothOpsRouter, [authenticate], requireAppOpen);
adminMenuRouter.use('/:id/menus', requireAdminSession);
registerMenuRoutes(adminMenuRouter, []);

const orderBody = z.strictObject({
  menuIds: z.array(z.number().int().positive()).refine((ids) => new Set(ids).size === ids.length),
});

adminMenuRouter.put<ParamsDictionary, unknown, unknown, ParsedQs, OpsBodyLocals<typeof orderBody>>(
  '/:id/menus/order',
  authorize(),
  validateRequest({ body: orderBody }),
  async (_req, res) => {
    const { boothId, operator, validated } = res.locals;
    const snapshot = await changeMenuList(boothId, { menuIds: validated.body.menuIds }, operator);
    sseHub.publish(`board:${boothId}`, 'menu.updated', snapshot);
    res.json({ items: snapshot.menus });
  },
);
adminMenuRouter.delete<
  ParamsDictionary,
  unknown,
  unknown,
  ParsedQs,
  OpsLocals & { menuId: number }
>('/:id/menus/:menuId', authorize(), validateMenuId, async (_req, res) => {
  const { boothId, menuId, operator } = res.locals;
  const snapshot = await changeMenuList(boothId, { deleteId: menuId }, operator);
  sseHub.publish(`board:${boothId}`, 'menu.updated', snapshot);
  res.json({ items: snapshot.menus });
});

boothOpsRouter.get<
  ParamsDictionary,
  unknown,
  unknown,
  ParsedQs,
  OpsLocals & ValidatedRequestLocals<{ query: typeof paymentsQuery }>
>(
  '/:id/payments',
  authenticate,
  authorize(),
  validateRequest({ query: paymentsQuery }),
  requireAppOpen,
  async (_req, res) => {
    res.json(await readPayments(res.locals.boothId, res.locals.validated.query));
  },
);

boothOpsRouter.get(
  '/:id/payments/stream',
  authenticate,
  authorize(true),
  requireAppOpen,
  async (_req, res, next) => {
    await requireBooth(res.locals.boothId as number);
    next();
  },
  openSseStream((_req, res) => `booth:${String(res.locals.boothId)}:payments`),
);
