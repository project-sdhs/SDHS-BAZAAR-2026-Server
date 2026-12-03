import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { BoothSummary, PopularBooth } from '../src/models/booth.model.js';

const fakeRepository = vi.hoisted(() => ({
  findAll: vi.fn<() => Promise<BoothSummary[]>>(() => Promise.resolve([])),
  findFeatured: vi.fn<() => Promise<BoothSummary[]>>(() => Promise.resolve([])),
  findPopularToday: vi.fn<() => Promise<PopularBooth[]>>(() => Promise.resolve([])),
}));

const fakeCache = vi.hoisted(() => ({
  getCache: vi.fn(),
  setCache: vi.fn(),
}));

const fakeSettings = vi.hoisted(() => ({
  getPublicSettings: vi.fn(),
}));

vi.mock('../src/repositories/booth.repository.js', () => fakeRepository);
vi.mock('../src/db/cache.js', () => fakeCache);
vi.mock('../src/services/public-settings.service.js', () => fakeSettings);

const app = createApp();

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
  beforeEach(() => {
    fakeRepository.findAll.mockReset().mockResolvedValue([]);
    fakeRepository.findFeatured.mockReset().mockResolvedValue([]);
    fakeRepository.findPopularToday.mockReset().mockResolvedValue([]);
    fakeCache.getCache.mockReset().mockResolvedValue(null);
    fakeCache.setCache.mockReset().mockResolvedValue(undefined);
    fakeSettings.getPublicSettings.mockReset().mockResolvedValue({ appOpen: true });
  });

  it('기본 목록을 grade 정렬로 조회하고 items 배열로 응답한다', async () => {
    fakeRepository.findAll.mockResolvedValue([sampleBooth]);

    const response = await request(app).get('/booths');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ items: [sampleBooth] });
    expect(fakeRepository.findAll).toHaveBeenCalledWith({ sort: 'grade' });
  });

  it('학년·유형·정렬·검색 query를 검증해 전달한다', async () => {
    const response = await request(app).get(
      '/booths?grade=2&type=normal&status=open&sort=popular&q=%20디저트%20',
    );

    expect(response.status).toBe(200);
    expect(fakeRepository.findAll).toHaveBeenCalledWith({
      grade: 2,
      type: 'normal',
      status: 'open',
      sort: 'popular',
      q: '디저트',
    });
  });

  it('허용 범위 밖의 query는 400 VALIDATION_FAILED', async () => {
    for (const query of [
      '?grade=4',
      '?type=unknown',
      '?status=unknown',
      '?sort=price',
      `?q=${'가'.repeat(101)}`,
    ]) {
      const response = await request(app).get(`/booths${query}`);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    }

    expect(fakeRepository.findAll).not.toHaveBeenCalled();
  });

  it('추천 목록은 별도 조회하고 앱 비공개 상태에서는 503을 반환한다', async () => {
    fakeRepository.findFeatured.mockResolvedValue([sampleBooth]);

    const featured = await request(app).get('/booths/featured');
    expect(featured.status).toBe(200);
    expect(featured.body).toEqual({ items: [sampleBooth] });
    expect(fakeRepository.findFeatured).toHaveBeenCalledOnce();

    fakeSettings.getPublicSettings.mockResolvedValue({ appOpen: false });
    const closed = await request(app).get('/booths');
    expect(closed.status).toBe(503);
    expect(closed.body).toMatchObject({ code: 'APP_NOT_OPEN' });
  });

  it('인기 부스 목록은 기준 시각과 순위를 포함한다', async () => {
    fakeRepository.findPopularToday.mockResolvedValue([
      {
        boothId: 23,
        name: '타코야끼',
        locationLabel: '신관 2층 복도',
        minPrice: 200,
        paymentCount: 97,
        status: 'open',
        imageUrl: '/files/booths/23/cover.webp',
      },
    ]);

    const response = await request(app).get('/booths/popular');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      baseTime: expect.any(String) as string,
      items: [
        {
          rank: 1,
          boothId: 23,
          paymentCount: 97,
        },
      ],
    });
    expect(fakeCache.setCache).toHaveBeenCalledWith(
      expect.stringMatching(/^booths:popular:\d{4}-\d{2}-\d{2}$/),
      expect.objectContaining({ items: [expect.objectContaining({ rank: 1 })] }),
      60,
    );
  });
});
