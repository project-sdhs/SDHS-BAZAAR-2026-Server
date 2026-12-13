import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type {
  BoothMapFloor,
  BoothMapMarkerSource,
  BoothLocations,
} from '../src/models/booth-map.model.js';
import type { User } from '../src/models/user.model.js';
import {
  SECONDS_PER_FLOOR,
  WALKING_METERS_PER_SECOND,
  distanceInMeters,
  walkMinutes,
} from '../src/services/booth-map.service.js';

// CI 에는 MySQL 이 없어서 지도 저장소 · 회원 저장소(app-auth) · 관리자 세션 · 공개 설정을 가짜로 바꿔요.
const fakeBoothMap = vi.hoisted(() => ({
  findFloor: vi.fn(),
  findMarkers: vi.fn(),
  findLocations: vi.fn(),
}));
const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakePublicSettings = vi.hoisted(() => ({ getPublicSettings: vi.fn() }));
const fakeAdminSessions = vi.hoisted(() => ({
  ADMIN_SESSION_TTL_SECONDS: 12 * 60 * 60,
  getAdminSession: vi.fn(),
  deleteAdminSession: vi.fn(),
}));
const fakeAdminAccounts = vi.hoisted(() => ({ findById: vi.fn() }));

vi.mock('../src/repositories/booth-map.repository.js', () => fakeBoothMap);
vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/services/public-settings.service.js', () => fakePublicSettings);
vi.mock('../src/db/admin-session.js', () => fakeAdminSessions);
vi.mock('../src/repositories/admin-account.repository.js', () => fakeAdminAccounts);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';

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

/** 신관 2층 (80m × 24m) */
const FLOOR: BoothMapFloor = { floorId: 12, level: 2, widthM: 80, heightM: 24 };

function marker(overrides: Partial<BoothMapMarkerSource> = {}): BoothMapMarkerSource {
  return {
    boothId: 23,
    name: '2-3 타코야끼',
    category: '간식',
    type: 'normal',
    status: 'open',
    grade: 2,
    floorId: 12,
    building: '신관',
    floor: 2,
    x: 0.42,
    y: 0.31,
    floorWidthM: 80,
    floorHeightM: 24,
    ...overrides,
  };
}

/** 응답 마커 (저장소가 준 층 크기는 빠지고 거리 · 도보 시간이 붙어요) */
const locations: BoothLocations = {
  buildings: [
    {
      name: '본관',
      floors: [
        {
          id: 1,
          level: 1,
          label: '본관 1층',
          mapImageUrl: '/files/maps/main-1f.webp',
          widthM: 80,
          heightM: 24,
          zones: [
            { id: 3, name: '로비' },
            { id: 4, name: '복도' },
          ],
        },
      ],
    },
    {
      name: '신관',
      floors: [
        {
          id: 12,
          level: 2,
          label: '신관 2층',
          mapImageUrl: '/files/maps/new-2f.webp',
          widthM: 80,
          heightM: 24,
          zones: [{ id: 7, name: '복도' }],
        },
      ],
    },
  ],
};

const SESSION_ID = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f'; // 43자
const SESSION_COOKIE = `sid=${SESSION_ID}`;

const admin: AdminAccount = {
  id: 7,
  email: 'jaewon@example.com',
  name: '이재원',
  role: 'admin',
  scopeAll: true,
  canReviewPayments: true,
  canReviewCharges: true,
  userId: 1042,
  disabledAt: null,
  lastLoginAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  deletedAt: null,
};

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
  fakeBoothMap.findFloor.mockImplementation((floorId: number) =>
    Promise.resolve(floorId === FLOOR.floorId ? FLOOR : null),
  );
  fakeBoothMap.findMarkers.mockResolvedValue([marker()]);
  fakeBoothMap.findLocations.mockResolvedValue(locations);
  fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: true });
  fakeAdminSessions.getAdminSession.mockImplementation((id: string) =>
    Promise.resolve(
      id === SESSION_ID
        ? {
            adminAccountId: admin.id,
            csrfToken: 'csrf-token',
            createdAt: '2026-11-23T00:00:00.000Z',
          }
        : null,
    ),
  );
  fakeAdminSessions.deleteAdminSession.mockResolvedValue(true);
  fakeAdminAccounts.findById.mockImplementation((id: number) =>
    Promise.resolve(id === admin.id ? admin : null),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('지도 거리 계산', () => {
  it('비율 좌표를 층의 실제 크기로 미터로 바꿔 잰다', () => {
    // 가로 0.5 × 80m = 40m, 세로 0.5 × 24m = 12m → √(40² + 12²)
    expect(distanceInMeters({ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, FLOOR)).toBeCloseTo(
      Math.hypot(40, 12),
    );
    expect(distanceInMeters({ x: 0.42, y: 0.31 }, { x: 0.42, y: 0.31 }, FLOOR)).toBe(0);
  });

  it('도보 시간은 거리 ÷ 1.2m/s + 층 차이 × 30초를 분 단위로 올림한다', () => {
    expect(WALKING_METERS_PER_SECOND).toBe(1.2);
    expect(SECONDS_PER_FLOOR).toBe(30);

    // 같은 층
    expect(walkMinutes(0)).toBe(0);
    expect(walkMinutes(1)).toBe(1);
    expect(walkMinutes(72)).toBe(1); // 72 ÷ 1.2 = 60초
    expect(walkMinutes(73)).toBe(2); // 60.83초
    expect(walkMinutes(144)).toBe(2); // 120초

    // 층 차이 1 → +30초
    expect(walkMinutes(0, 1)).toBe(1); // 30초
    expect(walkMinutes(36, 1)).toBe(1); // 30 + 30 = 60초
    expect(walkMinutes(37, 1)).toBe(2); // 30.83 + 30 = 60.83초

    // 층 차이 2 → +60초
    expect(walkMinutes(0, 2)).toBe(1); // 60초
    expect(walkMinutes(0, 3)).toBe(2); // 90초
    expect(walkMinutes(72, 1)).toBe(2); // 60 + 30 = 90초
  });
});

describe('GET /booths/map', () => {
  it('층 마커를 거리 · 도보 시간과 함께 가까운 순서로 돌려준다', async () => {
    fakeBoothMap.findMarkers.mockResolvedValue([
      marker({ boothId: 23, name: '2-3 타코야끼', x: 0.9, y: 0.9, grade: 2 }),
      marker({
        boothId: 41,
        name: '학생회 포토부스',
        type: 'special',
        grade: null,
        x: 0.5,
        y: 0.5,
      }),
      marker({ boothId: 31, name: '3-1 로제떡볶이', x: 0.7, y: 0.5 }),
    ]);

    const res = await request(app)
      .get('/booths/map?floorId=12&x=0.5&y=0.5&myFloorId=12')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
    expect(res.body).toMatchObject({ floorId: 12 });
    expect((res.body as { markers: unknown[] }).markers).toEqual([
      {
        boothId: 41,
        name: '학생회 포토부스',
        category: '간식',
        type: 'special',
        status: 'open',
        grade: null,
        floorId: 12,
        building: '신관',
        floor: 2,
        x: 0.5,
        y: 0.5,
        distanceM: 0,
        // 같은 층 · 0m 면 0분이에요.
        walkMinutes: 0,
      },
      {
        boothId: 31,
        name: '3-1 로제떡볶이',
        category: '간식',
        type: 'normal',
        status: 'open',
        grade: 2,
        floorId: 12,
        building: '신관',
        floor: 2,
        x: 0.7,
        y: 0.5,
        distanceM: 16,
        walkMinutes: 1,
      },
      {
        boothId: 23,
        name: '2-3 타코야끼',
        category: '간식',
        type: 'normal',
        status: 'open',
        grade: 2,
        floorId: 12,
        building: '신관',
        floor: 2,
        x: 0.9,
        y: 0.9,
        distanceM: 33,
        walkMinutes: 1,
      },
    ]);
    expect(fakeBoothMap.findFloor).toHaveBeenCalledWith(12);
    expect(fakeBoothMap.findMarkers).toHaveBeenCalledWith(12, expect.any(Date));
  });

  it('다른 층 부스는 층 차이 × 30초를 더하고, 72m 경계는 1분이다', async () => {
    // 내 층은 신관 2층(2), 마커는 다른 층이거나 같은 층의 먼 부스예요.
    fakeBoothMap.findMarkers.mockResolvedValue([
      marker({
        boothId: 50,
        floorId: 13,
        floor: 3,
        x: 0.5,
        y: 0.5,
        floorWidthM: 40,
        floorHeightM: 20,
      }),
      marker({
        boothId: 51,
        floorId: 14,
        floor: 5,
        x: 0.5,
        y: 0.5,
        floorWidthM: 40,
        floorHeightM: 20,
      }),
      marker({ boothId: 52, x: 0.95, y: 0.5 }), // 0.45 × 80m = 36m
      marker({ boothId: 53, x: 0.5, y: 0.5 }), // 같은 자리
    ]);

    // 52번 부스를 기준 자리: x 0.5 → 0.95 면 36m, 30초예요.
    const res = await request(app)
      .get('/booths/map?floorId=12&x=0.5&y=0.5&myFloorId=12')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    const markers = (
      res.body as { markers: { boothId: number; distanceM: number; walkMinutes: number }[] }
    ).markers;

    expect(markers.map((item) => [item.boothId, item.distanceM, item.walkMinutes])).toEqual([
      [50, 0, 1], // 1층 차이 → 30초
      [51, 0, 2], // 3층 차이 → 90초
      [53, 0, 0], // 같은 층 · 0m
      [52, 36, 1], // 같은 층 36m → 30초
    ]);
  });

  it('자리를 안 보내면 거리 · 도보 시간이 null 이고 부스 id 순서다', async () => {
    fakeBoothMap.findMarkers.mockResolvedValue([
      marker({ boothId: 23 }),
      marker({ boothId: 31, name: '3-1 로제떡볶이' }),
    ]);

    const res = await request(app)
      .get('/booths/map?floorId=12')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    const markers = (
      res.body as {
        markers: { boothId: number; distanceM: unknown; walkMinutes: unknown }[];
      }
    ).markers;
    expect(markers.map((item) => item.boothId)).toEqual([23, 31]);
    expect(markers.map((item) => item.distanceM)).toEqual([null, null]);
    expect(markers.map((item) => item.walkMinutes)).toEqual([null, null]);
  });

  it('floorId 를 안 보내면 모든 층의 마커를 floorId: null 로 돌려준다', async () => {
    fakeBoothMap.findMarkers.mockResolvedValue([
      marker({ boothId: 23, floorId: 12, floor: 2 }),
      marker({ boothId: 41, floorId: 1, floor: 1, building: '본관', x: 0.2, y: 0.2 }),
    ]);

    const res = await request(app)
      .get('/booths/map')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ floorId: null });
    expect(
      (res.body as { markers: { boothId: number }[] }).markers.map((item) => item.boothId),
    ).toEqual([23, 41]);
    // 층을 고르지 않았으면 층 조회 없이 모든 층을 읽어요.
    expect(fakeBoothMap.findMarkers).toHaveBeenCalledWith(undefined, expect.any(Date));
    expect(fakeBoothMap.findFloor).not.toHaveBeenCalled();
  });

  it('없는 층 · 지운 층이면 404 가 아니라 빈 마커 목록이다', async () => {
    fakeBoothMap.findMarkers.mockResolvedValue([]);

    const res = await request(app)
      .get('/booths/map?floorId=999')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ floorId: 999, markers: [] });
  });

  it('내 위치의 층이 없으면 400 VALIDATION_FAILED (fields.myFloorId)', async () => {
    const res = await request(app)
      .get('/booths/map?floorId=12&x=0.5&y=0.5&myFloorId=999')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { myFloorId: '없는 층이에요.' },
      requestId: anyString,
    });
  });

  it.each([
    ['floorId 가 0 이면', '/booths/map?floorId=0', 'floorId'],
    ['floorId 가 음수면', '/booths/map?floorId=-3', 'floorId'],
    ['floorId 가 소수면', '/booths/map?floorId=1.5', 'floorId'],
    ['floorId 가 숫자가 아니면', '/booths/map?floorId=2f', 'floorId'],
    ['x 만 보내면', '/booths/map?floorId=12&x=0.5', 'x'],
    ['y 만 보내면', '/booths/map?floorId=12&y=0.5', 'x'],
    ['myFloorId 만 보내면', '/booths/map?floorId=12&myFloorId=12', 'x'],
    ['x · y 만 보내고 myFloorId 를 빼면', '/booths/map?floorId=12&x=0.5&y=0.5', 'x'],
    ['x · myFloorId 만 보내면', '/booths/map?floorId=12&x=0.5&myFloorId=12', 'x'],
    ['x 가 1 을 넘으면', '/booths/map?floorId=12&x=1.5&y=0.5&myFloorId=12', 'x'],
    ['y 가 음수면', '/booths/map?floorId=12&x=0.5&y=-0.1&myFloorId=12', 'y'],
    ['x 가 비어 있으면', '/booths/map?floorId=12&x=&y=0.5&myFloorId=12', 'x'],
    ['myFloorId 가 0 이면', '/booths/map?floorId=12&x=0.5&y=0.5&myFloorId=0', 'myFloorId'],
    ['myFloorId 가 숫자가 아니면', '/booths/map?floorId=12&x=0.5&y=0.5&myFloorId=bad', 'myFloorId'],
  ])('%s 400 VALIDATION_FAILED (%s)', async (_title, path, field) => {
    const res = await request(app)
      .get(path)
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { [field]: anyString },
      requestId: anyString,
    });
    expect(fakeBoothMap.findMarkers).not.toHaveBeenCalled();
  });

  it('토큰이 없거나 틀리면 401 UNAUTHORIZED', async () => {
    const noHeader = await request(app).get('/booths/map?floorId=12');
    expect(noHeader.status).toBe(401);
    expect(noHeader.body).toMatchObject({ code: 'UNAUTHORIZED', requestId: anyString });

    const wrongSecret = await request(app)
      .get('/booths/map?floorId=12')
      .set(
        'Authorization',
        `Bearer ${await signToken({ secret: 'other-secret-0123456789-abcdefg' })}`,
      );
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body).toMatchObject({ code: 'UNAUTHORIZED' });

    expect(fakeBoothMap.findMarkers).not.toHaveBeenCalled();
  });

  it('만료된 토큰이면 401 TOKEN_EXPIRED', async () => {
    const res = await request(app)
      .get('/booths/map?floorId=12')
      .set(
        'Authorization',
        `Bearer ${await signToken({ expiresAt: Math.floor(Date.now() / 1000) - 60 })}`,
      );

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'TOKEN_EXPIRED' });
  });

  it('앱이 공개되지 않았으면 503 APP_NOT_OPEN', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: false });

    const res = await request(app)
      .get('/booths/map?floorId=12')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(fakeBoothMap.findMarkers).not.toHaveBeenCalled();
  });
});

describe('GET /booths/locations', () => {
  it('앱 토큰으로 건물 · 층 · 구역을 API 문서의 모양으로 돌려준다', async () => {
    const res = await request(app)
      .get('/booths/locations')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(locations);
    expect(fakeBoothMap.findLocations).toHaveBeenCalledTimes(1);
  });

  it('백오피스 세션 쿠키로도 조회되고, 앱이 비공개여도 된다', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: false });

    const res = await request(app).get('/booths/locations').set('Cookie', SESSION_COOKIE);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(locations);
    expect(fakeAdminSessions.getAdminSession).toHaveBeenCalledWith(SESSION_ID);
    expect(fakeAdminAccounts.findById).toHaveBeenCalledWith(admin.id);
  });

  it('토큰도 세션도 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/booths/locations');

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeBoothMap.findLocations).not.toHaveBeenCalled();
  });

  it('만료 · 없는 백오피스 세션이면 401 UNAUTHORIZED', async () => {
    fakeAdminSessions.getAdminSession.mockResolvedValue(null);

    const res = await request(app).get('/booths/locations').set('Cookie', SESSION_COOKIE);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeBoothMap.findLocations).not.toHaveBeenCalled();
  });

  it('앱 토큰 요청은 앱이 비공개면 503 APP_NOT_OPEN', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: false });

    const res = await request(app)
      .get('/booths/locations')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(fakeBoothMap.findLocations).not.toHaveBeenCalled();
  });
});
