import request from 'supertest';
import { beforeEach, expect, it, vi } from 'vitest';
import type { RequestHandler } from 'express';
import { createApp } from '../src/app.js';

const execute = vi.hoisted(() => vi.fn());
vi.mock('../src/db/transaction.js', () => ({
  withTransaction: (run: (db: { execute: typeof execute }) => unknown) => run({ execute }),
}));
vi.mock('../src/repositories/booth-operation.repository.js', () => ({
  findBoothOperation: () => ({}),
}));
vi.mock('../src/repositories/audit-log.repository.js', () => ({ insertAuditLog: vi.fn() }));
vi.mock('../src/middlewares/admin-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/middlewares/admin-auth.js')>()),
  requireAdminSession: ((req, res, next) => {
    if (!req.get('cookie')) {
      res.sendStatus(401);
      return;
    }
    res.locals.admin = { account: { id: 1, role: 'teacher' } };
    next();
  }) satisfies RequestHandler,
}));
vi.mock('../src/services/admin-scope.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/admin-scope.service.js')>()),
  computeAdminScope: () => ({ all: false, boothIds: [23] }),
}));
const app = createApp();
const url = '/admin/booths/23/menus';
const cookie = 'sid=test';
const row = (id: number, order: number) => ({
  id,
  sort_order: order,
  price: 100,
  on_sale: 1,
  name: '메뉴',
  description: null,
  image_url: null,
});
beforeEach(() => {
  execute.mockReset().mockResolvedValue([[row(1, 1), row(2, 2)]]);
});

it.each([
  ['post', ''],
  ['patch', '/1'],
  ['post', '/1/image'],
  ['delete', '/1'],
  ['put', '/order'],
] as const)('checks booth scope for %s %s', async (method, path) => {
  await request(app)
    [method](url.replace('/23/', '/24/') + path)
    .set('Cookie', cookie)
    .expect(403);
  expect(execute).not.toHaveBeenCalled();
});
it.each([[1, 1], [1], [1, 3]])('rejects invalid order %j', async (...menuIds) => {
  await request(app)
    .put(url + '/order')
    .set('Cookie', cookie)
    .send({ menuIds })
    .expect(400);
  expect(execute).not.toHaveBeenCalledWith(
    expect.stringContaining('UPDATE menus'),
    expect.anything(),
  );
});
it('returns reordered items', async () => {
  execute
    .mockResolvedValueOnce([[row(1, 1), row(2, 2)]])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([[row(2, 1), row(1, 2)]]);
  const res = await request(app)
    .put(url + '/order')
    .set('Cookie', cookie)
    .send({ menuIds: [2, 1] })
    .expect(200);
  expect(res.body).toMatchObject({
    items: [
      { id: 2, sortOrder: 1 },
      { id: 1, sortOrder: 2 },
    ],
  });
  expect(execute).toHaveBeenCalledWith(expect.stringContaining('SET sort_order'), [1, 23, 2]);
});
it('soft deletes, refreshes sale stats and closes the gap', async () => {
  execute
    .mockResolvedValueOnce([[row(1, 1), row(2, 2)]])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([[row(2, 1)]]);
  const res = await request(app)
    .delete(url + '/1')
    .set('Cookie', cookie)
    .expect(200);
  expect(execute).toHaveBeenCalledWith(expect.stringContaining('SET deleted_at'), [23, 1]);
  expect(execute).toHaveBeenCalledWith(expect.stringContaining('MIN(price)'), [23, 23]);
  expect(execute).toHaveBeenCalledWith(expect.stringContaining('SET sort_order'), [1, 23, 2]);
  expect(res.body).toMatchObject({ items: [{ id: 2, sortOrder: 1 }] });
});
it('rejects missing menus', async () => {
  await request(app)
    .delete(url + '/99')
    .set('Cookie', cookie)
    .expect(404);
});
