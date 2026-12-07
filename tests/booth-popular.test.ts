import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { BoothPopularItem, BoothPopularResponse } from '../src/models/booth-popular.model.js';
import type { PublicSettingsData } from '../src/models/public-settings.model.js';
import type { User } from '../src/models/user.model.js';
import {
  getPopularBooths,
  POPULAR_BOOTH_CACHE_KEY_PREFIX,
  popularBoothCacheKey,
} from '../src/services/booth-popular.service.js';

// CI에는 MySQL · Redis가 없어서, 저장소와 캐시를 가짜로 바꿔서 테스트해요.
const fakePopular = vi.hoisted(() => ({ findPopularBooths: vi.fn() }));
const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeSettings = vi.hoisted(() => ({ findPublicSettings: vi.fn() }));
const fakeCache = vi.hoisted(() => ({
  getCache: vi.fn(),
  setCache: vi.fn(),
  deleteCache: vi.fn(),
}));
vi.mock('../src/repositories/booth-popular.repository.js', () => fakePopular);
vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/public-settings.repository.js', () => fakeSettings);
vi.mock('../src/db/cache.js', () => fakeCache);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';

const activeUser: User = {
  id: 1042,
  authProvider: 'google',
  authSubject: 'google-sub-1042',
  email: 'student@example.com',
  googleHostedDomain: null,
  name: '테스트 학생',
  schoolMemberId: null,
  verifiedAt: null,
  verifiedByUserId: null,
  verifiedByAdminId: null,
  depositCode: null,
  creditBalance: 0,
  lastLoginAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  deletedAt: null,
};

function settingsData(overrides: Partial<PublicSettingsData> = {}): PublicSettingsData {
  return {
    appOpen: true,
    eventName: '테스트 바자회',
    eventStartDate: '2028-01-01',
    eventEndDate: '2028-01-02',
    depositAccount: null,
    depositorNameRule: '{studentNo} {name}',
    depositorNameRuleWithCode: '{depositCode} {name}',
    chargeMin: 2000,
    chargeMax: null,
    balanceLimit: null,
    ...overrides,
  };
}

function signToken(sub = String(activeUser.id)): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('30m')
    .sign(new TextEncoder().encode(SECRET));
}

/** 저장소가 돌려주는 모양 (순위는 서비스가 매겨요) */
function popularRow(
  overrides: Partial<Omit<BoothPopularItem, 'rank'>> = {},
): Omit<BoothPopularItem, 'rank'> {
  return {
    boothId: 7,
    name: '3-1 로제떡볶이',
    locationLabel: '본관 1층 로비',
    minPrice: 1500,
    paymentCount: 128,
    status: 'open',
    imageUrl: '/files/booths/7/cover-2b9d4e.webp',
    ...overrides,
  };
}

const anyString = expect.any(String) as string;

/** supertest 의 res.body 는 any 라서, 응답 모양을 붙여서 읽어요. */
function popularBody(res: request.Response): BoothPopularResponse {
  return res.body as BoothPopularResponse;
}

describe('GET /booths/popular', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_ACCESS_SECRET', SECRET);
    vi.resetAllMocks();

    fakeUsers.findById.mockImplementation((id: number) =>
      Promise.resolve(id === activeUser.id ? activeUser : null),
    );
    fakeSettings.findPublicSettings.mockResolvedValue(settingsData());
    fakePopular.findPopularBooths.mockResolvedValue([
      popularRow(),
      popularRow({ boothId: 23, name: '2-3 타코야끼', paymentCount: 97, minPrice: 200 }),
    ]);
    // 공개 설정(10초 캐시)과 인기 부스(60초 캐시)가 같은 캐시 함수를 써요.
    fakeCache.getCache.mockResolvedValue(null);
    fakeCache.setCache.mockResolvedValue(undefined);
    fakeCache.deleteCache.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it('인증 토큰이 없으면 401 UNAUTHORIZED 이고 집계하지 않는다', async () => {
    const res = await request(app).get('/booths/popular');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'UNAUTHORIZED', message: anyString, requestId: anyString });
    expect(fakePopular.findPopularBooths).not.toHaveBeenCalled();
  });

  it('탈퇴했거나 없는 계정의 토큰이면 401 UNAUTHORIZED', async () => {
    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken('2000')}`);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakePopular.findPopularBooths).not.toHaveBeenCalled();
  });

  it('앱이 아직 공개되지 않았으면 503 APP_NOT_OPEN 이고 집계하지 않는다', async () => {
    fakeSettings.findPublicSettings.mockResolvedValue(settingsData({ appOpen: false }));

    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(fakePopular.findPopularBooths).not.toHaveBeenCalled();
  });

  it('공식 명세의 필드로 1위부터 순위를 매겨 반환한다', async () => {
    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
    expect(res.body).toEqual({
      baseTime: anyString,
      items: [
        {
          rank: 1,
          boothId: 7,
          name: '3-1 로제떡볶이',
          locationLabel: '본관 1층 로비',
          minPrice: 1500,
          paymentCount: 128,
          status: 'open',
          imageUrl: '/files/booths/7/cover-2b9d4e.webp',
        },
        {
          rank: 2,
          boothId: 23,
          name: '2-3 타코야끼',
          locationLabel: '본관 1층 로비',
          minPrice: 200,
          paymentCount: 97,
          status: 'open',
          imageUrl: '/files/booths/7/cover-2b9d4e.webp',
        },
      ],
    });
    expect(Date.parse(popularBody(res).baseTime)).not.toBeNaN();
  });

  it('위치가 없는 부스의 locationLabel 과 메뉴가 없는 부스의 minPrice 는 null 이다', async () => {
    fakePopular.findPopularBooths.mockResolvedValue([
      popularRow({ locationLabel: null, minPrice: null, imageUrl: null }),
    ]);

    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(popularBody(res).items).toEqual([
      expect.objectContaining({ rank: 1, locationLabel: null, minPrice: null, imageUrl: null }),
    ]);
  });

  it('오늘 완료된 결제가 하나도 없으면 빈 목록과 기준 시각을 반환한다', async () => {
    fakePopular.findPopularBooths.mockResolvedValue([]);

    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(popularBody(res).items).toEqual([]);
    expect(Date.parse(popularBody(res).baseTime)).not.toBeNaN();
  });

  it('오늘(한국 날짜) 기준으로 상위 10개를 집계해요', async () => {
    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(fakePopular.findPopularBooths).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      10,
      expect.any(Date),
    );
  });

  it('집계 결과를 한국 날짜 키로 60초 캐시에 담는다', async () => {
    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    const [businessDate] = fakePopular.findPopularBooths.mock.calls[0] as [string, number];

    // 공개 설정(10초) 캐시도 같은 함수를 쓰므로, 인기 부스 키로 60초에 저장한 호출을 찾아요.
    expect(fakeCache.setCache).toHaveBeenCalledWith(
      `${POPULAR_BOOTH_CACHE_KEY_PREFIX}${businessDate}`,
      res.body,
      60,
    );
  });

  it('캐시에 같은 날짜의 집계가 있으면 그대로 반환하고 다시 집계하지 않는다', async () => {
    const cached: BoothPopularResponse = {
      baseTime: '2026-10-23T03:10:00.000Z',
      items: [
        {
          rank: 1,
          boothId: 7,
          name: '3-1 로제떡볶이',
          locationLabel: '본관 1층 로비',
          minPrice: 1500,
          paymentCount: 128,
          status: 'open',
          imageUrl: null,
        },
      ],
    };
    fakeCache.getCache.mockImplementation((key: string) =>
      Promise.resolve(key.startsWith(POPULAR_BOOTH_CACHE_KEY_PREFIX) ? cached : null),
    );

    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(cached);
    expect(fakePopular.findPopularBooths).not.toHaveBeenCalled();
    expect(fakeCache.setCache).not.toHaveBeenCalledWith(
      expect.stringContaining(POPULAR_BOOTH_CACHE_KEY_PREFIX),
      expect.anything(),
      expect.anything(),
    );
  });

  it('Redis 조회가 실패해도 DB에서 집계해 200으로 답한다', async () => {
    fakeCache.getCache.mockRejectedValue(new Error('Redis unavailable'));

    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(popularBody(res).items).toHaveLength(2);
    expect(fakePopular.findPopularBooths).toHaveBeenCalledOnce();
  });

  it('Redis 저장이 실패해도 집계 결과를 그대로 돌려준다', async () => {
    fakeCache.setCache.mockRejectedValue(new Error('Redis unavailable'));

    const res = await request(app)
      .get('/booths/popular')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(popularBody(res).items).toHaveLength(2);
  });
});

describe('getPopularBooths 기준 시각 · 날짜 경계', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fakePopular.findPopularBooths.mockResolvedValue([]);
    fakeCache.getCache.mockResolvedValue(null);
    fakeCache.setCache.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('한국 시간 자정이 지나면 다음 날짜로 집계하고 기준 시각도 그 시각이다', async () => {
    // 2026-12-06T15:00:00Z = 한국 시간 2026-12-07 00:00
    const result = await getPopularBooths(new Date('2026-12-06T15:00:00.000Z'));

    expect(result.baseTime).toBe('2026-12-06T15:00:00.000Z');
    expect(fakePopular.findPopularBooths).toHaveBeenCalledExactlyOnceWith(
      '2026-12-07',
      10,
      new Date('2026-12-06T15:00:00.000Z'),
    );
    expect(fakeCache.setCache).toHaveBeenCalledExactlyOnceWith(
      popularBoothCacheKey('2026-12-07'),
      result,
      60,
    );
  });

  it('한국 시간 자정 1초 전은 아직 그날 날짜로 집계한다', async () => {
    await getPopularBooths(new Date('2026-12-06T14:59:59.000Z'));

    expect(fakePopular.findPopularBooths).toHaveBeenCalledExactlyOnceWith(
      '2026-12-06',
      10,
      new Date('2026-12-06T14:59:59.000Z'),
    );
  });
});
