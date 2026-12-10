import type { RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type {
  BoothMapFloor,
  BoothMapMarkerSource,
  BoothLocations,
  MapBuilding,
  MapFloor,
} from '../models/booth-map.model.js';
import type { BoothStatus, BoothType } from '../models/booth-detail.model.js';
import { computeBoothStatus } from '../services/booth-operation.service.js';

/**
 * SRV-24: 지도 마커 · 건물 · 층 · 구역 조회 저장소.
 *
 * - 앱에 공개하는 부스(`hidden = FALSE` · `deleted_at IS NULL`)만 지도에 찍어요.
 * - 부스 위치는 그 부스의 **가장 최근** `booth_locations` 한 건이에요. (SRV-23 상세와 같은 규칙)
 * - 지운(`deleted_at`) 건물 · 층 · 구역 · 위치는 빼요.
 */

interface FloorRow extends RowDataPacket {
  id: number;
  level: number;
  width_m: number;
  height_m: number;
}

interface MarkerRow extends RowDataPacket {
  booth_id: number;
  name: string;
  category: string;
  type: BoothType;
  class_grade: number | null;
  manual_status: BoothStatus;
  ordering_paused: number;
  open_time_seconds: string;
  close_time_seconds: string;
  floor_id: number;
  floor_level: number;
  building_name: string;
  x: number;
  y: number;
  width_m: number;
  height_m: number;
}

interface LocationRow extends RowDataPacket {
  building_id: number;
  building_name: string;
  floor_id: number | null;
  floor_level: number | null;
  floor_label: string | null;
  map_image_url: string | null;
  width_m: number | null;
  height_m: number | null;
  zone_id: number | null;
  zone_name: string | null;
}

/**
 * 지도에 찍을 부스들. 위치가 등록된 부스만 나오고, 부스마다 가장 최근 위치 한 건만 써요.
 * `floorId` 를 주면 그 층만, 안 주면 모든 층의 부스예요.
 * 부스 id 순서로 돌려주고, 거리 정렬은 서비스가 해요.
 */
const SELECT_MARKERS = `
  SELECT
    b.id AS booth_id,
    b.name,
    b.category,
    b.type,
    c.grade AS class_grade,
    b.manual_status,
    b.ordering_paused,
    TIME_FORMAT(b.open_time, '%H:%i:%s') AS open_time_seconds,
    TIME_FORMAT(b.close_time, '%H:%i:%s') AS close_time_seconds,
    f.id AS floor_id,
    f.level AS floor_level,
    f.width_m,
    f.height_m,
    bd.name AS building_name,
    bl.x,
    bl.y
  FROM booths b
  JOIN (
    SELECT booth_id, MAX(id) AS location_id
    FROM booth_locations
    WHERE deleted_at IS NULL
    GROUP BY booth_id
  ) latest_location ON latest_location.booth_id = b.id
  JOIN booth_locations bl ON bl.id = latest_location.location_id
  JOIN floors f ON f.id = bl.floor_id AND f.deleted_at IS NULL
  JOIN buildings bd ON bd.id = f.building_id AND bd.deleted_at IS NULL
  LEFT JOIN classes c ON c.id = b.class_id AND c.deleted_at IS NULL
  WHERE b.deleted_at IS NULL
    AND b.hidden = FALSE
`;

/** 건물 → 층 → 구역. 화면에 보여 줄 순서(건물 정렬값 · 층 · 구역 이름)로 돌려줘요. */
const SELECT_LOCATIONS = `
  SELECT
    bd.id AS building_id,
    bd.name AS building_name,
    f.id AS floor_id,
    f.level AS floor_level,
    f.label AS floor_label,
    f.map_image_url,
    f.width_m,
    f.height_m,
    z.id AS zone_id,
    z.name AS zone_name
  FROM buildings bd
  LEFT JOIN floors f ON f.building_id = bd.id AND f.deleted_at IS NULL
  LEFT JOIN zones z ON z.floor_id = f.id AND z.deleted_at IS NULL
  WHERE bd.deleted_at IS NULL
  ORDER BY bd.sort_order, bd.id, f.level, f.id, z.name, z.id
`;

/** 층 하나의 크기(m)와 층 번호. 없거나 지운 층이면 null 이에요. */
export async function findFloor(floorId: number): Promise<BoothMapFloor | null> {
  const [rows] = await getPool().execute<FloorRow[]>(
    `SELECT id, level, width_m, height_m
     FROM floors
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [floorId],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  return {
    floorId: row.id,
    level: row.level,
    widthM: Number(row.width_m),
    heightM: Number(row.height_m),
  };
}

/**
 * 지도에 찍을 부스 마커. `floorId` 를 안 주면 모든 층의 부스예요.
 * 운영 상태(`status`)는 SRV-13 의 `computeBoothStatus` 로 계산해요.
 * `now` 는 그 계산에 쓸 시각이에요. (기본: 지금)
 */
export async function findMarkers(
  floorId: number | undefined,
  now: Date = new Date(),
): Promise<BoothMapMarkerSource[]> {
  const params: number[] = [];
  let sql = SELECT_MARKERS;

  if (floorId !== undefined) {
    sql += '    AND bl.floor_id = ?\n';
    params.push(floorId);
  }

  sql += '  ORDER BY b.id';

  const [rows] = await getPool().execute<MarkerRow[]>(sql, params);

  return rows.map((row) => ({
    boothId: row.booth_id,
    name: row.name,
    category: row.category,
    type: row.type,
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
    grade: row.class_grade,
    floorId: row.floor_id,
    building: row.building_name,
    floor: row.floor_level,
    x: Number(row.x),
    y: Number(row.y),
    floorWidthM: Number(row.width_m),
    floorHeightM: Number(row.height_m),
  }));
}

/** 건물 · 층 · 구역 목록. 층 · 구역이 없는 건물은 빈 목록으로 나와요. */
export async function findLocations(): Promise<BoothLocations> {
  const [rows] = await getPool().execute<LocationRow[]>(SELECT_LOCATIONS);

  return { buildings: toBuildings(rows) };
}

/** 건물 한 줄짜리 결과를 건물 → 층 → 구역 순서로 묶어요. (`ORDER BY` 가 이미 순서를 맞춰 줘요) */
function toBuildings(rows: LocationRow[]): MapBuilding[] {
  const buildings: MapBuilding[] = [];
  let building: MapBuilding | null = null;
  let buildingId: number | null = null;
  let floor: MapFloor | null = null;

  for (const row of rows) {
    if (building === null || buildingId !== row.building_id) {
      building = { name: row.building_name, floors: [] };
      buildings.push(building);
      buildingId = row.building_id;
      floor = null;
    }

    if (row.floor_id === null) {
      continue;
    }

    if (floor === null || floor.id !== row.floor_id) {
      floor = {
        id: row.floor_id,
        level: row.floor_level ?? 0,
        label: row.floor_label ?? '',
        mapImageUrl: row.map_image_url ?? '',
        widthM: Number(row.width_m ?? 0),
        heightM: Number(row.height_m ?? 0),
        zones: [],
      };
      building.floors.push(floor);
    }

    if (row.zone_id !== null && row.zone_name !== null) {
      floor.zones.push({ id: row.zone_id, name: row.zone_name });
    }
  }

  return buildings;
}
