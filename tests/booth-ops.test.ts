import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { sseHub } from '../src/middlewares/sse.js';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  computeAppScope: vi.fn(),
  getPublicSettings: vi.fn(),
  updateMenu: vi.fn(),
  readMenuSnapshot: vi.fn(),
  createMenu: vi.fn(),
  changeOrdering: vi.fn(),
  readPayments: vi.fn(),
}));

vi.mock('../src/repositories/user.repository.js', () => ({ findById: mocks.findById }));
vi.mock('../src/services/app-scope.service.js', () => ({ computeAppScope: mocks.computeAppScope }));
vi.mock('../src/services/public-settings.service.js', () => ({
  getPublicSettings: mocks.getPublicSettings,
}));
vi.mock('../src/repositories/booth-ops.repository.js', () => mocks);

const app = createApp();
const secret = 'test-secret-0123456789-abcdefghijklmnop';
let token: string;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', secret);
  token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('10')
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(secret));
  mocks.findById.mockResolvedValue({ id: 10 });
  mocks.computeAppScope.mockResolvedValue({ operatingBooths: [{ boothId: 23, role: 'cashier' }] });
  mocks.getPublicSettings.mockResolvedValue({ appOpen: true });
  mocks.readMenuSnapshot.mockResolvedValue({
    boothId: 23,
    minPrice: 1000,
    menuCount: 1,
    menus: [{ id: 30 }],
  });
});

afterEach(() => vi.unstubAllEnvs());

it.each([
  ['post', 'menus'],
  ['get', 'ops'],
  ['patch', 'ordering'],
  ['patch', 'menus/30/sale'],
  ['patch', 'menus/30'],
  ['post', 'menus/30/image'],
  ['get', 'payments'],
  ['get', 'payments/stream'],
] as const)('%s /booths/23/%s requires authentication', async (method, route) => {
  const response = await request(app)[method](`/booths/23/${route}`);
  expect(response.status).toBe(401);
  expect(response.body).toMatchObject({ code: 'UNAUTHORIZED' });
});

it('allows a cashier to toggle sales for their own booth and rejects cross-booth requests', async () => {
  mocks.updateMenu.mockResolvedValue({ id: 30, onSale: false });
  function toggle(booth: number) {
    return request(app)
      .patch(`/booths/${booth}/menus/30/sale`)
      .set('Authorization', `Bearer ${token}`)
      .send({ onSale: false });
  }
  expect((await toggle(23)).status).toBe(200);
  expect((await toggle(24)).status).toBe(403);
  expect(mocks.updateMenu).toHaveBeenCalledTimes(1);
});

it('allows the assigned cashier to edit a menu and publishes the full board snapshot', async () => {
  mocks.updateMenu.mockResolvedValue({ id: 30, price: 1000 });
  const previous = sseHub.currentId();
  const response = await request(app)
    .patch('/booths/23/menus/30')
    .set('Authorization', `Bearer ${token}`)
    .send({ price: 1000 });
  expect(response.status).toBe(200);
  expect(sseHub.missedSince('board:23', previous)).toMatchObject([
    {
      event: 'menu.updated',
      data: { boothId: 23, minPrice: 1000, menuCount: 1, menus: [{ id: 30 }] },
    },
  ]);
  expect(mocks.readMenuSnapshot).toHaveBeenCalledWith(23);
});

it('validates paused and publishes complete board status only after a change', async () => {
  const ops = {
    boothId: 23,
    status: 'open',
    orderingPaused: true,
    pausedAt: '2026-12-15T03:00:00.000Z',
  };
  mocks.changeOrdering
    .mockResolvedValueOnce({ changed: true, closeTime: '15:00', ops })
    .mockResolvedValueOnce({ changed: false, closeTime: '15:00', ops });
  const previous = sseHub.currentId();
  const send = (body: object) =>
    request(app).patch('/booths/23/ordering').set('Authorization', `Bearer ${token}`).send(body);
  expect((await send({ orderingPaused: true })).status).toBe(400);
  expect((await send({ paused: true })).status).toBe(200);
  expect((await send({ paused: true })).status).toBe(200);
  expect(sseHub.missedSince('board:23', previous)).toMatchObject([
    { event: 'booth.status', data: { ...ops, closeTime: '15:00' } },
  ]);
});

it('rejects sortOrder on menu creation and edits', async () => {
  const auth = `Bearer ${token}`;
  expect(
    (
      await request(app)
        .post('/booths/23/menus')
        .set('Authorization', auth)
        .send({ name: '메뉴', price: 1000, sortOrder: 7 })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(app)
        .patch('/booths/23/menus/30')
        .set('Authorization', auth)
        .send({ sortOrder: 7 })
    ).status,
  ).toBe(400);
  expect(mocks.createMenu).not.toHaveBeenCalled();
  expect(mocks.updateMenu).not.toHaveBeenCalled();
});

it('validates payment query fields and returns the cursor page', async () => {
  mocks.readPayments.mockResolvedValue({ items: [{ no: 2 }], nextCursor: '2' });
  const get = (query: string) =>
    request(app)
      .get('/booths/23/payments' + query)
      .set('Authorization', `Bearer ${token}`);
  expect((await get('?limit=0')).status).toBe(400);
  expect((await get('?cursor=bad')).status).toBe(400);
  expect((await get('?no=2&cursor=3&limit=1')).body).toEqual({
    items: [{ no: 2 }],
    nextCursor: '2',
  });
  expect(mocks.readPayments).toHaveBeenCalledExactlyOnceWith(23, { no: 2, cursor: 3, limit: 1 });
});

it('defaults the payment page size to 20 when limit is omitted', async () => {
  mocks.readPayments.mockResolvedValue({ items: [], nextCursor: null });

  const response = await request(app)
    .get('/booths/23/payments')
    .set('Authorization', `Bearer ${token}`);

  expect(response.status).toBe(200);
  expect(mocks.readPayments).toHaveBeenCalledExactlyOnceWith(23, { limit: 20 });
});
