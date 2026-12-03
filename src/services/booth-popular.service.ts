import { getCache, setCache } from '../db/cache.js';
import { logger } from '../config/logger.js';
import type { PopularBoothsResponse } from '../models/booth.model.js';
import * as boothRepository from '../repositories/booth.repository.js';
import { getSeoulDate } from './bazaar-operation.service.js';

const CACHE_TTL_SECONDS = 60;
const CACHE_KEY_PREFIX = 'booths:popular:';

export async function getPopularBooths(now: Date = new Date()): Promise<PopularBoothsResponse> {
  const businessDate = getSeoulDate(now);
  const cacheKey = `${CACHE_KEY_PREFIX}${businessDate}`;

  try {
    const cached = await getCache<PopularBoothsResponse>(cacheKey);
    if (cached !== null) {
      return cached;
    }
  } catch (error) {
    logger.warn({ err: error }, '인기 부스 캐시 조회에 실패했습니다.');
  }

  const booths = await boothRepository.findPopularToday(businessDate);
  const result: PopularBoothsResponse = {
    baseTime: now.toISOString(),
    items: booths.map((booth, index) => ({ rank: index + 1, ...booth })),
  };

  try {
    await setCache(cacheKey, result, CACHE_TTL_SECONDS);
  } catch (error) {
    logger.warn({ err: error }, '인기 부스 캐시 저장에 실패했습니다.');
  }

  return result;
}
