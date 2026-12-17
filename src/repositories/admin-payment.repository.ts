import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type {
  AdminPaymentLine,
  AdminPaymentStats,
  PaymentSource,
  PaymentStatus,
} from '../models/admin-payment.model.js';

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
  /** QR 출처 (`print` · `board`) */
  source?: PaymentSource | undefined;
  /** `true` 면 환불한 결제, `false` 면 환불하지 않은 결제 */
  refunded?: boolean | undefined;
  /** 학번 또는 결제 번호 검색 (20자까지) */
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
 * 목록 · 개수 · 통계 · CSV 가 함께 쓰는 조건을 만들어요.
 *
 * 첨부 openapi 의 요청 파라미터(`date` · `boothId` · `source` · `refunded` · `q`)만 봐요.
 * `refunded` 는 상태 필터예요. (`true` → `refunded`, `false` → `completed`)
 */
function paymentWhere(filter: AdminPaymentFilter): { where: string; params: (string | number)[] } {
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

  if (filter.source !== undefined) {
    conditions.push('p.source = ?');
    params.push(filter.source);
  }

  if (filter.refunded !== undefined) {
    conditions.push('p.status = ?');
    params.push(filter.refunded ? 'refunded' : 'completed');
  }

  const q = filter.q?.trim();
  if (q !== undefined && q.length > 0) {
    // `q` 는 학번 또는 결제 번호예요. (첨부 openapi 요청 파라미터)
    // 숫자면 둘 다 **같은 값**으로 찾아요. (`q=1` 이 결제 번호 1 을 정확히 찾고, 학번 1 이 섞이지 않게)
    if (/^\d+$/.test(q)) {
      conditions.push('(sm.student_no = ? OR p.payment_no = ?)');
      params.push(q, Number(q));
    } else {
      conditions.push('sm.student_no LIKE ?');
      params.push(`%${escapeLike(q)}%`);
    }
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
  refunded_by_admin_id: number | null;
  refunded_by_name: string | null;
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
  /** 환불한 관리자. 환불 전이면 null */
  refundedBy: { adminId: number; name: string } | null;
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
 * 목록 · CSV · total 과 **같은 조건**으로 세요. (첨부 openapi `stats` — 같은 필터 기준)
 * `refunded=true` 로 걸렀으면 완료 결제가 없어서 0 이 나가요.
 */
export async function findPaymentStats(filter: AdminPaymentFilter): Promise<AdminPaymentStats> {
  const { where, params } = paymentWhere(filter);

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
       pr.created_at AS refunded_at,
       pr.refunded_by_admin_id,
       COALESCE(NULLIF(ra.name, ''), ra.email) AS refunded_by_name,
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
     LEFT JOIN (
       SELECT payment_id, MAX(id) AS refund_id
       FROM payment_refunds
       WHERE deleted_at IS NULL
       GROUP BY payment_id
     ) latest_refund
       ON latest_refund.payment_id = p.id
     LEFT JOIN payment_refunds pr
       ON pr.id = latest_refund.refund_id
     LEFT JOIN admin_accounts ra
       ON ra.id = pr.refunded_by_admin_id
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
        refundedBy:
          row.refunded_by_admin_id === null
            ? null
            : {
                adminId: row.refunded_by_admin_id,
                // 관리자 이름이 비어 있으면 이메일을 표시해요. (환불 응답 · AdminRef.name 과 같은 규칙)
                name: row.refunded_by_name ?? '',
              },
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

/** CSV 내보내기의 다음 위치 — 마지막으로 읽은 행의 (결제 시각, id) */
export interface ExportCursor {
  paidAt: Date;
  id: number;
}

/** CSV 내보내기 한 묶음 — 다음 묶음을 읽을 위치와 함께 돌려줘요. */
export interface ExportChunk {
  records: AdminPaymentRecord[];
  /** 다음에 이어 읽을 위치. null 이면 끝이라 더 읽을 행이 없어요. */
  next: ExportCursor | null;
}

interface ExportIdRow extends IdRow {
  paid_at: Date;
}

/**
 * CSV — 같은 조건의 결제를 최근 결제 순으로 `limit` 건씩 나눠 읽어요.
 *
 * 내보내기 계약은 **상한 없는 전체**라서 `LIMIT` 으로 잘라 내면 안 돼요.
 * 그래서 마지막으로 읽은 (결제 시각, id) 뒤부터 이어 읽어요. (같은 시각이 여럿이어도 빠지지 않아요)
 */
export async function findPaymentsForExport(
  filter: AdminPaymentFilter,
  { limit, after }: { limit: number; after?: ExportCursor | undefined },
): Promise<ExportChunk> {
  const { where, params } = paymentWhere(filter);
  const conditions = [where];
  const values: (string | number | Date)[] = [...params];

  if (after !== undefined) {
    conditions.push('(p.paid_at < ? OR (p.paid_at = ? AND p.id < ?))');
    values.push(after.paidAt, after.paidAt, after.id);
  }

  const [rows] = await getPool().execute<ExportIdRow[]>(
    `SELECT p.id, p.paid_at
     ${PAYMENT_FROM}
     WHERE ${conditions.join(' AND ')}
     ORDER BY p.paid_at DESC, p.id DESC
     LIMIT ?`,
    [...values, limit],
  );

  const last = rows.at(-1);

  return {
    records: await findPaymentsByIds(rows.map((row) => row.id)),
    // 마지막 묶음이 덜 찾으면 더 읽을 행이 없다는 뜻이에요.
    next: last === undefined || rows.length < limit ? null : { paidAt: last.paid_at, id: last.id },
  };
}

/* ─────────────────────────── 순위 ─────────────────────────── */

interface RankingRow extends RowDataPacket {
  booth_id: number;
  booth_name: string;
  payment_count: number | string;
  amount: number | string;
}

/**
 * 부스 순위 — 완료 결제만 세요. (환불된 결제는 빼요)
 *
 * `range` 가 있으면 그 결제일 범위(`business_date BETWEEN from AND to`)를,
 * `null` 이면 결제일 조건 없이 전부 집계해요.
 * 정렬은 금액 큰 순 → 결제 많은 순 → 부스 id 순이에요. (`rank` 는 서비스가 1부터 붙여요)
 */
export async function findRanking(
  range: { from: string; to: string } | null,
  boothIds: readonly number[] | null,
): Promise<{ boothId: number; boothName: string; paymentCount: number; amount: number }[]> {
  if (boothIds !== null && boothIds.length === 0) {
    return [];
  }

  const conditions = ['p.deleted_at IS NULL', "p.status = 'completed'"];
  const params: (string | number)[] = [];

  if (range !== null) {
    conditions.push('p.business_date BETWEEN ? AND ?');
    params.push(range.from, range.to);
  }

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
 *
 * `connection` 은 호출자의 트랜잭션이에요. `getPool()` 로 하면 연결을 하나 더 받아서,
 * 동시에 환불 요청이 몰리면 풀(10)이 고갈돼 모두 멈춰요. (트랜잭션 안의 조회는 같은 연결)
 */
export async function findRefundTarget(
  connection: PoolConnection,
  paymentId: number,
): Promise<RefundTarget | null> {
  const [rows] = await connection.execute<RefundTargetRow[]>(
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
 * 이 값은 `paid_at + 시간` 이 지난 결제를 409 로 막는 데만 쓰고,
 * `0` 을 제한 없음으로 해석하는 예외는 없어요. (openapi · ERD 규칙 15)
 * 트랜잭션 안에서는 반드시 호출자의 `connection` 을 넘겨요.
 */
export async function findRefundWindowHours(connection: PoolConnection): Promise<number> {
  const [rows] = await connection.execute<(RowDataPacket & { refund_window_hours: number })[]>(
    `SELECT refund_window_hours
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
  );

  return Number(rows[0]?.refund_window_hours ?? 24);
}

/**
 * 바자회 전체 기간(설정의 `event_start_date` ~ `event_end_date`).
 *
 * 날짜 없이 부스 순위를 볼 때 쓰는 기간이에요. 설정 행이 없으면 `null`.
 */
export async function findBazaarEventPeriod(): Promise<{ from: string; to: string } | null> {
  const [rows] = await getPool().execute<
    (RowDataPacket & { event_start_date: string; event_end_date: string })[]
  >(
    `SELECT DATE_FORMAT(event_start_date, '%Y-%m-%d') AS event_start_date,
            DATE_FORMAT(event_end_date, '%Y-%m-%d') AS event_end_date
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
  );

  const row = rows[0];

  return row === undefined ? null : { from: row.event_start_date, to: row.event_end_date };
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
