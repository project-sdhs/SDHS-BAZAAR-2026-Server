import { z } from 'zod';

import type { BoothStatus, BoothType } from './booth-detail.model.js';

/**
 * SRV-24: 지도 마커 · 건물 · 층 · 구역 조회의 요청 · 응답 모양.
 *
 * API 문서(`디지텍 바자회 API` → 지도)의 응답 필드를 그대로 써요.
 * - `GET /booths/map`       → `{ floorId, markers: [마커, …] }`
 * - `GET /booths/locations` → `{ buildings: [건물, …] }`
 */

/** 지도 좌표는 층 지도 이미지 기준 비율이에요. (0 = 왼쪽 · 위, 1 = 오른쪽 · 아래) */
const mapRatio = z
  .string({ error: '0~1 사이 숫자여야 해요.' })
  .refine(
    (value) => {
      const number = Number(value);
      return value.trim() !== '' && Number.isFinite(number) && number >= 0 && number <= 1;
    },
    { error: '0~1 사이 숫자여야 해요.' },
  )
  .transform(Number);

/**
 * `GET /booths/map` 의 쿼리.
 *
 * - `floorId` (선택): 어느 층의 지도를 그릴지. 1 이상의 정수예요.
 *   안 보내면 **모든 층**의 마커를 돌려주고 응답의 `floorId` 는 `null` 이에요.
 *   보낸 층이 없거나 지운 층이면 `markers` 가 빈 목록이에요. (`404` 가 아니에요 — API 문서의
 *   `GET /booths/map` 상태 표에 `404` 가 없어요)
 * - `x` · `y` · `myFloorId` (선택, 셋을 모두 보내야 해요): 지금 서 있는 자리예요.
 *   `x` · `y` 는 내가 있는 층(`myFloorId`) 지도 기준 비율 좌표이고, `myFloorId` 는 그 층 id 예요.
 *   보내면 마커마다 `distanceM`(m) · `walkMinutes`(분)를 채우고 가까운 순서로 정렬해요.
 *   보내지 않으면 두 값이 `null` 이고 부스 id 순서예요.
 */
export const boothMapQuery = z
  .object({
    floorId: z.coerce
      .number({ error: 'floorId 는 1 이상의 정수여야 해요.' })
      .int('floorId 는 1 이상의 정수여야 해요.')
      .positive('floorId 는 1 이상의 정수여야 해요.')
      .optional(),
    x: mapRatio.optional(),
    y: mapRatio.optional(),
    myFloorId: z.coerce
      .number({ error: 'myFloorId 는 1 이상의 정수여야 해요.' })
      .int('myFloorId 는 1 이상의 정수여야 해요.')
      .positive('myFloorId 는 1 이상의 정수여야 해요.')
      .optional(),
  })
  .refine(
    (query) => {
      const given = [query.x, query.y, query.myFloorId].filter((value) => value !== undefined);

      // 내 위치는 셋 다 보내거나, 셋 다 보내지 않아야 해요. 일부만 오면 400 이에요.
      return given.length === 0 || given.length === 3;
    },
    {
      error: '내 위치는 x · y · myFloorId 를 함께 보내 주세요.',
      path: ['x'],
    },
  );

export type BoothMapQuery = z.output<typeof boothMapQuery>;

/** 지도에 찍는 부스 한 곳. 위치가 등록된 부스만 나와요. */
export interface BoothMapMarker {
  boothId: number;
  name: string;
  category: string;
  type: BoothType;
  status: BoothStatus;
  /** 운영하는 반의 학년. 특별 부스는 반이 없어서 null 이에요. */
  grade: number | null;
  floorId: number;
  building: string;
  floor: number;
  x: number;
  y: number;
  /** 현재 자리(`x` · `y`)에서의 거리(m). 자리를 안 보냈으면 null 이에요. */
  distanceM: number | null;
  /** 걸어가는 시간(분). 자리를 안 보냈으면 null 이에요. */
  walkMinutes: number | null;
}

export interface BoothMap {
  /** 그린 층 id. `floorId` 를 안 보내 모든 층을 그렸으면 `null` 이에요. */
  floorId: number | null;
  markers: BoothMapMarker[];
}

/** 저장소가 돌려주는 마커. 거리 · 도보 시간은 서비스가 계산해서 채워요. */
export type BoothMapMarkerBase = Omit<BoothMapMarker, 'distanceM' | 'walkMinutes'>;

/**
 * 저장소가 돌려주는 마커 + 그 마커가 있는 층의 실제 크기(m).
 * 부스마다 있는 층이 다를 수 있어서, 마커를 그 층의 크기로 미터로 바꿔 거리를 재요.
 */
export interface BoothMapMarkerSource extends BoothMapMarkerBase {
  floorWidthM: number;
  floorHeightM: number;
}

/** 층의 실제 크기(m)와 층 번호. 비율 좌표를 거리로 바꾸고 층 차이를 셀 때 써요. */
export interface BoothMapFloor {
  floorId: number;
  /** 층 번호 (예: 2층이면 2). 내 층과의 차이로 도보 시간에 30초씩 더해요. */
  level: number;
  widthM: number;
  heightM: number;
}

export interface MapZone {
  id: number;
  name: string;
}

export interface MapFloor {
  id: number;
  level: number;
  label: string;
  mapImageUrl: string;
  widthM: number;
  heightM: number;
  zones: MapZone[];
}

/** 건물 · 층 · 구역. 층이 없으면 `floors` 가 빈 목록이에요. */
export interface MapBuilding {
  name: string;
  floors: MapFloor[];
}

export interface BoothLocations {
  buildings: MapBuilding[];
}
