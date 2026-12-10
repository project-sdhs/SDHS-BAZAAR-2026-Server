import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import {
  findFloor,
  findLocations,
  findMarkers,
} from '../../src/repositories/booth-map.repository.js';
import { getBoothMap } from '../../src/services/booth-map.service.js';

/**
 * SRV-24 지도 저장소 · 서비스 (DB).
 *
 * 테스트마다 이름이 겹치지 않는 건물 · 층 · 부스를 만들어 확인하고 끝나면 지워요.
 * (테스트 DB 라도 다른 테스트 파일과 같은 DB 를 써요)
 */

/** 운영 시간(10:00~15:00) 안의 시각 — 한국 시간 12:00. 상태 계산을 실행 시각과 무관하게 확인해요. */
const NOON = new Date('2026-12-07T03:00:00.000Z');

interface IdRow extends RowDataPacket {
  id: number;
}

interface ClassRow extends IdRow {
  grade: number;
  class_no: number;
}

const unique = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

let buildingId = 0;
let otherBuildingId = 0;
let floorId = 0;
let otherFloorId = 0;
let emptyFloorId = 0;
let zoneId = 0;
let deletedZoneId = 0;
let deletedBuildingId = 0;
let deletedFloorId = 0;
let classId = 0;
let classGrade = 0;

/** 이번 테스트가 만든 부스: 층 2곳 · 숨김 · 삭제 · 위치를 옮긴 부스 */
const booths = {
  tacoyaki: 0,
  photocase: 0,
  moved: 0,
  hidden: 0,
  deleted: 0,
  upcoming: 0,
};

async function insertBooth(
  name: string,
  options: {
    floorId: number | null;
    manualStatus?: 'preparing' | 'open' | 'closed';
    hidden?: boolean;
    deleted?: boolean;
    className?: boolean;
  },
): Promise<number> {
  const pool = getPool();
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO booths
       (class_id, name, category, type, manual_status, hidden, open_time, close_time,
        description, booth_code, deleted_at)
     VALUES (?, ?, '간식', 'normal', ?, ?, '10:00:00', '15:00:00', '', ?, ?)`,
    [
      options.className === false ? null : classId,
      name,
      options.manualStatus ?? 'open',
      options.hidden ?? false,
      String(Math.floor(Math.random() * 900_000) + 100_000),
      options.deleted === true ? new Date() : null,
    ],
  );

  if (options.floorId !== null) {
    await pool.execute(
      `INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y)
       VALUES (?, ?, ?, 0.5, 0.5)`,
      [result.insertId, options.floorId, options.floorId === floorId ? zoneId : null],
    );
  }

  return result.insertId;
}

beforeAll(async () => {
  const pool = getPool();

  const [classes] = await pool.query<ClassRow[]>(
    'SELECT id, grade, class_no FROM classes ORDER BY id LIMIT 1',
  );
  classId = classes[0].id;
  classGrade = classes[0].grade;

  const [building] = await pool.execute<ResultSetHeader>(
    'INSERT INTO buildings (name, sort_order) VALUES (?, 7)',
    [`맵건물${unique}`.slice(0, 20)],
  );
  buildingId = building.insertId;

  const [otherBuilding] = await pool.execute<ResultSetHeader>(
    'INSERT INTO buildings (name, sort_order) VALUES (?, 8)',
    [`맵옆건물${unique}`.slice(0, 20)],
  );
  otherBuildingId = otherBuilding.insertId;

  const [floor] = await pool.execute<ResultSetHeader>(
    `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m)
     VALUES (?, 2, ?, '/files/maps/map-test-2f.webp', 80, 24)`,
    [buildingId, `맵2층${unique}`.slice(0, 20)],
  );
  floorId = floor.insertId;

  const [emptyFloor] = await pool.execute<ResultSetHeader>(
    `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m)
     VALUES (?, 3, ?, '/files/maps/map-test-3f.webp', 40, 20)`,
    [buildingId, `맵3층${unique}`.slice(0, 20)],
  );
  emptyFloorId = emptyFloor.insertId;

  const [otherFloor] = await pool.execute<ResultSetHeader>(
    `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m)
     VALUES (?, 1, ?, '/files/maps/map-test-other.webp', 60, 30)`,
    [otherBuildingId, `맵옆1층${unique}`.slice(0, 20)],
  );
  otherFloorId = otherFloor.insertId;

  const [zone] = await pool.execute<ResultSetHeader>(
    'INSERT INTO zones (floor_id, name) VALUES (?, ?)',
    [floorId, '복도'],
  );
  zoneId = zone.insertId;

  const [deletedZone] = await pool.execute<ResultSetHeader>(
    'INSERT INTO zones (floor_id, name, deleted_at) VALUES (?, ?, CURRENT_TIMESTAMP(3))',
    [floorId, '지운구역'],
  );
  deletedZoneId = deletedZone.insertId;

  const [deletedBuilding] = await pool.execute<ResultSetHeader>(
    'INSERT INTO buildings (name, sort_order, deleted_at) VALUES (?, 9, CURRENT_TIMESTAMP(3))',
    [`지운건물${unique}`.slice(0, 20)],
  );
  deletedBuildingId = deletedBuilding.insertId;

  const [deletedFloor] = await pool.execute<ResultSetHeader>(
    `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m, deleted_at)
     VALUES (?, 1, ?, '/files/maps/deleted.webp', 10, 10, CURRENT_TIMESTAMP(3))`,
    [deletedBuildingId, `지운층${unique}`.slice(0, 20)],
  );
  deletedFloorId = deletedFloor.insertId;

  booths.tacoyaki = await insertBooth(`맵타코야끼${unique}`.slice(0, 30), { floorId });
  booths.photocase = await insertBooth(`맵포토부스${unique}`.slice(0, 30), {
    floorId,
    className: false,
  });
  booths.upcoming = await insertBooth(`맵준비중${unique}`.slice(0, 30), {
    floorId,
    manualStatus: 'preparing',
  });
  booths.hidden = await insertBooth(`맵숨김${unique}`.slice(0, 30), { floorId, hidden: true });
  booths.deleted = await insertBooth(`맵지운부스${unique}`.slice(0, 30), {
    floorId,
    deleted: true,
  });
  booths.moved = await insertBooth(`맵옮긴부스${unique}`.slice(0, 30), { floorId: null });

  // 옮긴 부스: 예전 위치는 2층, 가장 최근 위치는 옆 건물 1층이에요. 지도에는 옆 건물에만 나와야 해요.
  await pool.execute(
    `INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y, deleted_at)
     VALUES (?, ?, NULL, 0.1, 0.1, CURRENT_TIMESTAMP(3))`,
    [booths.moved, floorId],
  );
  await pool.execute(
    `INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y)
     VALUES (?, ?, NULL, 0.2, 0.2)`,
    [booths.moved, otherFloorId],
  );
});

afterAll(async () => {
  const pool = getPool();

  const boothIds = Object.values(booths);
  await pool.query('DELETE FROM booth_locations WHERE booth_id IN (?)', [boothIds]);
  await pool.query('DELETE FROM booths WHERE id IN (?)', [boothIds]);
  await pool.query('DELETE FROM zones WHERE id IN (?)', [[zoneId, deletedZoneId]]);
  await pool.query('DELETE FROM floors WHERE id IN (?)', [
    [floorId, emptyFloorId, otherFloorId, deletedFloorId],
  ]);
  await pool.query('DELETE FROM buildings WHERE id IN (?)', [
    [buildingId, otherBuildingId, deletedBuildingId],
  ]);

  await closePool();
});

describe('findFloor (DB)', () => {
  it('층 번호와 실제 크기를 돌려주고, 없는 층 · 지운 층은 null 이다', async () => {
    expect(await findFloor(floorId)).toEqual({ floorId, level: 2, widthM: 80, heightM: 24 });
    expect(await findFloor(999_999_999)).toBeNull();
    expect(await findFloor(deletedFloorId)).toBeNull();
  });
});

describe('findMarkers (DB)', () => {
  it('그 층에 공개된 부스만, 부스마다 가장 최근 위치로 찍는다', async () => {
    const markers = await findMarkers(floorId, NOON);

    // 숨김 · 삭제 부스와, 가장 최근 위치가 다른 층인 부스는 빠져요.
    expect(markers.map((marker) => marker.boothId)).toEqual([
      booths.tacoyaki,
      booths.photocase,
      booths.upcoming,
    ]);

    expect(markers[0]).toEqual({
      boothId: booths.tacoyaki,
      name: `맵타코야끼${unique}`.slice(0, 30),
      category: '간식',
      type: 'normal',
      status: 'open',
      grade: classGrade,
      floorId,
      building: `맵건물${unique}`.slice(0, 20),
      floor: 2,
      x: 0.5,
      y: 0.5,
      floorWidthM: 80,
      floorHeightM: 24,
    });

    // 특별 부스(반 없음)는 grade 가 null, 손으로 준비 중이면 preparing 이에요.
    expect(markers[1]).toMatchObject({ boothId: booths.photocase, grade: null, status: 'open' });
    expect(markers[2]).toMatchObject({ boothId: booths.upcoming, status: 'preparing' });
  });

  it('층을 안 주면 모든 층의 공개 부스를 찍는다', async () => {
    const markers = await findMarkers(undefined, NOON);
    const ids = markers.map((marker) => marker.boothId);

    expect(ids).toEqual([booths.tacoyaki, booths.photocase, booths.upcoming, booths.moved]);
    // 옮긴 부스는 가장 최근 위치(옆 건물 1층)의 층 크기로 와요.
    expect(markers[3]).toMatchObject({ floorId: otherFloorId, floor: 1, x: 0.2, y: 0.2 });
  });

  it('옮긴 부스는 가장 최근 위치가 있는 층에만 나온다', async () => {
    const onOldFloor = await findMarkers(floorId, NOON);
    const onNewFloor = await findMarkers(otherFloorId, NOON);

    expect(onOldFloor.map((marker) => marker.boothId)).not.toContain(booths.moved);
    expect(onNewFloor.map((marker) => marker.boothId)).toEqual([booths.moved]);
    expect(onNewFloor[0]).toMatchObject({ floor: 1, x: 0.2, y: 0.2 });
  });

  it('부스가 없는 층은 빈 목록이다', async () => {
    expect(await findMarkers(emptyFloorId, NOON)).toEqual([]);
  });
});

describe('getBoothMap (DB)', () => {
  it('자리를 보내면 층 크기로 잰 거리 · 도보 시간을 채워 가까운 순서로 돌려준다', async () => {
    const result = await getBoothMap({ floorId, x: 0.5, y: 0.5, myFloorId: floorId }, NOON);

    expect(result.floorId).toBe(floorId);
    expect(result.markers).toHaveLength(3);
    // 같은 자리(0.5, 0.5)에 있는 마커 셋 → 거리 0 · 같은 층이므로 0분, 같으면 부스 id 순서예요.
    for (const marker of result.markers) {
      expect(marker.distanceM).toBe(0);
      expect(marker.walkMinutes).toBe(0);
    }
    expect(result.markers.map((marker) => marker.boothId)).toEqual([
      booths.tacoyaki,
      booths.photocase,
      booths.upcoming,
    ]);
  });

  it('내 층과 다른 층 부스는 층 차이 × 30초를 더한다', async () => {
    // 옆 건물 1층(1)에 서서 신관 2층(2) 부스를 보면 1층 차이 → 30초예요.
    const result = await getBoothMap({ floorId, x: 0.5, y: 0.5, myFloorId: otherFloorId }, NOON);

    for (const marker of result.markers) {
      expect(marker.distanceM).toBe(0);
      expect(marker.walkMinutes).toBe(1);
    }
  });

  it('층을 안 고르면 모든 층의 마커를 floorId: null 로 돌려준다', async () => {
    const result = await getBoothMap({}, NOON);

    expect(result.floorId).toBeNull();
    expect(result.markers.map((marker) => marker.boothId)).toEqual([
      booths.tacoyaki,
      booths.photocase,
      booths.upcoming,
      booths.moved,
    ]);
  });

  it('자리를 안 보내면 거리 · 도보 시간이 null 이다', async () => {
    const result = await getBoothMap({ floorId }, NOON);

    expect(result.markers.map((marker) => marker.distanceM)).toEqual([null, null, null]);
    expect(result.markers.map((marker) => marker.walkMinutes)).toEqual([null, null, null]);
  });

  it('내 위치의 층이 없으면 400 VALIDATION_FAILED (fields.myFloorId)', async () => {
    await expect(
      getBoothMap({ floorId, x: 0.5, y: 0.5, myFloorId: 999_999_999 }, NOON),
    ).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      fields: { myFloorId: '없는 층이에요.' },
    });
  });
});

describe('findLocations (DB)', () => {
  it('지운 건물 · 층 · 구역을 빼고 건물 → 층 → 구역으로 묶어 돌려준다', async () => {
    const { buildings } = await findLocations();

    const building = buildings.find((item) => item.name === `맵건물${unique}`.slice(0, 20));
    expect(building).toBeDefined();
    expect(building?.floors.map((floor) => floor.id)).toEqual([floorId, emptyFloorId]);

    expect(building?.floors[0]).toEqual({
      id: floorId,
      level: 2,
      label: `맵2층${unique}`.slice(0, 20),
      mapImageUrl: '/files/maps/map-test-2f.webp',
      widthM: 80,
      heightM: 24,
      zones: [{ id: zoneId, name: '복도' }],
    });

    // 부스가 없는 층도 지도는 그릴 수 있게 나와요. 지운 구역은 빠져요.
    expect(building?.floors[1]).toMatchObject({ id: emptyFloorId, level: 3, zones: [] });

    // 지운 건물은 목록에 없어요. 옆 건물은 그 층만 있게 나와요.
    const names = buildings.map((item) => item.name);
    expect(names).not.toContain(`지운건물${unique}`.slice(0, 20));

    const other = buildings.find((item) => item.name === `맵옆건물${unique}`.slice(0, 20));
    expect(other?.floors.map((floor) => floor.id)).toEqual([otherFloorId]);
    expect(other?.floors[0].zones).toEqual([]);
  });
});
