import type { RequestHandler } from 'express';
import request from 'supertest';
import { beforeEach, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';

/**
 * SRV-34: 부스 관리 (웹) — 라우터 · 검증 (DB 없이)
 *
 * 실제 부스 · QR · 캐셔 동작은 `tests/db/admin-booth.test.ts` 가 실제 MySQL 로 확인해요.
 * 여기서는 라우터 앞단을 봐요.
 * - 백오피스 세션이 없으면 8개 API 모두 401 UNAUTHORIZED
 * - 담당 범위 밖 부스는 403 FORBIDDEN, 반장의 부스 만들기는 403 NOT_ADMIN
 * - :id · 쿼리 · 본문 검증은 400 VALIDATION_FAILED
 * - 인쇄용 PDF 는 `application/pdf` 로 내려가고, QR 이 없으면 404 NOT_FOUND
 */

interface ScopeState {
  role: 'admin' | 'teacher' | 'class_leader';
  all: boolean;
  boothIds: number[];
  booth: { row: unknown; qr: { code: string; issuedAt: Date } | null } | null;
}

const state = vi.hoisted<ScopeState>(() => ({
  role: 'admin',
  all: true,
  boothIds: [],
  booth: null,
}));

vi.mock('../src/db/pool.js', () => ({
  getPool: () => ({ execute: vi.fn().mockResolvedValue([[], []]) }),
}));
vi.mock('../src/db/transaction.js', () => ({
  withTransaction: (run: (db: { execute: () => Promise<unknown[]> }) => unknown) =>
    run({ execute: vi.fn().mockResolvedValue([[], []]) }),
}));
vi.mock('../src/middlewares/admin-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/middlewares/admin-auth.js')>()),
  requireAdminSession: ((req, res, next) => {
    if (!req.get('cookie')) {
      res.sendStatus(401);
      return;
    }
    res.locals.admin = { account: { id: 7, role: state.role } };
    next();
  }) satisfies RequestHandler,
}));
vi.mock('../src/services/admin-scope.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/admin-scope.service.js')>()),
  computeAdminScope: () => ({
    role: state.role,
    all: state.all,
    boothIds: state.boothIds,
    classIds: [],
    canReviewPayments: true,
    canReviewCharges: true,
  }),
}));
// 목록 · 상세 · QR 조회는 저장소를 바꿔 끼워 DB 없이 확인해요.
vi.mock('../src/repositories/admin-booth.repository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/repositories/admin-booth.repository.js')>()),
  findAdminBooth: () => Promise.resolve(state.booth?.row ?? null),
  findActiveQr: () => Promise.resolve(state.booth?.qr ?? null),
  findAdminStaff: () => Promise.resolve([]),
  findBoothMenus: () => Promise.resolve([]),
  findBoardDevice: () => Promise.resolve(null),
}));

const app = createApp();
const cookie = 'sid=test';

/** 에러 응답의 fields (필드별 이유) */
function fieldsOf(body: unknown): Record<string, string> {
  return (body as { fields?: Record<string, string> }).fields ?? {};
}

beforeEach(() => {
  state.role = 'admin';
  state.all = true;
  state.boothIds = [];
  state.booth = null;
});

it.each([
  ['get', '/admin/booths'],
  ['post', '/admin/booths'],
  ['get', '/admin/booths/23'],
  ['patch', '/admin/booths/23'],
  ['post', '/admin/booths/23/image'],
  ['put', '/admin/booths/23/cashiers'],
  ['post', '/admin/booths/23/qr'],
  ['get', '/admin/booths/23/qr.pdf'],
] as const)('requires a back-office session for %s %s', async (method, path) => {
  await request(app)[method](path).expect(401);
});

it.each([
  ['get', '/admin/booths/23'],
  ['patch', '/admin/booths/23'],
  ['post', '/admin/booths/23/image'],
  ['put', '/admin/booths/23/cashiers'],
  ['post', '/admin/booths/23/qr'],
  ['get', '/admin/booths/23/qr.pdf'],
] as const)('blocks a booth outside the scope for %s %s', async (method, path) => {
  state.role = 'class_leader';
  state.all = false;
  state.boothIds = [24];

  const response = await request(app)[method](path).set('Cookie', cookie);

  expect(response.status).toBe(403);
  expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
});

it('only admins and teachers can create booths', async () => {
  state.role = 'class_leader';
  state.all = false;
  state.boothIds = [23];

  const response = await request(app)
    .post('/admin/booths')
    .set('Cookie', cookie)
    .send({ name: '새 부스' });

  expect(response.status).toBe(403);
  expect(response.body).toMatchObject({ code: 'NOT_ADMIN' });
});

it('validates the booth id', async () => {
  const response = await request(app).get('/admin/booths/abc').set('Cookie', cookie);

  expect(response.status).toBe(400);
  expect(fieldsOf(response.body).id).toEqual(expect.any(String));
});

it('validates the list query', async () => {
  const response = await request(app).get('/admin/booths?size=0').set('Cookie', cookie);

  expect(response.status).toBe(400);
  expect(fieldsOf(response.body).size).toEqual(expect.any(String));
});

it('lists booths for the caller scope', async () => {
  const response = await request(app)
    .get('/admin/booths?page=2&size=10')
    .set('Cookie', cookie)
    .expect(200);

  expect(response.body).toEqual({ page: 2, size: 10, total: 0, items: [] });
});

it('requires at least one field to update', async () => {
  const response = await request(app)
    .patch('/admin/booths/23')
    .set('Cookie', cookie)
    .send({ updatedAt: new Date().toISOString() })
    .expect(400);

  expect(response.body).toMatchObject({ code: 'VALIDATION_FAILED' });
});

it('requires the updatedAt token to update', async () => {
  const response = await request(app)
    .patch('/admin/booths/23')
    .set('Cookie', cookie)
    .send({ name: '부스' })
    .expect(400);

  expect(fieldsOf(response.body).updatedAt).toEqual(expect.any(String));
});

it('rejects a malformed updatedAt', async () => {
  const response = await request(app)
    .patch('/admin/booths/23')
    .set('Cookie', cookie)
    .send({ name: '부스', updatedAt: '어제' })
    .expect(400);

  expect(fieldsOf(response.body).updatedAt).toEqual(expect.any(String));
});

it('rejects the old editedAt token', async () => {
  const response = await request(app)
    .patch('/admin/booths/23')
    .set('Cookie', cookie)
    .send({ name: '부스', editedAt: new Date().toISOString() })
    .expect(400);

  expect(response.body).toMatchObject({ code: 'VALIDATION_FAILED' });
});

it('validates the grade filter', async () => {
  const response = await request(app).get('/admin/booths?grade=0').set('Cookie', cookie);

  expect(response.status).toBe(400);
  expect(fieldsOf(response.body).grade).toEqual(expect.any(String));
});

it('rejects duplicated cashiers', async () => {
  const response = await request(app)
    .put('/admin/booths/23/cashiers')
    .set('Cookie', cookie)
    .send({ userIds: [1042, 1042] })
    .expect(400);

  expect(fieldsOf(response.body).userIds).toEqual(expect.any(String));
});

it('rejects more than 10 cashiers', async () => {
  const response = await request(app)
    .put('/admin/booths/23/cashiers')
    .set('Cookie', cookie)
    .send({ userIds: Array.from({ length: 11 }, (_, index) => 1042 + index) })
    .expect(400);

  expect(fieldsOf(response.body).userIds).toEqual(expect.any(String));
});

it('serves the print QR as a PDF', async () => {
  state.booth = {
    row: {
      id: 23,
      name: '2-3 타코야끼',
      class_id: 8,
      class_grade: 2,
      class_no: 3,
      category: '간식',
      type: 'normal',
      manual_status: 'open',
      ordering_paused: 0,
      description: '설명',
      image_url: null,
      open_time: '10:00',
      close_time: '15:00',
      open_time_seconds: '10:00:00',
      close_time_seconds: '15:00:00',
      min_price: 1800,
      menu_count: 2,
      floor_id: null,
      building_name: null,
      floor_level: null,
      zone_name: null,
      floor_label: null,
      location_x: null,
      location_y: null,
      booth_code: '230001',
      hidden: 0,
      featured_order: null,
      paused_at: null,
      staff_count: 1,
      edited_at: new Date('2026-12-17T01:00:00.000Z'),
      edited_by_admin_id: null,
      edited_by_name: null,
      edited_by_email: null,
    },
    qr: { code: 'K7Q2M9X4TB', issuedAt: new Date('2026-12-17T01:00:00.000Z') },
  };

  const response = await request(app)
    .get('/admin/booths/23/qr.pdf')
    .set('Cookie', cookie)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    })
    .expect(200);

  expect(response.headers['content-type']).toBe('application/pdf');
  expect(response.headers['content-disposition']).toBe('attachment; filename="booth-23-qr.pdf"');
  expect(
    Buffer.from(response.body as Buffer)
      .subarray(0, 5)
      .toString(),
  ).toBe('%PDF-');
});

it('returns 404 when the booth has no QR to print', async () => {
  state.booth = { row: { ...(state.booth?.row as object) }, qr: null };
  // QR 이 없는 부스 — 부스는 있지만 활성 QR 이 없어요.
  state.booth = {
    row: {
      id: 23,
      name: '2-3 타코야끼',
      class_id: 8,
      class_grade: 2,
      class_no: 3,
      category: '간식',
      type: 'normal',
      manual_status: 'open',
      ordering_paused: 0,
      description: '',
      image_url: null,
      open_time: '10:00',
      close_time: '15:00',
      open_time_seconds: '10:00:00',
      close_time_seconds: '15:00:00',
      min_price: null,
      menu_count: 0,
      floor_id: null,
      building_name: null,
      floor_level: null,
      zone_name: null,
      floor_label: null,
      location_x: null,
      location_y: null,
      booth_code: '230002',
      hidden: 1,
      featured_order: null,
      paused_at: null,
      staff_count: 0,
      edited_at: new Date('2026-12-17T01:00:00.000Z'),
      edited_by_admin_id: null,
      edited_by_name: null,
      edited_by_email: null,
    },
    qr: null,
  };

  const response = await request(app)
    .get('/admin/booths/23/qr.pdf')
    .set('Cookie', cookie)
    .expect(404);

  expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
});
