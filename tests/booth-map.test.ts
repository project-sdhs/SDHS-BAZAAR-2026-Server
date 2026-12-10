import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { BoothLocationsResponse, BoothMapResponse } from '../src/models/booth-map.model.js';
import type { PublicSettingsData } from '../src/models/public-settings.model.js';
import type { User } from '../src/models/user.model.js';

const fakeMap = vi.hoisted(() => ({
  findMapMarkers: vi.fn(),
  findLocations: vi.fn(),
}));
const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeSettings = vi.hoisted(() => ({ findPublicSettings: vi.fn() }));

vi.mock('../src/repositories/booth-map.repository.js', () => fakeMap);
vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/public-settings.repository.js', () => fakeSettings);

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

function signToken(): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(activeUser.id))
    .setIssuedAt()
    .setExpirationTime('30m')
    .sign(new TextEncoder().encode(SECRET));
}

const mapResponse: BoothMapResponse = {
  floorId: 12,
  markers: [
    {
      boothId: 23,
      name: '2-3 타코야끼',
      category: '간식',
      status: 'open',
      floorId: 12,
      building: '신관',
      floor: 2,
      x: 0.42,
      y: 0.31,
      distanceM: 38,
      walkMinutes: 2,
    },
  ],
};

const locationsResponse: BoothLocationsResponse = {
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
  ],
};

beforeEach(() => {
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);
  vi.resetAllMocks();
  fakeUsers.findById.mockResolvedValue(activeUser);
  fakeSettings.findPublicSettings.mockResolvedValue(settingsData());
  fakeMap.findMapMarkers.mockResolvedValue(mapResponse);
  fakeMap.findLocations.mockResolvedValue(locationsResponse);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('GET /booths/map', () => {
  it('층과 사용자 좌표로 마커를 조회한다', async () => {
    const res = await request(app)
      .get('/booths/map?floorId=12&x=0.25&y=0.4')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(mapResponse);
    expect(fakeMap.findMapMarkers).toHaveBeenCalledWith(12, 0.25, 0.4, expect.any(Date));
  });

  it.each([
    '',
    '?floorId=0&x=0.2&y=0.3',
    '?floorId=12&x=-0.1&y=0.3',
    '?floorId=12&x=0.2&y=1.1',
    '?floorId=12&x=abc&y=0.3',
  ])('잘못된 쿼리(%s)는 400 VALIDATION_FAILED이고 조회하지 않는다', async (query) => {
    const res = await request(app)
      .get(`/booths/map${query}`)
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fakeMap.findMapMarkers).not.toHaveBeenCalled();
  });

  it('토큰이 없으면 401 UNAUTHORIZED이고 조회하지 않는다', async () => {
    const res = await request(app).get('/booths/map?floorId=12&x=0.2&y=0.3');

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeMap.findMapMarkers).not.toHaveBeenCalled();
  });

  it('앱이 공개되지 않았으면 503 APP_NOT_OPEN이고 조회하지 않는다', async () => {
    fakeSettings.findPublicSettings.mockResolvedValue(settingsData({ appOpen: false }));

    const res = await request(app)
      .get('/booths/map?floorId=12&x=0.2&y=0.3')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(fakeMap.findMapMarkers).not.toHaveBeenCalled();
  });
});

describe('GET /booths/locations', () => {
  it('건물 · 층 · 구역 목록을 반환한다', async () => {
    const res = await request(app)
      .get('/booths/locations')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(locationsResponse);
    expect(fakeMap.findLocations).toHaveBeenCalledOnce();
  });

  it('앱이 공개되지 않았으면 503 APP_NOT_OPEN이고 조회하지 않는다', async () => {
    fakeSettings.findPublicSettings.mockResolvedValue(settingsData({ appOpen: false }));

    const res = await request(app)
      .get('/booths/locations')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(fakeMap.findLocations).not.toHaveBeenCalled();
  });
});
