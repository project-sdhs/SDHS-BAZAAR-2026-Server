import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { BoothSummary } from '../src/models/booth-detail.model.js';
import type { ErrorResponse } from '../src/utils/http-error.js';

const fakeRepository = vi.hoisted(() => ({
  findAll: vi.fn<() => Promise<BoothSummary[]>>(() => Promise.resolve([])),
  findFeatured: vi.fn<() => Promise<BoothSummary[]>>(() => Promise.resolve([])),
}));

const fakeSettings = vi.hoisted(() => ({
  getPublicSettings: vi.fn(),
}));

vi.mock('../src/repositories/booth.repository.js', () => fakeRepository);
vi.mock('../src/services/public-settings.service.js', () => fakeSettings);

const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeBoards = vi.hoisted(() => ({ findByTokenHash: vi.fn(), touchLastSeen: vi.fn() }));
vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/board-device.repository.js', () => fakeBoards);

const app = createApp();
const secret = 'test-secret-0123456789-abcdefghijklmnop';
const boardAuthorization = 'Board ' + 'a'.repeat(43);
let authorization: string;

async function signToken(expires: string | number): Promise<string> {
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('1')
    .setExpirationTime(expires)
    .sign(new TextEncoder().encode(secret));
  return `Bearer ${token}`;
}

function get(path: string) {
  return request(app).get(path).set('Authorization', authorization);
}

const sampleBooth: BoothSummary = {
  id: 12,
  name: '디저트 부스',
  class: { id: 4, grade: 2, classNo: 3, name: '2학년 3반' },
  category: '간식',
  type: 'normal',
  status: 'open',
  location: {
    floorId: 2,
    building: '본관',
    floor: 1,
    zone: '로비',
    label: '본관 1층 로비',
    x: 0.25,
    y: 0.5,
  },
  openTime: '09:00',
  closeTime: '15:00',
  minPrice: 1000,
  menuCount: 3,
  imageUrl: '/uploads/booths/12.webp',
};

describe('부스 API', () => {
  beforeEach(async () => {
    vi.stubEnv('JWT_ACCESS_SECRET', secret);
    authorization = await signToken('5m');
    fakeUsers.findById.mockReset().mockResolvedValue({ id: 1 });
    fakeBoards.findByTokenHash.mockReset();
    fakeBoards.touchLastSeen.mockReset();
    fakeRepository.findAll.mockReset().mockResolvedValue([]);
    fakeRepository.findFeatured.mockReset().mockResolvedValue([]);
    fakeSettings.getPublicSettings.mockReset().mockResolvedValue({ appOpen: true });
  });

  afterEach(() => vi.unstubAllEnvs());

  it('기본 목록을 grade 정렬로 조회하고 items 배열로 응답한다', async () => {
    fakeRepository.findAll.mockResolvedValue([sampleBooth]);

    const response = await get('/booths');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ items: [sampleBooth] });
    expect(fakeRepository.findAll).toHaveBeenCalledWith({ sort: 'grade' });
  });

  it('학년·유형·정렬·검색 query를 검증해 전달한다', async () => {
    const response = await get(
      '/booths?grade=2&special=false&status=open&sort=popular&q=%20디저트%20',
    );

    expect(response.status).toBe(200);
    expect(fakeRepository.findAll).toHaveBeenCalledWith({
      grade: 2,
      special: false,
      status: 'open',
      sort: 'popular',
      q: '디저트',
    });
  });

  it('허용 범위 밖의 query는 400 VALIDATION_FAILED', async () => {
    for (const query of ['?grade=4', '?special=unknown', '?status=unknown', '?sort=price']) {
      const response = await get(`/booths${query}`);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    }

    expect(fakeRepository.findAll).not.toHaveBeenCalled();
  });

  it('special=true를 특별 부스 필터로 전달한다', async () => {
    expect((await get('/booths?special=true')).status).toBe(200);
    expect(fakeRepository.findAll).toHaveBeenCalledWith({ special: true, sort: 'grade' });
  });

  it.each(['', '  ', '가'.repeat(31)])('유효하지 않은 q(%j)는 fields.q를 반환한다', async (q) => {
    const response = await get(`/booths?q=${encodeURIComponent(q)}`);
    const body = response.body as ErrorResponse;
    expect(response.status).toBe(400);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.fields?.q).toBeTruthy();
    expect(fakeRepository.findAll).not.toHaveBeenCalled();
  });

  it.each(['가', '가'.repeat(30)])('trim 후 길이가 유효한 q(%j)를 허용한다', async (q) => {
    expect((await get(`/booths?q=${encodeURIComponent(` ${q} `)}`)).status).toBe(200);
    expect(fakeRepository.findAll).toHaveBeenCalledWith({ q, sort: 'grade' });
  });

  it('추천 목록은 별도 조회하고 앱 비공개 상태에서는 503을 반환한다', async () => {
    fakeRepository.findFeatured.mockResolvedValue([sampleBooth]);

    const featured = await get('/booths/featured');
    expect(featured.status).toBe(200);
    expect(featured.body).toEqual({ items: [sampleBooth] });
    expect(fakeRepository.findFeatured).toHaveBeenCalledOnce();

    fakeSettings.getPublicSettings.mockResolvedValue({ appOpen: false });
    const closed = await get('/booths');
    expect(closed.status).toBe(503);
    expect(closed.body).toMatchObject({ code: 'APP_NOT_OPEN' });
  });

  it.each(['/booths', '/booths/featured'])('%s는 앱과 메뉴판 토큰을 검증한다', async (path) => {
    const missing = await request(app).get(path);
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({ code: 'UNAUTHORIZED' });

    const expired = await request(app)
      .get(path)
      .set('Authorization', await signToken(1));
    expect(expired.status).toBe(401);
    expect(expired.body).toMatchObject({ code: 'TOKEN_EXPIRED' });

    fakeBoards.findByTokenHash.mockResolvedValue({ id: 1, boothId: 12, revokedAt: new Date() });
    const replaced = await request(app).get(path).set('Authorization', boardAuthorization);
    expect(replaced.status).toBe(401);
    expect(replaced.body).toMatchObject({ code: 'BOARD_REPLACED' });

    fakeBoards.findByTokenHash.mockResolvedValue({ id: 1, boothId: 12, revokedAt: null });
    const board = await request(app).get(path).set('Authorization', boardAuthorization);
    expect(board.status).toBe(200);
  });
});
