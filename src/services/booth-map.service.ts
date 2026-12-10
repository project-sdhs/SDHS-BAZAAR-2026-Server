import type {
  BoothLocations,
  BoothMap,
  BoothMapFloor,
  BoothMapMarker,
  BoothMapMarkerBase,
  BoothMapQuery,
} from '../models/booth-map.model.js';
import * as boothMapRepository from '../repositories/booth-map.repository.js';

/**
 * SRV-24: 지도 마커 · 건물 · 층 · 구역 조회 서비스.
 *
 * - 마커의 `distanceM` · `walkMinutes` 는 지금 자리(`x` · `y`)에서 그 부스까지의
 *   **층 지도 위 직선 거리**예요. 층 이미지의 실제 크기(`width_m` · `height_m`)로
 *   비율 좌표를 미터로 바꿔 계산해요.
 * - 도보 시간은 분당 70m(시속 약 4.2km)로 걷는다고 보고 올림해요. 같은 자리에 있으면 1분이에요.
 * - 자리를 안 보냈으면 거리 · 도보 시간은 `null` 이고, 정렬은 부스 id 순서예요.
 * - 없는 층 · 지운 층은 `404` 가 아니라 빈 마커 목록이에요. (API 문서의 `GET /booths/map`
 *   상태 표에 `404` 가 없어요)
 */

/** 걷는 속도(분당 m). 사람이 북적이는 복도까지 생각해 조금 느리게 잡았어요. */
export const WALKING_METERS_PER_MINUTE = 70;

/** 두 비율 좌표 사이의 거리(m). 층 이미지의 실제 크기로 미터로 바꿔요. */
export function distanceInMeters(
  from: { x: number; y: number },
  to: { x: number; y: number },
  floor: BoothMapFloor,
): number {
  return Math.hypot((from.x - to.x) * floor.widthM, (from.y - to.y) * floor.heightM);
}

/** 거리(m)를 도보 시간(분)으로. 0m 여도 1분이에요. */
export function walkMinutes(distanceM: number): number {
  return Math.max(1, Math.ceil(distanceM / WALKING_METERS_PER_MINUTE));
}

/** 자리에서 가까운 순서, 같으면 부스 id 순서. */
function byDistance(a: BoothMapMarker, b: BoothMapMarker): number {
  const left = a.distanceM ?? 0;
  const right = b.distanceM ?? 0;

  return left - right || a.boothId - b.boothId;
}

/** 그 층의 부스 마커 (지금 자리를 보내면 거리 · 도보 시간 포함 · 가까운 순서) */
export async function getBoothMap(query: BoothMapQuery, now: Date = new Date()): Promise<BoothMap> {
  const [floor, markers] = await Promise.all([
    boothMapRepository.findFloor(query.floorId),
    boothMapRepository.findMarkersOnFloor(query.floorId, now),
  ]);

  // 층 크기를 모르면(없는 층 · 지운 층) 거리를 계산할 수 없어요. 빈 목록으로 끝내요.
  if (floor === null) {
    return { floorId: query.floorId, markers: [] };
  }

  if (query.x === undefined || query.y === undefined) {
    return {
      floorId: query.floorId,
      markers: markers.map((marker) => ({ ...marker, distanceM: null, walkMinutes: null })),
    };
  }

  const from = { x: query.x, y: query.y };

  return {
    floorId: query.floorId,
    markers: markers.map((marker) => withDistance(from, marker, floor)).sort(byDistance),
  };
}

function withDistance(
  from: { x: number; y: number },
  marker: BoothMapMarkerBase,
  floor: BoothMapFloor,
): BoothMapMarker {
  const distanceM = distanceInMeters(from, marker, floor);

  return {
    ...marker,
    distanceM: Math.round(distanceM),
    walkMinutes: walkMinutes(distanceM),
  };
}

/** 건물 · 층 · 구역 목록 (지도 화면이 층을 고를 때 써요) */
export function getLocations(): Promise<BoothLocations> {
  return boothMapRepository.findLocations();
}
