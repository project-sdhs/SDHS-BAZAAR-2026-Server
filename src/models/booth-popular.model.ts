/**
 * SRV-22: 인기 부스 상위 10 집계의 응답 모양.
 *
 * API 문서(`디지텍 바자회 API` → 인기 부스)의 응답 필드를 그대로 써요.
 *
 * - `baseTime` : 집계 기준 시각(UTC, ISO 8601). 60초 캐시에 담긴 값이라
 *   최대 60초 전에 집계한 시각일 수 있어요. 앱은 이 시각을 "언제 기준"으로 보여 줘요.
 * - `items`    : 오늘 완료된 결제 수가 많은 부스부터 rank 1 부터 최대 10개예요.
 */

export type BoothStatus = 'preparing' | 'open' | 'closed';

export interface BoothPopularItem {
  /** 1부터 시작하는 순위 (오늘 완료 결제 수 내림차순) */
  rank: number;
  boothId: number;
  name: string;
  /** 위치 이름. 예: "본관 1층 로비". 위치를 등록하지 않은 부스는 null 이에요. */
  locationLabel: string | null;
  /** 판매 중인 메뉴 중 가장 싼 값. 메뉴가 없으면 null 이에요. */
  minPrice: number | null;
  /** 오늘(Asia/Seoul 기준) 완료된 결제 수. 환불된 결제는 빼요. */
  paymentCount: number;
  /**
   * 운영 상태. `manual_status` 만 쓰지 않고 운영 시간(Asia/Seoul)까지 보고 계산해요.
   * (SRV-13 `checkBoothOperation` → `computeBoothStatus`) 운영 전 · 준비 중 preparing,
   * 운영 후 · 마감 closed, 운영 시간 안이면 open 이에요.
   */
  status: BoothStatus;
  imageUrl: string | null;
}

export interface BoothPopularResponse {
  baseTime: string;
  items: BoothPopularItem[];
}

/** 한 번에 돌려주는 부스 수 (티켓: 인기 부스 상위 10) */
export const POPULAR_BOOTH_LIMIT = 10;

/** 인기 부스 캐시 유지 시간(초). 티켓: 60초 캐시 */
export const POPULAR_BOOTH_CACHE_TTL_SECONDS = 60;
