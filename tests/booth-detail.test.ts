import express from 'express';
import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { errorHandler } from '../src/middlewares/error-handler.js';
import { notFound } from '../src/middlewares/not-found.js';
import type { BoothDetail, BoothMenu } from '../src/models/booth-detail.model.js';
import type { User } from '../src/models/user.model.js';
import { boothDetailRouter } from '../src/routes/booth-detail.routes.js';

// CI 에는 MySQL 이 없어서 부스 저장소 · 회원 저장소(app-auth) · 공개 설정을 가짜로 바꿔요.
const fakeBoothDetail = vi.hoisted(() => ({
  findDetailById: vi.fn(),
  findVisibleBoothId: vi.fn(),
  findMenus: vi.fn(),
}));
const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakePublicSettings = vi.hoisted(() => ({ getPublicSettings: vi.fn() }));

vi.mock('../src/repositories/booth-detail.repository.js', () => fakeBoothDetail);
vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/services/public-settings.service.js', () => fakePublicSettings);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';
const OTHER_SECRET = 'other-secret-0123456789-abcdefghijklmno';

function user(overrides: Partial<User> = {}): User {
  return {
    id: 1042,
    authProvider: 'google',
    authSubject: 'google-sub-1042',
    email: 'jaewon@sdh.hs.kr',
    googleHostedDomain: 'sdh.hs.kr',
    name: '이재원',
    schoolMemberId: 7,
    verifiedAt: '2026-10-20T01:30:00.000Z',
    verifiedByUserId: null,
    verifiedByAdminId: null,
    depositCode: '2205',
    creditBalance: 3000,
    lastLoginAt: null,
    createdAt: '2026-10-20T01:30:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function boothDetail(overrides: Partial<BoothDetail> = {}): BoothDetail {
  return {
    id: 23,
    name: '2-3 타코야끼',
    class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
    category: '간식',
    type: 'normal',
    status: 'open',
    location: {
      floorId: 12,
      building: '신관',
      floor: 2,
      zone: '복도',
      label: '신관 2층 복도',
      x: 0.42,
      y: 0.31,
    },
    openTime: '10:00',
    closeTime: '15:00',
    minPrice: 200,
    menuCount: 5,
    imageUrl: '/files/booths/23/cover-8f3a1c.webp',
    description: '신관 2층 복도에서 갓 구운 **타코야끼**를 팔아요.',
    staff: [
      { name: '이재원', role: 'class_leader', className: '2학년 3반' },
      { name: '박도현', role: 'cashier', className: null },
    ],
    ...overrides,
  };
}

function boothMenu(overrides: Partial<BoothMenu> = {}): BoothMenu {
  return {
    id: 301,
    name: '타코야끼 8알',
    description: '소스 3종 중 선택',
    price: 3000,
    onSale: true,
    sortOrder: 1,
    imageUrl: '/files/menus/301-4c1d.webp',
    ...overrides,
  };
}

/** 테스트용 Access 토큰 (실제 발급은 /auth/social · /auth/refresh) */
function signToken({
  sub = '1042',
  secret = SECRET,
  expiresAt = '30m',
}: {
  sub?: string;
  secret?: string;
  expiresAt?: string | number;
} = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(secret));
}

const anyString = expect.any(String) as string;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);

  fakeUsers.findById.mockResolvedValue(user());
  fakeBoothDetail.findDetailById.mockResolvedValue(boothDetail());
  fakeBoothDetail.findVisibleBoothId.mockResolvedValue(23);
  fakeBoothDetail.findMenus.mockResolvedValue([boothMenu()]);
  fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('GET /booths/{id}', () => {
  it('부스 상세를 API 문서의 필드로 돌려준다', async () => {
    const token = await signToken();

    const res = await request(app).get('/booths/23').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
    expect(res.body).toEqual(boothDetail());
    expect(Object.keys(res.body as object)).toEqual(Object.keys(boothDetail()));
    expect(fakeBoothDetail.findDetailById).toHaveBeenCalledWith(23);
  });

  it('토큰이 없거나 틀리면 401 UNAUTHORIZED', async () => {
    const noHeader = await request(app).get('/booths/23');
    expect(noHeader.status).toBe(401);
    expect(noHeader.body).toMatchObject({ code: 'UNAUTHORIZED', requestId: anyString });

    const wrongSecret = await request(app)
      .get('/booths/23')
      .set('Authorization', `Bearer ${await signToken({ secret: OTHER_SECRET })}`);
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body).toMatchObject({ code: 'UNAUTHORIZED' });

    expect(fakeBoothDetail.findDetailById).not.toHaveBeenCalled();
  });

  it('없는 부스 · 숨김 부스 · 삭제 부스면 404 NOT_FOUND', async () => {
    fakeBoothDetail.findDetailById.mockResolvedValue(null);

    const res = await request(app)
      .get('/booths/999')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND', requestId: anyString });
    expect(fakeBoothDetail.findDetailById).toHaveBeenCalledWith(999);
  });

  it.each(['abc', '0', '-1', '1.5', '23abc', '99999999999999999999'])(
    '부스 id 가 양의 정수가 아니면(%s) DB 를 보지 않고 404 NOT_FOUND',
    async (id) => {
      const res = await request(app)
        .get(`/booths/${id}`)
        .set('Authorization', `Bearer ${await signToken()}`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
      expect(fakeBoothDetail.findDetailById).not.toHaveBeenCalled();
    },
  );

  it('숫자가 아닌 id 는 다음 라우터로 넘겨서, 뒤에 붙은 고정 경로 라우터가 처리한다', async () => {
    const fixedPathRouter = express.Router();
    fixedPathRouter.get('/featured', (_req, res) => {
      res.json({ items: [] });
    });

    const layered = express();
    layered.use('/booths', boothDetailRouter);
    layered.use('/booths', fixedPathRouter);
    layered.use(notFound);
    layered.use(errorHandler);

    const res = await request(layered)
      .get('/booths/featured')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [] });
    // 부스 상세로는 가지 않아요.
    expect(fakeBoothDetail.findDetailById).not.toHaveBeenCalled();
  });

  it('숫자가 아닌 id 를 받는 라우터가 뒤에 없으면 공통 404 NOT_FOUND', async () => {
    const res = await request(app)
      .get('/booths/unknown-path')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('토큰이 없으면 숫자가 아닌 id 도 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/booths/abc');

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeBoothDetail.findDetailById).not.toHaveBeenCalled();
  });

  it('앱이 공개되지 않았으면 503 APP_NOT_OPEN', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: false });

    const res = await request(app)
      .get('/booths/23')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(fakeBoothDetail.findDetailById).not.toHaveBeenCalled();
  });
});

describe('GET /booths/{id}/menus', () => {
  it('메뉴를 표시 순서대로 돌려주고, 판매 상태를 boolean 으로 쓴다', async () => {
    fakeBoothDetail.findMenus.mockResolvedValue([
      boothMenu(),
      boothMenu({
        id: 304,
        name: '라무네',
        description: null,
        price: 2000,
        onSale: false,
        sortOrder: 4,
        imageUrl: null,
      }),
    ]);

    const res = await request(app)
      .get('/booths/23/menus')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [
        boothMenu(),
        boothMenu({
          id: 304,
          name: '라무네',
          description: null,
          price: 2000,
          onSale: false,
          sortOrder: 4,
          imageUrl: null,
        }),
      ],
    });
    expect(fakeBoothDetail.findVisibleBoothId).toHaveBeenCalledWith(23);
    // onSale 을 안 보내면 판매 여부와 관계없이 모두 달라고 해요.
    expect(fakeBoothDetail.findMenus).toHaveBeenCalledWith(23, undefined);
  });

  it('onSale=true 면 판매 중인 메뉴만 달라고 한다', async () => {
    const res = await request(app)
      .get('/booths/23/menus?onSale=true')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(fakeBoothDetail.findMenus).toHaveBeenCalledWith(23, true);
  });

  it('onSale=false 면 판매하지 않는 메뉴만 달라고 한다', async () => {
    await request(app)
      .get('/booths/23/menus?onSale=false')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(fakeBoothDetail.findMenus).toHaveBeenCalledWith(23, false);
  });

  it.each(['onSale=1', 'onSale=yes', 'onSale='])(
    'onSale 값이 true · false 가 아니면(%s) 400 VALIDATION_FAILED',
    async (queryString) => {
      const res = await request(app)
        .get(`/booths/23/menus?${queryString}`)
        .set('Authorization', `Bearer ${await signToken()}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        fields: { onSale: anyString },
      });
      expect(fakeBoothDetail.findMenus).not.toHaveBeenCalled();
    },
  );

  it('없는 부스 · 숨김 부스면 404 NOT_FOUND 이고 메뉴는 조회하지 않는다', async () => {
    fakeBoothDetail.findVisibleBoothId.mockResolvedValue(null);

    const res = await request(app)
      .get('/booths/23/menus')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(fakeBoothDetail.findMenus).not.toHaveBeenCalled();
  });

  it('토큰이 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/booths/23/menus');

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeBoothDetail.findVisibleBoothId).not.toHaveBeenCalled();
  });
});
