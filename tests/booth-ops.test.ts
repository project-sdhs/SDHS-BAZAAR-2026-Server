import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  computeAppScope: vi.fn(),
  getPublicSettings: vi.fn(),
  updateMenu: vi.fn(),
}));

vi.mock('../src/repositories/user.repository.js', () => ({ findById: mocks.findById }));
vi.mock('../src/services/app-scope.service.js', () => ({ computeAppScope: mocks.computeAppScope }));
vi.mock('../src/services/public-settings.service.js', () => ({
  getPublicSettings: mocks.getPublicSettings,
}));
vi.mock('../src/repositories/booth-ops.repository.js', () => ({ updateMenu: mocks.updateMenu }));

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

it('rejects general menu edits from cashiers', async () => {
  const response = await request(app)
    .patch('/booths/23/menus/30')
    .set('Authorization', `Bearer ${token}`)
    .send({ price: 1000 });
  expect(response.status).toBe(403);
  expect(response.body).toMatchObject({ code: 'NOT_ADMIN' });
  expect(mocks.updateMenu).not.toHaveBeenCalled();
});
