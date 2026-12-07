import type { RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type { BoothPopularItem, BoothStatus } from '../models/booth-popular.model.js';
import { computeBoothStatus } from '../services/booth-operation.service.js';

/**
 * SRV-22: 인기 부스 상위 10 집계 저장소.
 *
 * - 오늘(Asia/Seoul 기준 `payments.business_date`) 완료(`status='completed'`) 결제만 세요.
 *   환불되면 결제 상태가 `refunded` 로 바뀌어서 자동으로 빠져요.
 * - 앱에 공개하지 않은 부스(숨김 · 삭제)는 순위에서도 빼요. (SRV-23 부스 상세와 같은 기준)
 * - 위치는 삭제되지 않은 가장 최근 `booth_locations` 한 건을 써요.
 * - 순위는 결제 수 내림차순, 같으면 부스 id 오름차순이에요. (같은 응답이 매번 같은 순서로 나오게)
 */

interface BoothPopularRow extends RowDataPacket {
  booth_id: number;
  name: string;
  manual_status: BoothStatus;
  ordering_paused: number;
  open_time_seconds: string;
  close_time_seconds: string;
  min_price: number | string | null;
  image_url: string | null;
  payment_count: number | string;
  floor_label: string | null;
  zone_name: string | null;
}

/**
 * 부스별 결제 수를 먼저 묶고(`counts`) 공개 부스 · 위치와 붙여요.
 * 집계를 서브쿼리에서 끝내면 `GROUP BY` 에 부스의 다른 컬럼을 함께 넣지 않아도 돼요.
 */
const SELECT_POPULAR = `
  SELECT
    b.id AS booth_id,
    b.name,
    b.manual_status,
    b.ordering_paused,
    TIME_FORMAT(b.open_time, '%H:%i:%s') AS open_time_seconds,
    TIME_FORMAT(b.close_time, '%H:%i:%s') AS close_time_seconds,
    b.min_price,
    b.image_url,
    counts.payment_count,
    f.label AS floor_label,
    z.name AS zone_name
  FROM (
    SELECT booth_id, COUNT(*) AS payment_count
    FROM payments
    WHERE business_date = ?
      AND status = 'completed'
      AND deleted_at IS NULL
    GROUP BY booth_id
  ) counts
  JOIN booths b
    ON b.id = counts.booth_id
   AND b.deleted_at IS NULL
   AND b.hidden = FALSE
  LEFT JOIN (
    SELECT booth_id, MAX(id) AS location_id
    FROM booth_locations
    WHERE deleted_at IS NULL
    GROUP BY booth_id
  ) latest_location ON latest_location.booth_id = b.id
  LEFT JOIN booth_locations bl ON bl.id = latest_location.location_id
  LEFT JOIN floors f ON f.id = bl.floor_id AND f.deleted_at IS NULL
  LEFT JOIN zones z ON z.id = bl.zone_id AND z.deleted_at IS NULL
  ORDER BY counts.payment_count DESC, b.id ASC
  LIMIT ?
`;

/** 위치 이름은 층 이름에 구역을 붙여요. (예: "본관 1층" + "로비" → "본관 1층 로비") */
function toLocationLabel(row: BoothPopularRow): string | null {
  if (row.floor_label === null) {
    return null;
  }

  return row.zone_name === null ? row.floor_label : `${row.floor_label} ${row.zone_name}`;
}

/**
 * 오늘 완료된 결제가 많은 부스부터 `limit` 개를 돌려줘요. (순위는 서비스가 매겨요)
 * 결제가 하나도 없으면 빈 배열이에요.
 *
 * `now` 는 운영 상태(status)를 계산할 시각이에요. 응답의 `baseTime` 과 같게 넘겨 주세요.
 */
export async function findPopularBooths(
  businessDate: string,
  limit: number,
  now: Date = new Date(),
): Promise<Omit<BoothPopularItem, 'rank'>[]> {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('조회 개수는 양의 정수여야 합니다.');
  }

  const [rows] = await getPool().execute<BoothPopularRow[]>(SELECT_POPULAR, [businessDate, limit]);

  return rows.map((row) => ({
    boothId: row.booth_id,
    name: row.name,
    locationLabel: toLocationLabel(row),
    minPrice: row.min_price === null ? null : Number(row.min_price),
    paymentCount: Number(row.payment_count),
    // manual_status 만 쓰지 않고 운영 시간(Asia/Seoul)까지 보고 계산해요. (SRV-23 상세 · SRV-21 목록과 같은 함수)
    status: computeBoothStatus(
      {
        id: row.booth_id,
        name: row.name,
        manualStatus: row.manual_status,
        orderingPaused: row.ordering_paused === 1,
        pausedAt: null,
        openTime: row.open_time_seconds,
        closeTime: row.close_time_seconds,
      },
      now,
    ),
    imageUrl: row.image_url,
  }));
}
