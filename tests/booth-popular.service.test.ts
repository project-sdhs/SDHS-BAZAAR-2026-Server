import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PopularBooth } from '../src/models/booth.model.js';
import { getPopularBooths } from '../src/services/booth-popular.service.js';

const fakeCache = vi.hoisted(() => ({
  getCache: vi.fn(),
  setCache: vi.fn(),
}));

const fakeRepository = vi.hoisted(() => ({
  findPopularToday: vi.fn<() => Promise<PopularBooth[]>>(() => Promise.resolve([])),
}));

const fakeLogger = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock('../src/db/cache.js', () => fakeCache);
vi.mock('../src/repositories/booth.repository.js', () => fakeRepository);
vi.mock('../src/config/logger.js', () => ({ logger: fakeLogger }));

describe('인기 부스 서비스', () => {
  beforeEach(() => {
    fakeCache.getCache.mockReset().mockResolvedValue(null);
    fakeCache.setCache.mockReset().mockResolvedValue(undefined);
    fakeRepository.findPopularToday.mockReset().mockResolvedValue([]);
    fakeLogger.warn.mockReset();
  });

  it('한국 날짜 기준 캐시 미스면 기준 시각·순위를 만들고 60초 저장한다', async () => {
    const booths: PopularBooth[] = [
      {
        boothId: 23,
        name: '타코야끼',
        locationLabel: '신관 2층 복도',
        minPrice: 200,
        paymentCount: 97,
        status: 'open',
        imageUrl: null,
      },
    ];
    fakeRepository.findPopularToday.mockResolvedValue(booths);

    const now = new Date('2026-11-29T15:00:00.000Z');
    const result = await getPopularBooths(now);

    expect(fakeCache.getCache).toHaveBeenCalledWith('booths:popular:2026-11-30');
    expect(fakeRepository.findPopularToday).toHaveBeenCalledWith('2026-11-30');
    expect(result).toEqual({
      baseTime: '2026-11-29T15:00:00.000Z',
      items: [{ rank: 1, ...booths[0] }],
    });
    expect(fakeCache.setCache).toHaveBeenCalledWith('booths:popular:2026-11-30', result, 60);
  });

  it('캐시 적중 시 저장소를 조회하지 않는다', async () => {
    const cached = {
      baseTime: '2026-11-29T15:00:00.000Z',
      items: [],
    };
    fakeCache.getCache.mockResolvedValue(cached);

    await expect(getPopularBooths(new Date('2026-11-29T15:01:00.000Z'))).resolves.toBe(cached);

    expect(fakeRepository.findPopularToday).not.toHaveBeenCalled();
    expect(fakeCache.setCache).not.toHaveBeenCalled();
  });

  it('Redis 오류 시 경고를 남기고 DB 조회 결과로 응답한다', async () => {
    fakeCache.getCache.mockRejectedValue(new Error('Redis unavailable'));
    fakeCache.setCache.mockRejectedValue(new Error('Redis unavailable'));

    const result = await getPopularBooths(new Date('2026-11-29T15:00:00.000Z'));

    expect(result.items).toEqual([]);
    expect(fakeRepository.findPopularToday).toHaveBeenCalledOnce();
    expect(fakeLogger.warn).toHaveBeenCalledTimes(2);
  });
});
