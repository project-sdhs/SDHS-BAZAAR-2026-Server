import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type {
  AdminPaymentLine,
  AdminPaymentStats,
  PaymentSource,
  PaymentStatus,
} from '../models/admin-payment.model.js';
import { PAYMENTS_EXPORT_MAX_ROWS } from '../models/admin-payment.model.js';

/**
 * SRV-41: 결제 내역 · 집계 SQL
 *
 * 결제 한 건은 `payments` · `booths` · `users` · (`school_members` · `classes`) · `payment_items` 를
 * 붙여 읽어요. 결제는 지워지지 않고 부스 · 회원이 soft delete 되어도 내역은 남아야 해서
 * 부스 · 회원은 LEFT JOIN 으로 붙여요. (지운 회원의 이름은 익명화된 값이 그대로 나와요)
 *
 * 목록은 페이지를 먼저 골라 id 만 가져오고(`findPaymentIds`), 그 id 들의 메뉴 줄을 한 번에 읽어요.
 * 메뉴 줄까지 조인한 채로 LIMIT 을 걸면 한 결제가 여러 줄로 늘어나 페이지가 어긋나기 때문이에요.
 *
 * 범위(scope)가 있는 화면(반장)을 위해 `boothIds` 로 부스를 좁힐 수 있어요.
 * 반장은 자기 반 부스 결제만 보고, 관리자 · 선생님은 `boothIds: null`(전체)로 불러요.
 */

/* ─────────────────────────── 조건 만들기 ─────────────────────────── */

export interface AdminPaymentFilter {
  /** 결제일 (`payments.business_date`, 한국 날짜 YYYY-MM-DD) */
  businessDate: string;
  /** 부스로 거르기 */
  boothId?: number | undefined;
  /** 담당 부스 범위. null 이면 전체 (관리자 · 선생님) */
  boothIds: readonly number[] | null;
  status?: PaymentStatus | undefined;
  /** 구매자 이름 · 학번 · 부스 이름 검색 */
  q?: string | undefined;
}

/** LIKE 검색어에서 `%` · `_` · `\` 를 글자 그대로 찾게 해요. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** 목록 · 개수 · 통계 · CSV 가 같은 테이블을 보게 해요. */
const PAYMENT_FROM = `FROM payments p
     JOIN booths b
       ON b.id = p.booth_id
     LEFT JOIN users u
       ON u.id = p.user_id
     LEFT JOIN school_members sm
       ON sm.id = u.school_member_id
      AND sm.deleted_at IS NULL
     LEFT JOIN classes c
       ON c.id = sm.class_id
      AND c.deleted_at IS NULL`;

/**
 * 조건을 만들어요.
 *
 * `includeStatus` 를 끄면 상태 필터만 빼요. (통계는 상태 필터와 상관없이 같은 날짜 · 부스 · 검색으로 세요)
 */
function paymentWhere(
  filter: AdminPaymentFilter,
  { includeStatus = true }: { includeStatus?: boolean } = {},
): { where: string; params: (string | number)[] } {
  const conditions = ['p.deleted_at IS NULL', 'p.business_date = ?'];
  const params: (string | number)[] = [filter.businessDate];

  if (filter.boothId !== undefined) {
    conditions.push('p.booth_id = ?');
    params.push(filter.boothId);
  }

  if (filter.boothIds !== null) {
    if (filter.boothIds.length === 0) {
      conditions.push('1 = 0');
    } else {
      conditions.push(`p.booth_id IN (${filter.boothIds.map(() => '?').join(', ')})`);
      params.push(...filter.boothIds);
    }
  }

  if (includeStatus && filter.status !== undefined) {
    conditions.push('p.status = ?');
    params.push(filter.status);
  }

  const q = filter.q?.trim();
  if (q !== undefined && q.length > 0) {
    const like = `%${escapeLike(q)}%`;
    conditions.push('(u.name LIKE ? OR sm.student_no LIKE ? OR b.name LIKE ?)');
    params.push(like, like, like);
  }

  return { where: conditions.join(' AND '), params };
}

/* ─────────────────────────── 목록 ─────────────────────────── */

/** 목록 · CSV 한 줄로 읽은 결제 (메뉴 줄은 따로 붙여요) */
interface AdminPaymentRow extends RowDataPacket {
  id: number;
  payment_no: number;
  total_amount: string | number;
  paid_at: Date;
  status: PaymentStatus;
  source: PaymentSource;
  refunded_at: Date | null;
  booth_id: number;
  booth_name: string;
  user_id: number;
  buyer_name: string | null;
  student_no: string | null;
  grade: number | null;
  class_no: number | null;
  menu_id: number | null;
  menu_name: string | null;
  unit_price: string | number | null;
  quantity: number | null;
  amount: string | number | null;
}

interface IdRow extends RowDataPacket {
  id: number;
}

/** 결제 내역 한 건 (서비스가 API 모양으로 바꿔요) */
export interface AdminPaymentRecord {
  id: number;
  no: number;
  total: number;
  /** 결제 시각 (UTC ISO 8601) */
  paidAt: string;
  status: PaymentStatus;
  source: PaymentSource;
  refundedAt: string | null;
  booth: { id: number; name: string };
  userId: number;
  buyerName: string | null;
  studentNo: string | null;
  grade: number | null;
  classNo: number | null;
  items: AdminPaymentLine[];
}

/** 목록에 넣을 결제 id 를 최근 결제 순으로 골라요. */
export async function findPaymentIds(
  filter: AdminPaymentFilter,
  { limit, offset }: { limit: number; offset: number },
): Promise<number[]> {
  const { where, params } = paymentWhere(filter);

  const [rows] = await getPool().execute<IdRow[]>(
    `SELECT p.id
     ${PAYMENT_FROM}
     WHERE ${where}
     ORDER BY p.paid_at DESC, p.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );

  return rows.map((row) => row.id);
}

/** 같은 조건의 전체 건수 (페이지의 total) */
export async function countPayments(filter: AdminPaymentFilter): Promise<number> {
  const { where, params } = paymentWhere(filter);

  const [rows] = await getPool().execute<(RowDataPacket & { total: number | string })[]>(
    `SELECT COUNT(*) AS total
     ${PAYMENT_FROM}
     WHERE ${where}`,
    params,
  );

  return Number(rows[0]?.total ?? 0);
}

/**
 * 결제 통계 — 완료 결제 수 · 금액 · 메뉴판 QR 비율 · 환불 건수.
 *
 * 상태 필터는 빼고 같은 날짜 · 부스 · 검색 조건으로 세요. (화면 위쪽 요약은 항상 그날 전체를 보여 줘요)
 */
export async function findPaymentStats(filter: AdminPaymentFilter): Promise<AdminPaymentStats> {
  const { where, params } = paymentWhere(filter, { includeStatus: false });

  interface StatsRow extends RowDataPacket {
    completed_count: number | string | null;
    completed_amount: number | string | null;
    board_count: number | string | null;
    refund_count: number | string | null;
  }

  const [rows] = await getPool().execute<StatsRow[]>(
    `SELECT
       SUM(CASE WHEN p.status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
       SUM(CASE WHEN p.status = 'completed' THEN p.total_amount ELSE 0 END) AS completed_amount,
       SUM(CASE WHEN p.status = 'completed' AND p.source = 'board' THEN 1 ELSE 0 END) AS board_count,
       SUM(CASE WHEN p.status = 'refunded' THEN 1 ELSE 0 END) AS refund_count
     ${PAYMENT_FROM}
     WHERE ${where}`,
    params,
  );

  const row = rows[0];
  const count = Number(row?.completed_count ?? 0);
  const boardCount = Number(row?.board_count ?? 0);

  return {
    count,
    amount: Number(row?.completed_amount ?? 0),
    // 소수 둘째 자리까지 (0.64 = 64%). 결제가 없으면 0
    boardRatio: count === 0 ? 0 : Math.round((boardCount / count) * 100) / 100,
    refundCount: Number(row?.refund_count ?? 0),
  };
}

/**
 * 결제 id 들의 내역을 메뉴 줄까지 읽어요. (넘긴 순서와 상관없이 최근 결제 순으로 돌려줘요)
 *
 * `connection` 을 넘기면 그 트랜잭션 안에서 읽어요. (환불 응답을 커밋 전에 만들 때)
 */
export async function findPaymentsByIds(
  ids: readonly number[],
  connection?: PoolConnection,
): Promise<AdminPaymentRecord[]> {
  if (ids.length === 0) {
    return [];
  }

  const executor = connection ?? getPool();

  const [rows] = await executor.query<AdminPaymentRow[]>(
    `SELECT
       p.id,
       p.payment_no,
       p.total_amount,
       p.paid_at,
       p.status,
       p.source,
       (
         SELECT MAX(pr.created_at)
         FROM payment_refunds pr
         WHERE pr.payment_id = p.id
           AND pr.deleted_at IS NULL
       ) AS refunded_at,
       b.id AS booth_id,
       b.name AS booth_name,
       p.user_id,
       u.name AS buyer_name,
       sm.student_no,
       c.grade,
       c.class_no,
       i.menu_id,
       i.menu_name,
       i.unit_price,
       i.quantity,
       i.amount
     FROM payments p
     JOIN booths b
       ON b.id = p.booth_id
     LEFT JOIN users u
       ON u.id = p.user_id
     LEFT JOIN school_members sm
       ON sm.id = u.school_member_id
      AND sm.deleted_at IS NULL
     LEFT JOIN classes c
       ON c.id = sm.class_id
      AND c.deleted_at IS NULL
     LEFT JOIN payment_items i
       ON i.payment_id = p.id
      AND i.deleted_at IS NULL
     WHERE p.id IN (?)
       AND p.deleted_at IS NULL
     ORDER BY p.paid_at DESC, p.id DESC, i.line_no, i.id`,
    [ids],
  );

  return groupPayments(rows);
}

/** 같은 결제의 메뉴 줄을 한 결제로 모아요. (위 쿼리는 결제 순으로 정렬돼 있어요) */
function groupPayments(rows: readonly AdminPaymentRow[]): AdminPaymentRecord[] {
  const payments = new Map<number, AdminPaymentRecord>();

  for (const row of rows) {
    let payment = payments.get(row.id);

    if (!payment) {
      payment = {
        id: row.id,
        no: row.payment_no,
        total: Number(row.total_amount),
        paidAt: row.paid_at.toISOString(),
        status: row.status,
        source: row.source,
        refundedAt: row.refunded_at === null ? null : row.refunded_at.toISOString(),
        booth: { id: row.booth_id, name: row.booth_name },
        userId: row.user_id,
        buyerName: row.buyer_name,
        studentNo: row.student_no,
        grade: row.grade,
        classNo: row.class_no,
        items: [],
      };
      payments.set(row.id, payment);
    }

    if (row.menu_id !== null && row.menu_name !== null && row.quantity !== null) {
      payment.items.push({
        menuId: row.menu_id,
        name: row.menu_name,
        unitPrice: Number(row.unit_price ?? 0),
        quantity: row.quantity,
        amount: Number(row.amount ?? 0),
      });
    }
  }

  return [...payments.values()];
}

/** CSV — 같은 조건의 결제를 최근 결제 순으로 (최대 PAYMENTS_EXPORT_MAX_ROWS 건) */
export async function findPaymentsForExport(
  filter: AdminPaymentFilter,
): Promise<AdminPaymentRecord[]> {
  const { where, params } = paymentWhere(filter);

  const [rows] = await getPool().execute<IdRow[]>(
    `SELECT p.id
     ${PAYMENT_FROM}
     WHERE ${where}
     ORDER BY p.paid_at DESC, p.id DESC
     LIMIT ?`,
    [...params, PAYMENTS_EXPORT_MAX_ROWS],
  );

  return findPaymentsByIds(rows.map((row) => row.id));
}

/* ─────────────────────────── 순위 ─────────────────────────── */

interface RankingRow extends RowDataPacket {
  booth_id: number;
  booth_name: string;
  payment_count: number | string;
  amount: number | string;
}

/**
 * 그날 부스별 순위 — 완료 결제만 세요. (환불된 결제는 빼요)
 *
 * 정렬은 금액 큰 순 → 결제 많은 순 → 부스 id 순이에요. (`rank` 는 서비스가 1부터 붙여요)
 */
export async function findRanking(
  businessDate: string,
  boothIds: readonly number[] | null,
): Promise<{ boothId: number; boothName: string; paymentCount: number; amount: number }[]> {
  if (boothIds !== null && boothIds.length === 0) {
    return [];
  }

  const conditions = ['p.deleted_at IS NULL', 'p.business_date = ?', "p.status = 'completed'"];
  const params: (string | number)[] = [businessDate];

  if (boothIds !== null) {
    conditions.push(`p.booth_id IN (${boothIds.map(() => '?').join(', ')})`);
    params.push(...boothIds);
  }

  const [rows] = await getPool().execute<RankingRow[]>(
    `SELECT p.booth_id, b.name AS booth_name, COUNT(*) AS payment_count, SUM(p.total_amount) AS amount
     FROM payments p
     JOIN booths b
       ON b.id = p.booth_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY p.booth_id, b.name
     ORDER BY amount DESC, payment_count DESC, p.booth_id ASC`,
    params,
  );

  return rows.map((row) => ({
    boothId: row.booth_id,
    boothName: row.booth_name,
    paymentCount: Number(row.payment_count),
    amount: Number(row.amount),
  }));
}

/* ─────────────────────────── 환불 ─────────────────────────── */

/** 환불하기 전에 보는 결제 한 건 (잠그지 않고 읽어요 — 사용자 행을 먼저 잠그려고 id 만 확인해요) */
export interface RefundTarget {
  id: number;
  userId: number;
  boothId: number;
  status: PaymentStatus;
}

interface RefundTargetRow extends RowDataPacket {
  id: number;
  user_id: number;
  booth_id: number;
  status: PaymentStatus;
}

/**
 * 환불 대상 결제를 **잠그지 않고** 읽어요.
 *
 * 잠금 순서(서버 규칙 15)가 `사용자 → 결제` 라서, 결제를 잠그기 전에 결제 주인 id 를 알아야 해요.
 * 여기서 읽은 상태로는 아무것도 바꾸지 않고, 판단은 잠근 뒤(`lockPaymentForRefund`)에 해요.
 */
export async function findRefundTarget(paymentId: number): Promise<RefundTarget | null> {
  const [rows] = await getPool().execute<RefundTargetRow[]>(
    `SELECT id, user_id, booth_id, status
     FROM payments
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [paymentId],
  );

  const row = rows[0];

  return row
    ? { id: row.id, userId: row.user_id, boothId: row.booth_id, status: row.status }
    : null;
}

/** 잠근 결제 한 건 — 상태 · 결제 시각과 DB 의 지금 시각(환불 가능 기간 판단용) */
export interface LockedRefundPayment {
  id: number;
  userId: number;
  boothId: number;
  status: PaymentStatus;
  totalAmount: number;
  /** 결제 시각 */
  paidAt: Date;
  /** 같은 쿼리에서 읽은 DB 시각 (서버 · 앱 시계 차이에 기대지 않으려고) */
  dbNow: Date;
}

interface LockedRefundRow extends RowDataPacket {
  id: number;
  user_id: number;
  booth_id: number;
  status: PaymentStatus;
  total_amount: string | number;
  paid_at: Date;
  db_now: Date;
}

/**
 * 환불 대상 결제를 `FOR UPDATE` 로 잠그고 결제 시각 · DB 시각을 함께 읽어요.
 *
 * **호출자가 같은 트랜잭션에서 결제 주인(`users`) 행을 먼저 잠가야 해요.** (서버 규칙 15 의 잠금 순서)
 * 없거나 지운 결제면 null 이에요.
 */
export async function lockPaymentForRefund(
  connection: PoolConnection,
  paymentId: number,
): Promise<LockedRefundPayment | null> {
  const [rows] = await connection.execute<LockedRefundRow[]>(
    `SELECT id, user_id, booth_id, status, total_amount, paid_at, NOW(3) AS db_now
     FROM payments
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [paymentId],
  );

  const row = rows[0];

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    userId: row.user_id,
    boothId: row.booth_id,
    status: row.status,
    totalAmount: Number(row.total_amount),
    paidAt: row.paid_at,
    dbNow: row.db_now,
  };
}

/**
 * 환불할 수 있는 기간(시간). 설정의 `refund_window_hours` 를 읽어요.
 *
 * 설정 행이 없으면 마이그레이션 025 의 기본값 `24` 로 봐요.
 * `0` 이면 기간 제한이 없어요. (설정 화면의 "환불 가능 기간" — 0~720시간)
 */
export async function findRefundWindowHours(): Promise<number> {
  const [rows] = await getPool().execute<(RowDataPacket & { refund_window_hours: number })[]>(
    `SELECT refund_window_hours
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
  );

  return Number(rows[0]?.refund_window_hours ?? 24);
}

/** 결제 상태를 `refunded` 로 바꿔요. (환불 행 · 원장보다 먼저 — 서버 규칙 15 순서) */
export async function markPaymentRefunded(
  connection: PoolConnection,
  paymentId: number,
): Promise<void> {
  await connection.execute<ResultSetHeader>(
    "UPDATE payments SET status = 'refunded' WHERE id = ? AND deleted_at IS NULL",
    [paymentId],
  );
}

/** 환불 이력 한 줄을 넣고 id 를 돌려줘요. */
export async function insertPaymentRefund(
  connection: PoolConnection,
  refund: { paymentId: number; adminId: number; reason: string | null },
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO payment_refunds (payment_id, refunded_by_admin_id, reason)
     VALUES (?, ?, ?)`,
    [refund.paymentId, refund.adminId, refund.reason],
  );

  return result.insertId;
}

/** 방금 넣은 환불 이력의 시각 (애플리케이션 시각이 아니라 커밋되는 행의 시각) */
export async function findRefundCreatedAt(
  connection: PoolConnection,
  refundId: number,
): Promise<Date | null> {
  const [rows] = await connection.execute<(RowDataPacket & { created_at: Date })[]>(
    `SELECT created_at
     FROM payment_refunds
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [refundId],
  );

  return rows[0]?.created_at ?? null;
}
