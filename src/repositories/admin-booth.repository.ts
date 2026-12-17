import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type {
  BoothMenu,
  BoothStaffRole,
  BoothStatus,
  BoothType,
} from '../models/booth-detail.model.js';
import type {
  AdminBoothBoard,
  AdminBoothStaff,
  BoothLocationBody,
  CreateBoothBody,
  UpdateBoothBody,
} from '../models/admin-booth.model.js';
import { toBoothSummary, type BoothDetailRow } from './booth-detail.repository.js';
import { SELECT_BOOTH } from './booth-select.js';

/**
 * SRV-34: 백오피스 부스 관리 저장소.
 *
 * - 목록 · 상세는 앱 쪽 부스 조회(SRV-21 · SRV-23)와 **같은 SELECT**(`SELECT_BOOTH`)와
 *   **같은 변환**(`toBoothSummary`)을 써요. 그래야 목록 · 상세의 부스 모양이 앱과 어긋나지 않아요.
 *   다른 점은 숨김(`hidden`) · 삭제 안 된 부스를 모두 보여 주고, 관리 화면에만 필요한 칸을 더한다는 것뿐이에요.
 * - 상세는 지운 부스를 빼고, 숨김 부스는 보여 줘요. (관리 화면은 숨김 부스를 다시 공개해야 해요)
 * - 운영진은 그 반의 반장 + 그 부스의 캐셔예요. (SRV-23 과 같은 규칙에 `userId` · `studentNo` 를 더해요)
 * - 지금 쓰는 QR 은 아직 무효화되지 않은(`deactivated_at IS NULL`) 가장 최근 코드예요. (SRV-28 · SRV-32 와 같은 규칙)
 */

/** 목록 · 상세가 함께 쓰는 조회. 파생 테이블(SELECT_BOOTH)에 관리 화면용 칸을 더 붙여요. */
const ADMIN_BOOTH_SELECT = `
  SELECT
    base.*,
    b2.booth_code,
    b2.hidden,
    b2.featured_order,
    b2.paused_at,
    b2.edited_at,
    b2.edited_by_admin_id,
    ea.name AS edited_by_name,
    ea.email AS edited_by_email,
    (
      SELECT COUNT(*)
      FROM (
        SELECT u.id
        FROM school_members sm
        JOIN users u ON u.school_member_id = sm.id AND u.deleted_at IS NULL
        JOIN classes c2 ON c2.id = sm.class_id AND c2.deleted_at IS NULL
        WHERE sm.class_id = b2.class_id
          AND sm.is_class_leader = TRUE
          AND sm.deleted_at IS NULL
          AND COALESCE(u.name, sm.name) IS NOT NULL
        UNION
        SELECT u.id
        FROM booth_cashiers bc2
        JOIN users u ON u.id = bc2.user_id AND u.deleted_at IS NULL
        WHERE bc2.booth_id = b2.id
          AND bc2.deleted_at IS NULL
      ) staff_users
    ) AS staff_count
  FROM (${SELECT_BOOTH}) base
  JOIN booths b2 ON b2.id = base.id
  LEFT JOIN admin_accounts ea ON ea.id = b2.edited_by_admin_id
`;

export interface AdminBoothRow extends BoothDetailRow {
  booth_code: string;
  hidden: number;
  featured_order: number | null;
  paused_at: Date | null;
  edited_at: Date;
  edited_by_admin_id: number | null;
  edited_by_name: string | null;
  edited_by_email: string | null;
  /** 운영진 수 (반장 + 캐셔, 같은 사람은 한 번) */
  staff_count: number | string;
}

interface CountRow extends RowDataPacket {
  total: number | string;
}

interface BoothCodeRow extends RowDataPacket {
  booth_code: string;
}

interface IdRow extends RowDataPacket {
  id: number;
}

interface QrRow extends RowDataPacket {
  code: string;
  created_at: Date;
}

interface BoardRow extends RowDataPacket {
  id: number;
  created_at: Date;
  last_seen_at: Date;
}

interface StaffRow extends RowDataPacket {
  user_id: number;
  student_no: string | null;
  name: string;
  role: BoothStaffRole;
  class_name: string | null;
}

interface CashierRow extends RowDataPacket {
  user_id: number;
}

interface MenuRow extends RowDataPacket {
  id: number;
  name: string;
  description: string | null;
  price: number | string;
  on_sale: number;
  sort_order: number;
  image_url: string | null;
}

interface SettingRow extends RowDataPacket {
  default_open_time: string;
  default_close_time: string;
  block_old_qr: number;
}

/** 목록 거르기 (라우터가 검증한 값을 그대로 넘겨요) */
export interface AdminBoothListFilter {
  page: number;
  size: number;
  /** 그 학년 반 부스만 (특별 부스는 반이 없어서 빠져요) */
  grade?: number | undefined;
  classId?: number | undefined;
  hidden?: boolean | undefined;
  q?: string | undefined;
  /** 담당 부스만 보는 관리자(반장)의 범위. `null` 이면 모든 부스 */
  boothIds: readonly number[] | null;
}

/** 반 이름 표기 (예: `2학년 3반` · `2-3`) — 검색어가 이 모양인지 볼 때 써요. */
const CLASS_NAME_SQL = "CONCAT(b2c.grade, '학년 ', b2c.class_no, '반')";

function listConditions(filter: AdminBoothListFilter): {
  where: string;
  classJoin: boolean;
  params: (string | number)[];
} {
  const conditions = ['b2.deleted_at IS NULL'];
  const params: (string | number)[] = [];

  // 학년 · 반 검색은 반이 있어야 해서 classes 를 붙여요. (특별 부스는 반이 없어요)
  const needsClass = filter.grade !== undefined || filter.q !== undefined;

  if (filter.boothIds !== null) {
    if (filter.boothIds.length === 0) {
      // 담당 부스가 하나도 없으면 빈 목록이에요. (IN () 은 문법 오류라 0 = 1)
      conditions.push('1 = 0');
    } else {
      conditions.push(`b2.id IN (${filter.boothIds.map(() => '?').join(', ')})`);
      params.push(...filter.boothIds);
    }
  }

  if (filter.grade !== undefined) {
    conditions.push('b2c.grade = ?');
    params.push(filter.grade);
  }

  if (filter.classId !== undefined) {
    conditions.push('b2.class_id = ?');
    params.push(filter.classId);
  }

  if (filter.hidden !== undefined) {
    conditions.push('b2.hidden = ?');
    params.push(filter.hidden ? 1 : 0);
  }

  if (filter.q !== undefined && filter.q !== '') {
    const like = `%${filter.q}%`;
    // 부스 이름 · 부스 코드 · 반 이름(`2학년 3반`) · 반 번호(`2-3`)
    conditions.push(
      `(b2.name LIKE ? OR b2.booth_code LIKE ? OR ${CLASS_NAME_SQL} LIKE ?
        OR CONCAT(b2c.grade, '-', b2c.class_no) LIKE ?)`,
    );
    params.push(like, like, like, like);
  }

  return { where: conditions.join(' AND '), classJoin: needsClass, params };
}

/** 목록 · 개수가 함께 쓰는 반 조회. 검색 · 학년 거를 때만 붙어요. */
const LIST_CLASS_JOIN = ' LEFT JOIN classes b2c ON b2c.id = b2.class_id AND b2c.deleted_at IS NULL';

/** 부스 목록 (페이지). `total` 은 거르기 조건에 맞는 전체 개수예요. */
export async function findAdminBooths(
  filter: AdminBoothListFilter,
): Promise<{ total: number; rows: AdminBoothRow[] }> {
  const { where, classJoin, params } = listConditions(filter);
  const classJoinSql = classJoin ? LIST_CLASS_JOIN : '';

  const [counts] = await getPool().execute<CountRow[]>(
    `SELECT COUNT(*) AS total
     FROM (${SELECT_BOOTH}) base
     JOIN booths b2 ON b2.id = base.id${classJoinSql}
     WHERE ${where}`,
    params,
  );

  const [rows] = await getPool().execute<AdminBoothRow[]>(
    `${ADMIN_BOOTH_SELECT}${classJoinSql}
     WHERE ${where}
     ORDER BY (b2.featured_order IS NULL), b2.featured_order, b2.name, b2.id
     LIMIT ? OFFSET ?`,
    [...params, filter.size, (filter.page - 1) * filter.size],
  );

  return { total: Number(counts[0]?.total ?? 0), rows };
}

/**
 * 부스 한 줄. 지운 부스면 null 이에요. (숨김 부스는 보여 줘요)
 * `connection` 은 같은 트랜잭션에서 읽을 때만 넘겨요. 잠금은 `lockBoothRow` 로 따로 걸어요.
 * (파생 테이블 · LEFT JOIN 이 섞인 조회에 FOR UPDATE 를 붙이면 MySQL 이 잠글 행을 고르지 못해요)
 */
export async function findAdminBooth(
  boothId: number,
  connection?: PoolConnection,
): Promise<AdminBoothRow | null> {
  const [rows] = await (connection ?? getPool()).execute<AdminBoothRow[]>(
    `${ADMIN_BOOTH_SELECT}
     WHERE base.id = ?
       AND b2.deleted_at IS NULL
     LIMIT 1`,
    [boothId],
  );

  return rows[0] ?? null;
}

/**
 * 부스 행을 잠가요. (수정 · 캐셔 · QR — 같은 부스에 동시에 들어온 요청을 줄 세워요)
 * 없거나 지운 부스면 false 예요.
 */
export async function lockBoothRow(connection: PoolConnection, boothId: number): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    'SELECT id FROM booths WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
    [boothId],
  );

  return rows.length > 0;
}

/** 반장 · 캐셔 (userId · studentNo 포함). 반장 → 캐셔 순 · 이름 순이에요. */
export async function findAdminStaff(
  boothId: number,
  classId: number | null,
): Promise<AdminBoothStaff[]> {
  const [rows] = await getPool().execute<StaffRow[]>(
    `SELECT
       u.id AS user_id,
       sm.student_no,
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
       sm.student_no,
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
       AND COALESCE(u.name, sm.name) IS NOT NULL`,
    [classId, boothId],
  );

  const byUser = new Map<number, StaffRow>();
  for (const row of rows) {
    const current = byUser.get(row.user_id);
    // 반장이 캐셔로도 들어 있으면 반장 하나만 남겨요. (SRV-23 toStaff 과 같은 규칙)
    if (current === undefined || (current.role === 'cashier' && row.role === 'class_leader')) {
      byUser.set(row.user_id, row);
    }
  }

  return [...byUser.values()]
    .sort(
      (a, b) =>
        (a.role === b.role ? 0 : a.role === 'class_leader' ? -1 : 1) ||
        a.name.localeCompare(b.name, 'ko') ||
        a.user_id - b.user_id,
    )
    .map((row) => ({
      userId: row.user_id,
      studentNo: row.student_no,
      name: row.name,
      role: row.role,
      className: row.class_name,
    }));
}

/** 부스 메뉴 (판매 중지 포함, 표시 순서). 관리 화면은 품절 메뉴도 고쳐야 해요. */
export async function findBoothMenus(boothId: number): Promise<BoothMenu[]> {
  const [rows] = await getPool().execute<MenuRow[]>(
    `SELECT id, name, description, price, on_sale, sort_order, image_url
     FROM menus
     WHERE booth_id = ? AND deleted_at IS NULL
     ORDER BY sort_order, id`,
    [boothId],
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

/** 지금 쓰는 QR 코드 (없으면 null) */
export async function findActiveQr(
  boothId: number,
  connection?: PoolConnection,
): Promise<{ code: string; issuedAt: Date } | null> {
  const [rows] = await (connection ?? getPool()).execute<QrRow[]>(
    `SELECT code, created_at
     FROM booth_qr_codes
     WHERE booth_id = ?
       AND deactivated_at IS NULL
       AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [boothId],
  );

  return rows[0] ? { code: rows[0].code, issuedAt: rows[0].created_at } : null;
}

/** 그 부스에 연결된(폐기 · 삭제 안 된) 메뉴판 기기. 없으면 null */
export async function findBoardDevice(boothId: number): Promise<AdminBoothBoard | null> {
  const [rows] = await getPool().execute<BoardRow[]>(
    `SELECT id, created_at, last_seen_at
     FROM board_devices
     WHERE booth_id = ?
       AND revoked_at IS NULL
       AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [boothId],
  );

  const row = rows[0];

  return row
    ? {
        deviceId: row.id,
        connectedAt: row.created_at.toISOString(),
        lastSeenAt: row.last_seen_at.toISOString(),
      }
    : null;
}

/** 지금 부스 코드 (없으면 null) */
export async function findBoothCode(boothId: number): Promise<string | null> {
  const [rows] = await getPool().execute<BoothCodeRow[]>(
    `SELECT booth_code FROM booths WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
    [boothId],
  );

  return rows[0]?.booth_code ?? null;
}

/**
 * 이 부스 코드를 쓰는 부스가 있는지. **지운 부스도 함께** 봐요.
 * (같은 코드가 다시 나오면 지운 부스의 옛 메뉴판이 엉뚱한 부스에 붙을 수 있어요)
 */
export async function boothCodeExists(code: string, connection?: PoolConnection): Promise<boolean> {
  const [rows] = await (connection ?? getPool()).execute<IdRow[]>(
    'SELECT id FROM booths WHERE booth_code = ? LIMIT 1',
    [code],
  );

  return rows.length > 0;
}

/**
 * 그 반에 이미 (지우지 않은) 부스가 있는지. `excludeBoothId` 는 지금 고치는 부스예요.
 * 같은 반 부스가 둘이면 앱의 반장 · 캐셔 범위가 어긋나요. (ERD: 한 반에 부스 하나)
 */
export async function findBoothIdByClass(
  classId: number,
  excludeBoothId: number | null,
  connection: PoolConnection,
): Promise<number | null> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM booths
     WHERE class_id = ?
       AND deleted_at IS NULL
       ${excludeBoothId === null ? '' : 'AND id <> ?'}
     LIMIT 1`,
    excludeBoothId === null ? [classId] : [classId, excludeBoothId],
  );

  return rows[0]?.id ?? null;
}

/**
 * 반 행을 잠가요. 없는 반(지운 반 포함)이면 false 예요.
 * 한 반에 부스를 하나만 만들도록, 같은 반의 부스 만들기 · 옮기기를 이 잠금으로 줄 세워요.
 */
export async function lockClass(connection: PoolConnection, classId: number): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    'SELECT id FROM classes WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
    [classId],
  );

  return rows.length > 0;
}

/** 층이 있는지 (위치를 등록할 때) */
export async function floorExists(connection: PoolConnection, floorId: number): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    'SELECT id FROM floors WHERE id = ? AND deleted_at IS NULL LIMIT 1',
    [floorId],
  );

  return rows.length > 0;
}

/** 구역이 그 층에 있는지 */
export async function zoneExists(
  connection: PoolConnection,
  zoneId: number,
  floorId: number,
): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    'SELECT id FROM zones WHERE id = ? AND floor_id = ? AND deleted_at IS NULL LIMIT 1',
    [zoneId, floorId],
  );

  return rows.length > 0;
}

/** 지금 설정의 기본 운영 시간 · 이전 QR 막기 여부. 설정 행이 없으면 마이그레이션 기본값을 써요. */
export async function findSettingDefaults(
  connection?: PoolConnection,
): Promise<{ defaultOpenTime: string; defaultCloseTime: string; blockOldQr: boolean }> {
  const [rows] = await (connection ?? getPool()).execute<SettingRow[]>(
    `SELECT TIME_FORMAT(default_open_time, '%H:%i') AS default_open_time,
            TIME_FORMAT(default_close_time, '%H:%i') AS default_close_time,
            block_old_qr
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1${connection ? ' FOR UPDATE' : ''}`,
  );

  const row = rows[0];

  return {
    // migrations/025 의 DEFAULT 와 같아요. (행사 설정 행은 마이그레이션이 반드시 하나 넣어요)
    defaultOpenTime: row?.default_open_time ?? '10:00',
    defaultCloseTime: row?.default_close_time ?? '15:00',
    blockOldQr: row ? row.block_old_qr === 1 : true,
  };
}

export interface NewBoothRow {
  classId: number | null;
  name: string;
  category: string;
  type: BoothType;
  openTime: string;
  closeTime: string;
  description: string;
  boothCode: string;
}

/**
 * 부스를 만들어요. 새 부스는 숨김 · 준비 중으로 시작해요. (API 문서 POST 응답)
 * 만든 관리자를 마지막 저장 관리자로 함께 남겨요. (응답의 `updatedBy` — 수정의 낙관적 잠금 기준)
 */
export async function insertBooth(
  connection: PoolConnection,
  booth: NewBoothRow,
  adminId: number,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO booths
       (class_id, name, category, type, manual_status, hidden,
        open_time, close_time, description, booth_code,
        edited_at, edited_by_admin_id)
     VALUES (?, ?, ?, ?, 'preparing', TRUE, ?, ?, ?, ?,
             CURRENT_TIMESTAMP(3), ?)`,
    [
      booth.classId,
      booth.name,
      booth.category,
      booth.type,
      booth.openTime,
      booth.closeTime,
      booth.description,
      booth.boothCode,
      adminId,
    ],
  );

  return result.insertId;
}

/** 부스를 처음 만들 때의 운영 시간 (보내지 않은 칸은 설정의 기본값) */
export function boothTimes(
  body: Pick<CreateBoothBody, 'openTime' | 'closeTime'>,
  defaults: { defaultOpenTime: string; defaultCloseTime: string },
): { openTime: string; closeTime: string } {
  return {
    openTime: body.openTime ?? defaults.defaultOpenTime,
    closeTime: body.closeTime ?? defaults.defaultCloseTime,
  };
}

/** PATCH 로 바뀌는 부스 칸. 값이 있는 칸만 UPDATE 해요. */
export interface BoothUpdateFields {
  classId?: number | null;
  name?: string;
  category?: string;
  type?: BoothType;
  openTime?: string;
  closeTime?: string;
  description?: string;
  hidden?: boolean;
  manualStatus?: BoothStatus;
  featuredOrder?: number | null;
  imageUrl?: string;
}

const UPDATE_COLUMNS: Record<keyof BoothUpdateFields, string> = {
  classId: 'class_id',
  name: 'name',
  category: 'category',
  type: 'type',
  openTime: 'open_time',
  closeTime: 'close_time',
  description: 'description',
  hidden: 'hidden',
  manualStatus: 'manual_status',
  featuredOrder: 'featured_order',
  imageUrl: 'image_url',
};

/**
 * 부스 칸을 바꾸고 마지막 저장 시각 · 관리자를 남겨요.
 * (PATCH 의 낙관적 잠금이 이 `edited_at` 을 써요 — migrations/014 의 edited_at · edited_by_admin_id)
 */
export async function updateBooth(
  connection: PoolConnection,
  boothId: number,
  fields: BoothUpdateFields,
  adminId: number,
): Promise<void> {
  const keys = Object.keys(fields) as (keyof BoothUpdateFields)[];

  if (keys.length === 0) {
    // 저장한 관리자만 남겨요. (사진 · 위치처럼 부스 행 밖을 바꾼 경우)
    await connection.execute(
      `UPDATE booths SET edited_at = CURRENT_TIMESTAMP(3), edited_by_admin_id = ? WHERE id = ?`,
      [adminId, boothId],
    );
    return;
  }

  const assignments = keys.map((key) => `${UPDATE_COLUMNS[key]} = ?`);
  const values = keys.map((key) => {
    const value = fields[key];
    // mysql2 는 boolean 을 1 · 0 으로 보내요. undefined 는 스키마상 없지만 안전하게 null 로.
    return typeof value === 'boolean' ? (value ? 1 : 0) : (value ?? null);
  });

  await connection.execute(
    `UPDATE booths
     SET ${assignments.join(', ')},
         edited_at = CURRENT_TIMESTAMP(3),
         edited_by_admin_id = ?
     WHERE id = ?`,
    [...values, adminId, boothId],
  );
}

/**
 * 이 부스의 지금 위치 (지우지 않은 행). 없으면 null 이에요.
 * 부스당 살아 있는 위치는 하나예요. (ERD 규칙 30 — 기존 행이 있으면 갱신해요)
 */
export async function findLiveLocation(
  connection: PoolConnection,
  boothId: number,
): Promise<{ id: number; floorId: number; zoneId: number | null; x: number; y: number } | null> {
  const [rows] = await connection.execute<
    (RowDataPacket & {
      id: number;
      floor_id: number;
      zone_id: number | null;
      x: number | string;
      y: number | string;
    })[]
  >(
    `SELECT id, floor_id, zone_id, x, y
     FROM booth_locations
     WHERE booth_id = ? AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [boothId],
  );

  const row = rows[0];

  return row
    ? { id: row.id, floorId: row.floor_id, zoneId: row.zone_id, x: Number(row.x), y: Number(row.y) }
    : null;
}

/**
 * 부스 위치를 남겨요. 살아 있는 위치 행이 있으면 **그 행을 갱신**하고, 없을 때만 새로 넣어요.
 * (ERD 규칙 30 — 부스당 살아 있는 위치 1개)
 */
export async function upsertBoothLocation(
  connection: PoolConnection,
  boothId: number,
  location: BoothLocationBody,
): Promise<void> {
  const live = await findLiveLocation(connection, boothId);

  if (live === null) {
    await insertBoothLocation(connection, boothId, location);
    return;
  }

  await connection.execute(
    `UPDATE booth_locations
     SET floor_id = ?, zone_id = ?, x = ?, y = ?
     WHERE id = ?`,
    [location.floorId, location.zoneId ?? null, location.x, location.y, live.id],
  );

  // 예전에 둘 이상 생긴 부스도 이 기회에 하나만 남겨요. (가장 최근 행만 살려요)
  await connection.execute(
    `UPDATE booth_locations
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE booth_id = ?
       AND deleted_at IS NULL
       AND id <> ?`,
    [boothId, live.id],
  );
}

/** 부스 위치를 새로 남겨요. (가장 최근 위치를 써요 — SRV-23 상세와 같은 규칙) */
export async function insertBoothLocation(
  connection: PoolConnection,
  boothId: number,
  location: BoothLocationBody,
): Promise<void> {
  await connection.execute(
    `INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y)
     VALUES (?, ?, ?, ?, ?)`,
    [boothId, location.floorId, location.zoneId ?? null, location.x, location.y],
  );
}

/** 부스 위치를 지워요(소프트 삭제). 지도 · 상세는 지우지 않은 최근 위치만 봐요. */
export async function clearBoothLocations(
  connection: PoolConnection,
  boothId: number,
): Promise<void> {
  await connection.execute(
    `UPDATE booth_locations
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE booth_id = ?
       AND deleted_at IS NULL`,
    [boothId],
  );
}

/** 지금 캐셔로 지정된 회원 id */
export async function findCashierUserIds(
  connection: PoolConnection,
  boothId: number,
): Promise<number[]> {
  const [rows] = await connection.execute<CashierRow[]>(
    `SELECT user_id
     FROM booth_cashiers
     WHERE booth_id = ? AND deleted_at IS NULL
     FOR UPDATE`,
    [boothId],
  );

  return rows.map((row) => row.user_id);
}

/**
 * 캐셔로 지정할 회원 행을 `id` 순으로 잠그고, 실제로 살아 있는(지우지 않은) 회원 id 를 돌려줘요.
 *
 * 결제 · 캐셔 지정이 같은 순서(사용자 → 부스)로 잠그게 해서, 캐셔 지정과 탈퇴(soft delete)가
 * 동시에 와도 살아 있는 캐셔 행이 남지 않게 해요. (ERD 규칙 2 · 33)
 * 잠금을 기다리는 사이 탈퇴한 회원은 여기서 빠져요. (FK 는 deleted_at 을 보지 않아요)
 */
export async function lockUsers(
  connection: PoolConnection,
  userIds: readonly number[],
): Promise<number[]> {
  if (userIds.length === 0) {
    return [];
  }

  const sorted = [...new Set(userIds)].sort((a, b) => a - b);

  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id FROM users
     WHERE id IN (${sorted.map(() => '?').join(', ')}) AND deleted_at IS NULL
     ORDER BY id
     FOR UPDATE`,
    sorted,
  );

  return rows.map((row) => row.id);
}

/**
 * 그 반의 반장 회원 id (앱 계정이 살아 있는 사람만).
 * 반장은 반장 플래그에서 계산해서 `booth_cashiers` 에 넣지 않아요. (ERD 캐셔 규칙)
 */
export async function findClassLeaderUserIds(
  connection: PoolConnection,
  classId: number | null,
): Promise<number[]> {
  if (classId === null) {
    return [];
  }

  const [rows] = await connection.execute<IdRow[]>(
    `SELECT u.id
     FROM school_members sm
     JOIN users u
       ON u.school_member_id = sm.id AND u.deleted_at IS NULL
     JOIN classes c
       ON c.id = sm.class_id AND c.deleted_at IS NULL
     WHERE sm.class_id = ?
       AND sm.is_class_leader = TRUE
       AND sm.deleted_at IS NULL
       AND COALESCE(u.name, sm.name) IS NOT NULL`,
    [classId],
  );

  return rows.map((row) => row.id);
}

/** 캐셔 지정을 해제해요(소프트 삭제). `releaseUserIds` 에 있는 사람만 해제해요. */
export async function releaseCashiers(
  connection: PoolConnection,
  boothId: number,
  releaseUserIds: readonly number[],
): Promise<void> {
  if (releaseUserIds.length === 0) {
    return;
  }

  await connection.execute(
    `UPDATE booth_cashiers
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE booth_id = ?
       AND deleted_at IS NULL
       AND user_id IN (${releaseUserIds.map(() => '?').join(', ')})`,
    [boothId, ...releaseUserIds],
  );
}

/** 캐셔를 지정해요. 지정한 관리자를 함께 남겨요. (booth_cashiers.assigned_by_admin_id) */
export async function assignCashiers(
  connection: PoolConnection,
  boothId: number,
  userIds: readonly number[],
  adminId: number,
): Promise<void> {
  if (userIds.length === 0) {
    return;
  }

  const values = userIds.map(() => '(?, ?, ?)').join(', ');
  const params = userIds.flatMap((userId) => [boothId, userId, adminId]);

  await connection.execute(
    `INSERT INTO booth_cashiers (booth_id, user_id, assigned_by_admin_id)
     VALUES ${values}`,
    params,
  );
}

/** QR 코드를 발급해요. 발급한 관리자를 함께 남겨요. */
export async function insertQrCode(
  connection: PoolConnection,
  boothId: number,
  code: string,
  adminId: number,
): Promise<{ id: number; issuedAt: Date }> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO booth_qr_codes (booth_id, code, issued_by_admin_id)
     VALUES (?, ?, ?)`,
    [boothId, code, adminId],
  );

  const [rows] = await connection.execute<QrRow[]>(
    'SELECT code, created_at FROM booth_qr_codes WHERE id = ?',
    [result.insertId],
  );

  return { id: result.insertId, issuedAt: rows[0]?.created_at ?? new Date() };
}

/** 이전 QR 을 모두 막아요. (설정 `block_old_qr` 이 켜져 있을 때) */
export async function deactivateOtherQrCodes(
  connection: PoolConnection,
  boothId: number,
  keepQrId: number,
): Promise<void> {
  await connection.execute(
    `UPDATE booth_qr_codes
     SET deactivated_at = CURRENT_TIMESTAMP(3)
     WHERE booth_id = ?
       AND deactivated_at IS NULL
       AND deleted_at IS NULL
       AND id <> ?`,
    [boothId, keepQrId],
  );
}

/** 이 코드가 부스 QR 발급 이력에 이미 있는지 (비활성 · 지운 이력까지 — ERD 규칙 28) */
export async function qrCodeInHistory(connection: PoolConnection, code: string): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    'SELECT id FROM booth_qr_codes WHERE code = ? LIMIT 1',
    [code],
  );

  return rows.length > 0;
}

/** 목록 · 상세의 한 줄을 API 모양으로 바꿔요. */
export function toAdminBoothListItem(row: AdminBoothRow, now: Date = new Date()) {
  return {
    ...toBoothSummary(row, now),
    boothCode: row.booth_code,
    hidden: row.hidden === 1,
    manualStatus: row.manual_status,
    orderingPaused: row.ordering_paused === 1,
    staffCount: Number(row.staff_count),
    updatedAt: row.edited_at.toISOString(),
  };
}

/** 상세의 마지막 저장 관리자 (이름이 없으면 이메일 — SRV-42 updatedBy 와 같은 규칙) */
export function toAdminBoothEditor(row: AdminBoothRow) {
  return row.edited_by_admin_id === null
    ? null
    : {
        adminId: row.edited_by_admin_id,
        name: row.edited_by_name ?? row.edited_by_email ?? '',
      };
}

/** 수정 요청 본문 → 부스 칸 (보낸 칸만) */
export function toBoothUpdateFields(body: UpdateBoothBody): BoothUpdateFields {
  const fields: BoothUpdateFields = {};

  if (body.classId !== undefined) fields.classId = body.classId;
  if (body.name !== undefined) fields.name = body.name;
  if (body.category !== undefined) fields.category = body.category;
  if (body.type !== undefined) fields.type = body.type;
  if (body.openTime !== undefined) fields.openTime = body.openTime;
  if (body.closeTime !== undefined) fields.closeTime = body.closeTime;
  if (body.description !== undefined) fields.description = body.description;
  if (body.hidden !== undefined) fields.hidden = body.hidden;
  if (body.manualStatus !== undefined) fields.manualStatus = body.manualStatus;
  if (body.featuredOrder !== undefined) fields.featuredOrder = body.featuredOrder;

  return fields;
}
