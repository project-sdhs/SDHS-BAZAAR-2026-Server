import type { RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type {
  BoothClass,
  BoothDetail,
  BoothLocation,
  BoothMenu,
  BoothStaff,
  BoothStaffRole,
  BoothStatus,
  BoothSummary,
  BoothType,
} from '../models/booth-detail.model.js';
import { computeBoothStatus } from '../services/booth-operation.service.js';

/**
 * SRV-23: 부스 상세 · 메뉴 조회 저장소.
 *
 * - 숨김(`hidden`) · 삭제(`deleted_at`) 부스는 찾지 않아요. (앱에 공개하지 않은 부스)
 * - 위치는 삭제되지 않은 가장 최근 `booth_locations` 한 건을 써요.
 * - 운영진은 그 반의 반장 + 그 부스의 캐셔예요.
 */

interface BoothDetailRow extends RowDataPacket {
  id: number;
  name: string;
  class_id: number | null;
  class_grade: number | null;
  class_no: number | null;
  category: string;
  type: BoothType;
  manual_status: BoothStatus;
  ordering_paused: number;
  description: string;
  image_url: string | null;
  open_time: string;
  close_time: string;
  open_time_seconds: string;
  close_time_seconds: string;
  min_price: number | string | null;
  menu_count: number;
  floor_id: number | null;
  building_name: string | null;
  floor_level: number | null;
  zone_name: string | null;
  floor_label: string | null;
  location_x: number | null;
  location_y: number | null;
}

interface BoothStaffRow extends RowDataPacket {
  user_id: number;
  name: string;
  role: BoothStaffRole;
  class_name: string | null;
}

interface BoothMenuRow extends RowDataPacket {
  id: number;
  name: string;
  description: string | null;
  price: number | string;
  on_sale: number;
  sort_order: number;
  image_url: string | null;
}

interface IdRow extends RowDataPacket {
  id: number;
}

/** 부스 한 건 (반 · 위치 포함). 앱에 공개하는 부스만 골라요. */
const SELECT_DETAIL = `
  SELECT
    b.id,
    b.name,
    c.id AS class_id,
    c.grade AS class_grade,
    c.class_no,
    b.category,
    b.type,
    b.manual_status,
    b.ordering_paused,
    b.description,
    b.image_url,
    TIME_FORMAT(b.open_time, '%H:%i') AS open_time,
    TIME_FORMAT(b.close_time, '%H:%i') AS close_time,
    TIME_FORMAT(b.open_time, '%H:%i:%s') AS open_time_seconds,
    TIME_FORMAT(b.close_time, '%H:%i:%s') AS close_time_seconds,
    b.min_price,
    b.menu_count,
    f.id AS floor_id,
    bd.name AS building_name,
    f.level AS floor_level,
    z.name AS zone_name,
    f.label AS floor_label,
    bl.x AS location_x,
    bl.y AS location_y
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

/** 반장 · 캐셔. 반장은 반(school_members.class_id)으로, 캐셔는 부스 지정으로 찾아요. */
const SELECT_STAFF = `
  SELECT
    u.id AS user_id,
    COALESCE(u.name, sm.name) AS name,
    'class_leader' AS role,
    CONCAT(c.grade, '학년 ', c.class_no, '반') AS class_name
  FROM school_members sm
  JOIN users u
    ON u.school_member_id = sm.id AND u.deleted_at IS NULL
  JOIN classes c
    ON c.id = sm.class_id AND c.deleted_at IS NULL
  WHERE sm.class_id = ?
    AND sm.is_class_leader = TRUE
    AND sm.deleted_at IS NULL
    AND COALESCE(u.name, sm.name) IS NOT NULL
  UNION ALL
  SELECT
    u.id AS user_id,
    COALESCE(u.name, sm.name) AS name,
    'cashier' AS role,
    CONCAT(cc.grade, '학년 ', cc.class_no, '반') AS class_name
  FROM booth_cashiers bc
  JOIN users u
    ON u.id = bc.user_id AND u.deleted_at IS NULL
  LEFT JOIN school_members sm
    ON sm.id = u.school_member_id AND sm.deleted_at IS NULL
  LEFT JOIN classes cc
    ON cc.id = sm.class_id AND cc.deleted_at IS NULL
  WHERE bc.booth_id = ?
    AND bc.deleted_at IS NULL
    AND COALESCE(u.name, sm.name) IS NOT NULL
`;

/** 반장이 캐셔로도 지정돼 있으면 반장 하나만 남겨요. */
const STAFF_ROLE_ORDER: readonly BoothStaffRole[] = ['class_leader', 'cashier'];

function toBoothClass(row: BoothDetailRow): BoothClass | null {
  if (row.class_id === null || row.class_grade === null || row.class_no === null) {
    return null;
  }

  return {
    id: row.class_id,
    grade: row.class_grade,
    classNo: row.class_no,
    name: `${row.class_grade}학년 ${row.class_no}반`,
  };
}

function toBoothLocation(row: BoothDetailRow): BoothLocation | null {
  if (
    row.floor_id === null ||
    row.building_name === null ||
    row.floor_level === null ||
    row.floor_label === null ||
    row.location_x === null ||
    row.location_y === null
  ) {
    return null;
  }

  return {
    floorId: row.floor_id,
    building: row.building_name,
    floor: row.floor_level,
    zone: row.zone_name,
    label: row.zone_name === null ? row.floor_label : `${row.floor_label} ${row.zone_name}`,
    x: row.location_x,
    y: row.location_y,
  };
}

function toBoothDetail(row: BoothDetailRow, staff: BoothStaff[], now: Date): BoothDetail {
  return {
    id: row.id,
    name: row.name,
    class: toBoothClass(row),
    category: row.category,
    type: row.type,
    status: computeBoothStatus(
      {
        id: row.id,
        name: row.name,
        manualStatus: row.manual_status,
        orderingPaused: row.ordering_paused === 1,
        pausedAt: null,
        openTime: row.open_time_seconds,
        closeTime: row.close_time_seconds,
      },
      now,
    ),
    location: toBoothLocation(row),
    openTime: row.open_time,
    closeTime: row.close_time,
    minPrice: row.min_price === null ? null : Number(row.min_price),
    menuCount: row.menu_count,
    imageUrl: row.image_url,
    description: row.description,
    staff,
  };
}

/** 역할이 여러 개면 반장을 남기고, 반장 → 캐셔 순 · 이름 순으로 정렬해요. */
function toStaff(rows: BoothStaffRow[]): BoothStaff[] {
  const byUser = new Map<number, BoothStaffRow>();

  for (const row of rows) {
    const current = byUser.get(row.user_id);
    if (
      current === undefined ||
      STAFF_ROLE_ORDER.indexOf(row.role) < STAFF_ROLE_ORDER.indexOf(current.role)
    ) {
      byUser.set(row.user_id, row);
    }
  }

  return [...byUser.values()]
    .sort(
      (a, b) =>
        STAFF_ROLE_ORDER.indexOf(a.role) - STAFF_ROLE_ORDER.indexOf(b.role) ||
        a.name.localeCompare(b.name, 'ko') ||
        a.user_id - b.user_id,
    )
    .map((row) => ({ name: row.name, role: row.role, className: row.class_name }));
}

async function findStaff(boothId: number, classId: number | null): Promise<BoothStaff[]> {
  const [rows] = await getPool().execute<BoothStaffRow[]>(SELECT_STAFF, [classId, boothId]);

  return toStaff(rows);
}

/**
 * 앱에 보여 줄 부스 상세. 숨김 · 삭제 · 없는 부스면 null 이에요.
 * `now` 는 운영 상태(status)를 계산할 시각이에요. (기본: 지금)
 */
export async function findDetailById(
  boothId: number,
  now: Date = new Date(),
): Promise<BoothDetail | null> {
  const [rows] = await getPool().execute<BoothDetailRow[]>(
    `${SELECT_DETAIL}
     WHERE b.id = ?
       AND b.deleted_at IS NULL
       AND b.hidden = FALSE
     LIMIT 1`,
    [boothId],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  return toBoothDetail(row, await findStaff(row.id, row.class_id), now);
}

function toBoothSummary(row: BoothDetailRow, now: Date): BoothSummary {
  const detail = toBoothDetail(row, [], now);

  return {
    id: detail.id,
    name: detail.name,
    class: detail.class,
    category: detail.category,
    type: detail.type,
    status: detail.status,
    location: detail.location,
    openTime: detail.openTime,
    closeTime: detail.closeTime,
    minPrice: detail.minPrice,
    menuCount: detail.menuCount,
    imageUrl: detail.imageUrl,
  };
}

/**
 * 앱에 보여 줄 부스 요약 (QR 결제 화면의 `booth` · SRV-28).
 * 부스 상세와 같은 조회에 운영진만 빼고 돌려줘요. 숨김 · 삭제 · 없는 부스면 null 이에요.
 */
export async function findSummaryById(
  boothId: number,
  now: Date = new Date(),
): Promise<BoothSummary | null> {
  const [rows] = await getPool().execute<BoothDetailRow[]>(
    `${SELECT_DETAIL}
     WHERE b.id = ?
       AND b.deleted_at IS NULL
       AND b.hidden = FALSE
     LIMIT 1`,
    [boothId],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  return toBoothSummary(row, now);
}

/**
 * 앱에 보여 주는 부스인지 확인해 그 id 를 돌려줘요. 숨김 · 삭제 · 없는 부스면 null 이에요.
 */
export async function findVisibleBoothId(boothId: number): Promise<number | null> {
  const [rows] = await getPool().execute<IdRow[]>(
    `SELECT id
     FROM booths
     WHERE id = ?
       AND deleted_at IS NULL
       AND hidden = FALSE
     LIMIT 1`,
    [boothId],
  );

  return rows[0]?.id ?? null;
}

/**
 * 부스 메뉴. `sortOrder` 순서(같으면 id)로 돌려줘요.
 * `onSale` 을 주면 그 판매 상태의 메뉴만 골라요. 삭제된 메뉴는 빼요.
 */
export async function findMenus(boothId: number, onSale?: boolean): Promise<BoothMenu[]> {
  const conditions = ['booth_id = ?', 'deleted_at IS NULL'];
  const params: number[] = [boothId];

  if (onSale !== undefined) {
    conditions.push('on_sale = ?');
    params.push(onSale ? 1 : 0);
  }

  const [rows] = await getPool().execute<BoothMenuRow[]>(
    `SELECT id, name, description, price, on_sale, sort_order, image_url
     FROM menus
     WHERE ${conditions.join(' AND ')}
     ORDER BY sort_order, id`,
    params,
  );

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    price: Number(row.price),
    onSale: row.on_sale === 1,
    sortOrder: row.sort_order,
    imageUrl: row.image_url,
  }));
}
