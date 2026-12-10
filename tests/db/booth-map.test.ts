import type { ResultSetHeader } from 'mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { findLocations, findMapMarkers } from '../../src/repositories/booth-map.repository.js';

const NOON = new Date('2026-12-07T03:00:00.000Z');

let boothCodeSequence = 100000;

describe('booth-map.repository (실제 DB)', () => {
  let connection: PoolConnection;
  let executeSpy: MockInstance<Pool['execute']>;
  let floorId: number;
  let nearBoothId: number;
  let farBoothId: number;

  beforeEach(async () => {
    const pool = getPool();
    connection = await pool.getConnection();
    await connection.beginTransaction();
    executeSpy = vi.spyOn(pool, 'execute').mockImplementation(connection.execute.bind(connection));

    async function insert(table: string, row: Record<string, unknown>): Promise<number> {
      const columns = Object.keys(row);
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns
          .map(() => '?')
          .join(', ')})`,
        Object.values(row),
      );

      return result.insertId;
    }

    const [mainBuilding] = await connection.query<ResultSetHeader>(
      'INSERT INTO buildings (name, sort_order) VALUES (?, ?)',
      ['본관', 1],
    );
    const [groundBuilding] = await connection.query<ResultSetHeader>(
      'INSERT INTO buildings (name, sort_order) VALUES (?, ?)',
      ['운동장', 9],
    );
    const [mainFloor] = await connection.query<ResultSetHeader>(
      `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [mainBuilding.insertId, 1, '본관 1층', '/files/maps/main-1f.webp', 100, 100],
    );
    floorId = mainFloor.insertId;
    const [groundFloor] = await connection.query<ResultSetHeader>(
      `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [groundBuilding.insertId, 1, '운동장', '/files/maps/ground.webp', 100, 70],
    );
    const [zone] = await connection.query<ResultSetHeader>(
      'INSERT INTO zones (floor_id, name) VALUES (?, ?)',
      [floorId, '로비'],
    );
    await connection.query('INSERT INTO zones (floor_id, name) VALUES (?, ?)', [floorId, '복도']);
    await connection.query('INSERT INTO zones (floor_id, name) VALUES (?, ?)', [
      groundFloor.insertId,
      '운동장 입구',
    ]);

    function boothRow(name: string, overrides: Record<string, unknown> = {}) {
      boothCodeSequence += 1;

      return {
        name,
        category: '간식',
        open_time: '10:00:00',
        close_time: '15:00:00',
        booth_code: String(boothCodeSequence),
        hidden: 0,
        manual_status: 'open',
        min_price: 1000,
        menu_count: 1,
        ...overrides,
      };
    }

    nearBoothId = await insert('booths', boothRow('가까운 부스'));
    farBoothId = await insert('booths', boothRow('먼 부스'));
    const hiddenBoothId = await insert('booths', boothRow('숨긴 부스', { hidden: 1 }));
    const deletedBoothId = await insert(
      'booths',
      boothRow('삭제된 부스', { deleted_at: new Date() }),
    );
    const deletedLocationBoothId = await insert('booths', boothRow('삭제된 위치 부스'));

    await connection.query(
      'INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y) VALUES (?, ?, ?, ?, ?)',
      [nearBoothId, floorId, zone.insertId, 0.5, 0.5],
    );
    await connection.query(
      'INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y) VALUES (?, ?, ?, ?, ?)',
      [farBoothId, floorId, zone.insertId, 0.8, 0.5],
    );
    await connection.query(
      'INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y) VALUES (?, ?, ?, ?, ?)',
      [hiddenBoothId, floorId, zone.insertId, 0.4, 0.4],
    );
    await connection.query(
      'INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y) VALUES (?, ?, ?, ?, ?)',
      [deletedBoothId, floorId, zone.insertId, 0.3, 0.3],
    );
    await connection.query(
      `INSERT INTO booth_locations
       (booth_id, floor_id, zone_id, x, y, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [deletedLocationBoothId, floorId, zone.insertId, 0.2, 0.2, new Date()],
    );
  });

  afterEach(async () => {
    executeSpy.mockRestore();
    await connection.rollback();
    connection.release();
  });

  afterAll(async () => {
    await closePool();
  });

  it('선택한 층의 공개 부스를 거리순으로 돌려준다', async () => {
    const result = await findMapMarkers(floorId, 0.5, 0.5, NOON);

    expect(result.floorId).toBe(floorId);
    expect(result.markers.map((marker) => marker.boothId)).toEqual([nearBoothId, farBoothId]);
    expect(result.markers[0]).toMatchObject({
      name: '가까운 부스',
      category: '간식',
      status: 'open',
      building: '본관',
      floor: 1,
      x: 0.5,
      y: 0.5,
      distanceM: 0,
      walkMinutes: 0,
    });
    expect(result.markers[1]).toMatchObject({
      distanceM: 30,
      walkMinutes: 2,
    });
  });

  it('건물 · 층 · 구역을 표시 순서대로 묶어 돌려준다', async () => {
    const result = await findLocations();

    expect(result.buildings.map((building) => building.name)).toEqual(['본관', '운동장']);
    expect(result.buildings[0].floors).toEqual([
      {
        id: floorId,
        level: 1,
        label: '본관 1층',
        mapImageUrl: '/files/maps/main-1f.webp',
        widthM: 100,
        heightM: 100,
        zones: [
          { id: expect.any(Number), name: '로비' },
          { id: expect.any(Number), name: '복도' },
        ],
      },
    ]);
  });
});
