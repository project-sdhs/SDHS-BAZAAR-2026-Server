import type { RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type { BoothListQuery, BoothSummary, PopularBooth } from '../models/booth.model.js';
import { getSeoulDate } from '../services/bazaar-operation.service.js';

interface BoothRow extends RowDataPacket {
  id: number;
  name: string;
  class_id: number | null;
  class_grade: number | null;
  class_no: number | null;
  category: string;
  type: 'normal' | 'special';
  manual_status: 'preparing' | 'open' | 'closed';
  floor_id: number | null;
  building_name: string | null;
  floor_level: number | null;
  zone_name: string | null;
  floor_label: string | null;
  location_x: number | null;
  location_y: number | null;
  open_time: string;
  close_time: string;
  min_price: number | string | null;
  menu_count: number;
  image_url: string | null;
}

interface PopularBoothRow extends RowDataPacket {
  booth_id: number;
  name: string;
  location_label: string | null;
  min_price: number | string | null;
  payment_count: number | string;
  manual_status: PopularBooth['status'];
  image_url: string | null;
}

const SELECT_BOOTH = `
  SELECT
    b.id,
    b.name,
    c.id AS class_id,
    c.grade AS class_grade,
    c.class_no,
    b.category,
    b.type,
    b.manual_status,
    f.id AS floor_id,
    bd.name AS building_name,
    f.level AS floor_level,
    z.name AS zone_name,
    f.label AS floor_label,
    bl.x AS location_x,
    bl.y AS location_y,
    TIME_FORMAT(b.open_time, '%H:%i') AS open_time,
    TIME_FORMAT(b.close_time, '%H:%i') AS close_time,
    b.min_price,
    b.menu_count,
    b.image_url
  FROM booths b
  LEFT JOIN classes c
    ON c.id = b.class_id AND c.deleted_at IS NULL
  LEFT JOIN (
    SELECT booth_id, MAX(id) AS location_id
    FROM booth_locations
    WHERE deleted_at IS NULL
    GROUP BY booth_id
  ) latest_location ON latest_location.booth_id = b.id
  LEFT JOIN booth_locations bl ON bl.id = latest_location.location_id
  LEFT JOIN floors f ON f.id = bl.floor_id AND f.deleted_at IS NULL
  LEFT JOIN buildings bd ON bd.id = f.building_id AND bd.deleted_at IS NULL
  LEFT JOIN zones z ON z.id = bl.zone_id AND z.deleted_at IS NULL
`;

function toBoothSummary(row: BoothRow): BoothSummary {
  const schoolClass =
    row.class_id === null || row.class_grade === null || row.class_no === null
      ? null
      : {
          id: row.class_id,
          grade: row.class_grade,
          classNo: row.class_no,
          name: `${row.class_grade}학년 ${row.class_no}반`,
        };

  const location =
    row.floor_id === null ||
    row.building_name === null ||
    row.floor_level === null ||
    row.floor_label === null ||
    row.location_x === null ||
    row.location_y === null
      ? null
      : {
          floorId: row.floor_id,
          building: row.building_name,
          floor: row.floor_level,
          zone: row.zone_name,
          label: row.zone_name ? `${row.floor_label} ${row.zone_name}` : row.floor_label,
          x: row.location_x,
          y: row.location_y,
        };

  return {
    id: row.id,
    name: row.name,
    class: schoolClass,
    category: row.category,
    type: row.type,
    status: row.manual_status,
    location,
    openTime: row.open_time,
    closeTime: row.close_time,
    minPrice: row.min_price === null ? null : Number(row.min_price),
    menuCount: row.menu_count,
    imageUrl: row.image_url,
  };
}

function searchCondition(query: string): { sql: string; params: string[] } {
  const escaped = query.replace(/[!%_]/g, '!$&');
  const pattern = `%${escaped}%`;
  const like = "LIKE ? ESCAPE '!'";

  return {
    sql: `(
      b.name ${like}
      OR b.category ${like}
      OR CONCAT(c.grade, '학년 ', c.class_no, '반') ${like}
      OR EXISTS (
        SELECT 1
        FROM menus m
        WHERE m.booth_id = b.id
          AND m.deleted_at IS NULL
          AND m.on_sale = TRUE
          AND m.name ${like}
      )
    )`,
    params: [pattern, pattern, pattern, pattern],
  };
}

function mapRows(rows: BoothRow[]): BoothSummary[] {
  return rows.map(toBoothSummary);
}

export async function findAll(query: BoothListQuery): Promise<BoothSummary[]> {
  const conditions = ['b.deleted_at IS NULL', 'b.hidden = FALSE'];
  const params: (number | string)[] = [];

  if (query.grade !== undefined) {
    conditions.push('c.grade = ?');
    params.push(query.grade);
  }

  if (query.type !== undefined) {
    conditions.push('b.type = ?');
    params.push(query.type);
  }

  if (query.status !== undefined) {
    conditions.push('b.manual_status = ?');
    params.push(query.status);
  }

  if (query.q) {
    const search = searchCondition(query.q);
    conditions.push(search.sql);
    params.push(...search.params);
  }

  let popularityJoin = '';
  if (query.sort === 'popular') {
    popularityJoin = `
      LEFT JOIN (
        SELECT booth_id, COUNT(*) AS payment_count
        FROM payments
        WHERE business_date = ?
          AND status = 'completed'
          AND deleted_at IS NULL
        GROUP BY booth_id
      ) popularity ON popularity.booth_id = b.id
    `;
    params.unshift(getSeoulDate(new Date()));
  }

  const orderBy =
    query.sort === 'popular'
      ? 'COALESCE(popularity.payment_count, 0) DESC, c.grade IS NULL, c.grade, c.class_no, b.name, b.id'
      : 'c.grade IS NULL, c.grade, c.class_no, b.featured_order IS NULL, b.featured_order, b.name, b.id';

  const [rows] = await getPool().execute<BoothRow[]>(
    `${SELECT_BOOTH}
     ${popularityJoin}
     WHERE ${conditions.join(' AND ')}
     ORDER BY ${orderBy}`,
    params,
  );

  return mapRows(rows);
}

export async function findFeatured(): Promise<BoothSummary[]> {
  const [rows] = await getPool().execute<BoothRow[]>(
    `${SELECT_BOOTH}
     WHERE b.deleted_at IS NULL
       AND b.hidden = FALSE
       AND b.type = 'special'
       AND b.featured_order IS NOT NULL
     ORDER BY b.featured_order, b.id`,
  );

  return mapRows(rows);
}

export async function findPopularToday(businessDate: string): Promise<PopularBooth[]> {
  const [rows] = await getPool().execute<PopularBoothRow[]>(
    `SELECT
       b.id AS booth_id,
       b.name,
       COALESCE(CONCAT(f.label, ' ', z.name), f.label, bd.name) AS location_label,
       b.min_price,
       popularity.payment_count,
       b.manual_status,
       b.image_url
     FROM booths b
     INNER JOIN (
       SELECT booth_id, COUNT(*) AS payment_count
       FROM payments
       WHERE business_date = ?
         AND status = 'completed'
         AND deleted_at IS NULL
       GROUP BY booth_id
     ) popularity ON popularity.booth_id = b.id
     LEFT JOIN (
       SELECT booth_id, MAX(id) AS location_id
       FROM booth_locations
       WHERE deleted_at IS NULL
       GROUP BY booth_id
     ) latest_location ON latest_location.booth_id = b.id
     LEFT JOIN booth_locations bl ON bl.id = latest_location.location_id
     LEFT JOIN floors f ON f.id = bl.floor_id AND f.deleted_at IS NULL
     LEFT JOIN buildings bd ON bd.id = f.building_id AND bd.deleted_at IS NULL
     LEFT JOIN zones z ON z.id = bl.zone_id AND z.deleted_at IS NULL
     WHERE b.deleted_at IS NULL
       AND b.hidden = FALSE
     ORDER BY popularity.payment_count DESC, b.id
     LIMIT 10`,
    [businessDate],
  );

  return rows.map((row) => ({
    boothId: row.booth_id,
    name: row.name,
    locationLabel: row.location_label,
    minPrice: row.min_price === null ? null : Number(row.min_price),
    paymentCount: Number(row.payment_count),
    status: row.manual_status,
    imageUrl: row.image_url,
  }));
}
