import { getCache, setCache } from '../db/cache.js';
import {
  POPULAR_BOOTH_CACHE_TTL_SECONDS,
  POPULAR_BOOTH_LIMIT,
  type BoothPopularItem,
  type BoothPopularResponse,
} from '../models/booth-popular.model.js';
import * as boothPopularRepository from '../repositories/booth-popular.repository.js';
import { getSeoulDate } from './bazaar-operation.service.js';

/**
 * SRV-22: 인기 부스 상위 10 집계 서비스.
 *
 * - "오늘"은 한국 시간(Asia/Seoul) 날짜예요. 결제의 `business_date` 도 같은 기준이라
 *   그대로 비교해요. (SRV-13 바자회 운영 상태 판단과 같은 함수로 날짜를 구해요)
 * - 같은 날짜의 집계는 60초 동안 캐시에서 그대로 돌려줘요. 앱이 목록을 열 때마다
 *   부스별 결제 수를 다시 세지 않게 하려는 것이고, 응답의 `baseTime`(집계 기준 시각)을
 *   함께 보내서 앱이 "언제 기준"인지 보여 줄 수 있어요.
 * - Redis를 쓸 수 없어도 DB에서 바로 집계해서 200으로 답해요. (캐시는 빨라지기 위한 것)
 */

/** 날짜가 들어가서 자정이 지나면 새 키로 다시 집계해요. */
export const POPULAR_BOOTH_CACHE_KEY_PREFIX = 'booths:popular:';

export function popularBoothCacheKey(businessDate: string): string {
  return `${POPULAR_BOOTH_CACHE_KEY_PREFIX}${businessDate}`;
}

/** 오늘 완료된 결제가 많은 부스 상위 10개 (1위부터) */
export async function getPopularBooths(now: Date = new Date()): Promise<BoothPopularResponse> {
  const businessDate = getSeoulDate(now);
  const cacheKey = popularBoothCacheKey(businessDate);

  try {
    const cached = await getCache<BoothPopularResponse>(cacheKey);
    if (cached !== null) {
      return cached;
    }
  } catch {
    // Redis를 사용할 수 없어도 인기 부스는 DB에서 집계해요.
  }

  const rows = await boothPopularRepository.findPopularBooths(
    businessDate,
    POPULAR_BOOTH_LIMIT,
    now,
  );

  const result: BoothPopularResponse = {
    // 캐시에 담긴 값은 최대 60초 전 집계라서, 기준 시각도 그때 것을 그대로 보내요.
    baseTime: now.toISOString(),
    items: rows.map((row, index): BoothPopularItem => ({
      rank: index + 1,
      ...row,
    })),
  };

  try {
    await setCache(cacheKey, result, POPULAR_BOOTH_CACHE_TTL_SECONDS);
  } catch {
    // 캐시 저장 실패가 정상 응답을 막지 않아요.
  }

  return result;
}
