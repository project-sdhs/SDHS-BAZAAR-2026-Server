import { z } from 'zod';

/**
 * SRV-24: 지도 마커 · 건물 · 층 · 구역 조회의 응답 모양.
 *
 * `GET /booths/map` 은 현재 보고 있는 층과 사용자 좌표를 받아 마커를 거리순으로 돌려요.
 * `GET /booths/locations` 은 지도 이미지와 구역 목록을 건물 · 층 순으로 돌려요.
 */

export const boothMapQuery = z.object({
  floorId: z.coerce.number().int().positive(),
  x: z.coerce.number().min(0).max(1),
  y: z.coerce.number().min(0).max(1),
});

export type BoothMapQuery = z.output<typeof boothMapQuery>;

export type BoothStatus = 'preparing' | 'open' | 'closed';

export interface BoothMapMarker {
  boothId: number;
  name: string;
  category: string;
  status: BoothStatus;
  floorId: number;
  building: string;
  floor: number;
  x: number;
  y: number;
  distanceM: number;
  walkMinutes: number;
}

export interface BoothMapResponse {
  floorId: number;
  markers: BoothMapMarker[];
}

export interface BoothMapZone {
  id: number;
  name: string;
}

export interface BoothMapFloor {
  id: number;
  level: number;
  label: string;
  mapImageUrl: string;
  widthM: number;
  heightM: number;
  zones: BoothMapZone[];
}

export interface BoothMapBuilding {
  name: string;
  floors: BoothMapFloor[];
}

export interface BoothLocationsResponse {
  buildings: BoothMapBuilding[];
}
