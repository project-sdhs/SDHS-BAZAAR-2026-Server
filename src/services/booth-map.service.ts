import type {
  BoothLocations,
  BoothMap,
  BoothMapFloor,
  BoothMapMarker,
  BoothMapMarkerSource,
  BoothMapQuery,
} from '../models/booth-map.model.js';
import * as boothMapRepository from '../repositories/booth-map.repository.js';
import { BadRequestError } from '../utils/http-error.js';

/**
 * SRV-24: 지도 마커 · 건물 · 층 · 구역 조회 서비스.
 *
 * - 마커의 `distanceM` · `walkMinutes` 는 지금 자리(`x` · `y`)에서 그 부스까지의
 *   **층 지도 위 직선 거리**예요. 층 이미지의 실제 크기(`width_m` · `height_m`)로
 *   비율 좌표를 미터로 바꿔 계산해요.
 * - 도보 시간은 API 문서대로 `거리 ÷ 1.2m/s + 층 차이 × 30초` 를 분 단위로 올림해요.
 *   같은 층의 0m 면 0분, 같은 층 72m 면 1분이에요.
 * - 자리를 안 보냈으면 거리 · 도보 시간은 `null` 이고, 정렬은 부스 id 순서예요.
 * - `floorId` 를 안 보내면 모든 층의 마커를 돌려주고 응답의 `floorId` 는 `null` 이에요.
 * - 없는 층 · 지운 층은 `404` 가 아니라 빈 마커 목록이에요. (API 문서의 `GET /booths/map`
 *   상태 표에 `404` 가 없어요)
 */

/** 걷는 속도(m/s). API 문서의 1.2m/s 예요. */
export const WALKING_METERS_PER_SECOND = 1.2;

/** 층을 하나 오르내릴 때 더하는 시간(초). API 문서의 30초 예요. */
export const SECONDS_PER_FLOOR = 30;

/** 두 비율 좌표 사이의 거리(m). 층 이미지의 실제 크기로 미터로 바꿔요. */
export function distanceInMeters(
  from: { x: number; y: number },
  to: { x: number; y: number },
  floor: Pick<BoothMapFloor, 'widthM' | 'heightM'>,
): number {
  return Math.hypot((from.x - to.x) * floor.widthM, (from.y - to.y) * floor.heightM);
}

/**
 * 거리(m)와 층 차이를 도보 시간(분)으로: `거리 ÷ 1.2m/s + 층 차이 × 30초` 를 올림해요.
 * 같은 층의 0m 면 0분이에요. (최소 1분을 더하지 않아요)
 */
export function walkMinutes(distanceM: number, floorDifference = 0): number {
  const seconds = distanceM / WALKING_METERS_PER_SECOND + floorDifference * SECONDS_PER_FLOOR;

  return Math.ceil(seconds / 60);
}

/** 자리에서 가까운 순서, 같으면 부스 id 순서. */
function byDistance(a: BoothMapMarker, b: BoothMapMarker): number {
  const left = a.distanceM ?? 0;
  const right = b.distanceM ?? 0;

  return left - right || a.boothId - b.boothId;
}

/**
 * 그 층의 부스 마커 (지금 자리를 보내면 거리 · 도보 시간 포함 · 가까운 순서)
 *
 * `floorId` 를 안 보내면 모든 층의 마커예요. 내 위치는 셋 다 보내거나 셋 다 보내지 않아요.
 */
export async function getBoothMap(query: BoothMapQuery, now: Date = new Date()): Promise<BoothMap> {
  const [floor, markers] = await Promise.all([
    query.floorId === undefined
      ? Promise.resolve(null)
      : boothMapRepository.findFloor(query.floorId),
    boothMapRepository.findMarkers(query.floorId, now),
  ]);

  // 층을 골랐는데 없는 층 · 지운 층이면 그릴 지도가 없어요. 빈 목록으로 끝내요.
  if (query.floorId !== undefined && floor === null) {
    return { floorId: query.floorId, markers: [] };
  }

  if (query.x === undefined || query.y === undefined || query.myFloorId === undefined) {
    return {
      floorId: query.floorId ?? null,
      markers: markers.map((marker) => ({
        ...withoutFloorSize(marker),
        distanceM: null,
        walkMinutes: null,
      })),
    };
  }

  const myFloor = await boothMapRepository.findFloor(query.myFloorId);
  if (myFloor === null) {
    // 좌표는 내 층 지도 기준이라, 없는 층이면 자리를 잴 수 없어요.
    throw new BadRequestError({
      fields: { myFloorId: '없는 층이에요.' },
      message: '내 위치의 층을 확인해 주세요.',
    });
  }

  const from = { x: query.x, y: query.y };

  return {
    floorId: query.floorId ?? null,
    markers: markers.map((marker) => withDistance(from, marker, myFloor)).sort(byDistance),
  };
}

/** 저장소가 함께 준 층 크기는 응답에 내보내지 않아요. */
function withoutFloorSize(
  marker: BoothMapMarkerSource,
): Omit<BoothMapMarkerSource, 'floorWidthM' | 'floorHeightM'> {
  const { floorWidthM: _floorWidthM, floorHeightM: _floorHeightM, ...rest } = marker;

  return rest;
}

function withDistance(
  from: { x: number; y: number },
  marker: BoothMapMarkerSource,
  myFloor: BoothMapFloor,
): BoothMapMarker {
  // 마커는 자기 층의 지도 위에 있으니, 그 층의 실제 크기로 비율 좌표를 미터로 바꿔요.
  const distanceM = distanceInMeters(from, marker, {
    widthM: marker.floorWidthM,
    heightM: marker.floorHeightM,
  });
  // 층 번호 차이만큼 30초씩 더해요. (다른 건물의 같은 층이면 0)
  const floorDifference = Math.abs(marker.floor - myFloor.level);

  return {
    ...withoutFloorSize(marker),
    distanceM: Math.round(distanceM),
    walkMinutes: walkMinutes(distanceM, floorDifference),
  };
}

/** 건물 · 층 · 구역 목록 (지도 화면이 층을 고를 때 써요) */
export function getLocations(): Promise<BoothLocations> {
  return boothMapRepository.findLocations();
}
