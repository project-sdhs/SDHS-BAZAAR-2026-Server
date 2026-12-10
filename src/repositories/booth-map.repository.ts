import type { RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type {
  BoothLocationsResponse,
  BoothMapMarker,
  BoothMapResponse,
  BoothStatus,
} from '../models/booth-map.model.js';
import { computeBoothStatus } from '../services/booth-operation.service.js';

interface BoothMapRow extends RowDataPacket {
  booth_id: number;
  name: string;
  category: string;
  manual_status: BoothStatus;
  ordering_paused: number;
  open_time_seconds: string;
  close_time_seconds: string;
  floor_id: number;
  building_name: string;
  floor_level: number;
  x: number;
  y: number;
  width_m: number;
  height_m: number;
}

interface BoothLocationRow extends RowDataPacket {
  building_name: string;
  building_sort_order: number;
  floor_id: number;
  floor_level: number;
  floor_label: string;
  map_image_url: string;
  width_m: number;
  height_m: number;
  zone_id: number | null;
  zone_name: string | null;
}

const SELECT_MAP_MARKERS = `
  SELECT
    b.id AS booth_id,
    b.name,
    b.category,
    b.manual_status,
    b.ordering_paused,
    TIME_FORMAT(b.open_time, '%H:%i:%s') AS open_time_seconds,
    TIME_FORMAT(b.close_time, '%H:%i:%s') AS close_time_seconds,
    bl.floor_id,
    bd.name AS building_name,
    f.level AS floor_level,
    bl.x,
    bl.y,
    f.width_m,
    f.height_m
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
  WHERE b.deleted_at IS NULL
    AND b.hidden = FALSE
    AND bl.floor_id = ?
  ORDER BY
    SQRT(
      POW((bl.x - ?) * f.width_m, 2) +
      POW((bl.y - ?) * f.height_m, 2)
    ),
    b.id
`;

const SELECT_LOCATIONS = `
  SELECT
    bd.name AS building_name,
    bd.sort_order AS building_sort_order,
    f.id AS floor_id,
    f.level AS floor_level,
    f.label AS floor_label,
    f.map_image_url,
    f.width_m,
    f.height_m,
    z.id AS zone_id,
    z.name AS zone_name
  FROM buildings bd
  JOIN floors f ON f.building_id = bd.id AND f.deleted_at IS NULL
  LEFT JOIN zones z ON z.floor_id = f.id AND z.deleted_at IS NULL
  WHERE bd.deleted_at IS NULL
  ORDER BY bd.sort_order, bd.id, f.level, f.id, z.id
`;

function toDistanceMeters(row: BoothMapRow, x: number, y: number): number {
  const deltaX = (row.x - x) * row.width_m;
  const deltaY = (row.y - y) * row.height_m;

  return Math.round(Math.hypot(deltaX, deltaY));
}

function toWalkMinutes(distanceM: number): number {
  return Math.ceil(distanceM / 20);
}

/** 선택한 층의 공개 부스를 거리순으로 돌려요. */
export async function findMapMarkers(
  floorId: number,
  x: number,
  y: number,
  now: Date = new Date(),
): Promise<BoothMapResponse> {
  const [rows] = await getPool().execute<BoothMapRow[]>(SELECT_MAP_MARKERS, [floorId, x, y]);

  const markers = rows.map((row): BoothMapMarker => {
    const distanceM = toDistanceMeters(row, x, y);

    return {
      boothId: row.booth_id,
      name: row.name,
      category: row.category,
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
      floorId: row.floor_id,
      building: row.building_name,
      floor: row.floor_level,
      x: row.x,
      y: row.y,
      distanceM,
      walkMinutes: toWalkMinutes(distanceM),
    };
  });

  return { floorId, markers };
}

/** 건물 · 층 · 구역 목록을 화면 표시 순서대로 돌려요. */
export async function findLocations(): Promise<BoothLocationsResponse> {
  const [rows] = await getPool().execute<BoothLocationRow[]>(SELECT_LOCATIONS);
  const buildings = new Map<
    string,
    {
      name: string;
      floors: Map<number, BoothLocationsResponse['buildings'][number]['floors'][number]>;
    }
  >();

  for (const row of rows) {
    let building = buildings.get(row.building_name);
    if (!building) {
      building = { name: row.building_name, floors: new Map() };
      buildings.set(row.building_name, building);
    }

    let floor = building.floors.get(row.floor_id);
    if (!floor) {
      floor = {
        id: row.floor_id,
        level: row.floor_level,
        label: row.floor_label,
        mapImageUrl: row.map_image_url,
        widthM: row.width_m,
        heightM: row.height_m,
        zones: [],
      };
      building.floors.set(row.floor_id, floor);
    }

    if (row.zone_id !== null && row.zone_name !== null) {
      floor.zones.push({ id: row.zone_id, name: row.zone_name });
    }
  }

  return {
    buildings: [...buildings.values()].map((building) => ({
      name: building.name,
      floors: [...building.floors.values()],
    })),
  };
}
