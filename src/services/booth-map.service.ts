import type {
  BoothLocationsResponse,
  BoothMapQuery,
  BoothMapResponse,
} from '../models/booth-map.model.js';
import * as boothMapRepository from '../repositories/booth-map.repository.js';

/** 선택한 층의 공개 부스 마커를 거리순으로 돌려요. */
export async function getBoothMap(
  query: BoothMapQuery,
  now: Date = new Date(),
): Promise<BoothMapResponse> {
  return boothMapRepository.findMapMarkers(query.floorId, query.x, query.y, now);
}

/** 지도에 필요한 건물 · 층 · 구역 목록을 돌려요. */
export async function getBoothLocations(): Promise<BoothLocationsResponse> {
  return boothMapRepository.findLocations();
}
