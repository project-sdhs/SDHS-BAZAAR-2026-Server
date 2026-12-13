import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type {
  CreditEntryType,
  TransactionCursor,
  TransactionSource,
} from '../models/credit.model.js';

/**
 * 크레딧 원장 · 잔액 저장소 (SRV-44)
 *
 * 모든 함수가 호출자의 트랜잭션 connection 을 받아요. 원장 기록과 잔액 갱신은 꼭 같은 트랜잭션에서
 * 일어나야 해서, 여기서 getPool() 로 따로 실행하지 않아요.
 *
 * 잠금 순서: 항상 **사용자 행을 먼저 잠그고**, 그다음 출처(충전 요청 · 결제 · 환불) 행을 잠가요.
 * 사용자 행을 잠근 뒤에 원장을 INSERT 하니까 원장 id 순서 = 잔액 순서가 돼요. (queries/01 의 사슬 검사)
 */

/** 잔액을 바꾸기 전에 잠근 사용자 (SELECT ... FOR UPDATE) */
export interface LockedUserCredit {
  id: number;
  creditBalance: number;
}

interface UserCreditRow extends RowDataPacket {
  id: number;
  credit_balance: string | number;
}

/** 사용자를 잠그고 지금 잔액을 읽어요. 없거나 탈퇴했으면 null. */
export async function lockUserCredit(
  connection: PoolConnection,
  userId: number,
): Promise<LockedUserCredit | null> {
  const [rows] = await connection.execute<UserCreditRow[]>(
    `SELECT id, credit_balance
     FROM users
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [userId],
  );

  const row = rows[0];

  if (!row) {
    return null;
  }

  const creditBalance = Number(row.credit_balance);

  if (!Number.isSafeInteger(creditBalance)) {
    throw new Error('credit_balance 값이 JavaScript 안전 정수 범위를 초과했습니다.');
  }

  return { id: row.id, creditBalance };
}

/** users.credit_balance 를 새 잔액으로 바꿔요. 잠근 행이 그대로 있을 때만 1행이 바뀌어요. */
export async function updateUserCreditBalance(
  connection: PoolConnection,
  userId: number,
  balanceAfter: number,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE users
     SET credit_balance = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [balanceAfter, userId],
  );

  return result.affectedRows === 1;
}

/** 충전 원장에 쓸 충전 요청 (SELECT ... FOR UPDATE) */
export interface LockedChargeRequest {
  id: number;
  userId: number;
  status: 'pending' | 'approved' | 'rejected' | 'needs_review';
  amount: number;
  approvedAt: Date | null;
  /** 연결된 은행 입금 내역 (규칙 19: approved 는 입금이 있어야 함) */
  bankDepositId: number | null;
  /** 연결된 은행 입금의 금액 (규칙 20: 입금 금액 = 요청 금액) */
  bankDepositAmount: number | null;
}

interface ChargeRequestRow extends RowDataPacket {
  id: number;
  user_id: number;
  status: LockedChargeRequest['status'];
  amount: string | number;
  approved_at: Date | null;
  bank_deposit_id: number | null;
  bank_deposit_amount: string | number | null;
}

/**
 * 충전 요청을 잠그고 상태 · 금액 · 연결된 입금을 읽어요. (원장을 남기기 전에 승인 여부를 확인하려고)
 * 전체 충전 기능(SRV-45 등)이 생기면 그쪽 저장소로 옮겨도 돼요. 지금은 원장 검증에 필요한 것만 읽어요.
 */
export async function lockChargeRequest(
  connection: PoolConnection,
  chargeRequestId: number,
): Promise<LockedChargeRequest | null> {
  const [rows] = await connection.execute<ChargeRequestRow[]>(
    `SELECT cr.id, cr.user_id, cr.status, cr.amount, cr.approved_at,
            cr.bank_deposit_id, bd.amount AS bank_deposit_amount
     FROM charge_requests cr
     LEFT JOIN bank_deposits bd ON bd.id = cr.bank_deposit_id AND bd.deleted_at IS NULL
     WHERE cr.id = ? AND cr.deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [chargeRequestId],
  );

  const row = rows[0];

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    userId: row.user_id,
    status: row.status,
    amount: Number(row.amount),
    approvedAt: row.approved_at,
    bankDepositId: row.bank_deposit_id,
    bankDepositAmount: row.bank_deposit_amount === null ? null : Number(row.bank_deposit_amount),
  };
}

/** 결제 원장에 쓸 결제 (SELECT ... FOR UPDATE) */
export interface LockedPayment {
  id: number;
  userId: number;
  status: 'completed' | 'refunded';
  totalAmount: number;
}

interface PaymentRow extends RowDataPacket {
  id: number;
  user_id: number;
  status: LockedPayment['status'];
  total_amount: string | number;
}

export async function lockPayment(
  connection: PoolConnection,
  paymentId: number,
): Promise<LockedPayment | null> {
  const [rows] = await connection.execute<PaymentRow[]>(
    `SELECT id, user_id, status, total_amount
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
    status: row.status,
    totalAmount: Number(row.total_amount),
  };
}

/** 환불 원장에 쓸 환불 한 건과 그 결제 (SELECT ... FOR UPDATE) */
export interface LockedPaymentRefund {
  id: number;
  paymentId: number;
  userId: number;
  paymentStatus: 'completed' | 'refunded';
  /** 환불 금액 = 결제 총액 (환불은 결제당 한 번, 전액) */
  paymentTotalAmount: number;
}

interface PaymentRefundRow extends RowDataPacket {
  id: number;
  payment_id: number;
  user_id: number;
  payment_status: LockedPaymentRefund['paymentStatus'];
  total_amount: string | number;
}

export async function lockPaymentRefund(
  connection: PoolConnection,
  paymentRefundId: number,
): Promise<LockedPaymentRefund | null> {
  const [rows] = await connection.execute<PaymentRefundRow[]>(
    `SELECT pr.id, pr.payment_id, p.user_id, p.status AS payment_status, p.total_amount
     FROM payment_refunds pr
     JOIN payments p ON p.id = pr.payment_id
     WHERE pr.id = ? AND pr.deleted_at IS NULL AND p.deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [paymentRefundId],
  );

  const row = rows[0];

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    paymentId: row.payment_id,
    userId: row.user_id,
    paymentStatus: row.payment_status,
    paymentTotalAmount: Number(row.total_amount),
  };
}

/** 결제에 달린 환불 행 수 (환불은 결제당 한 번이에요) */
export async function countPaymentRefunds(
  connection: PoolConnection,
  paymentId: number,
): Promise<number> {
  const [rows] = await connection.execute<(RowDataPacket & { count: number })[]>(
    `SELECT COUNT(*) AS count
     FROM payment_refunds
     WHERE payment_id = ? AND deleted_at IS NULL`,
    [paymentId],
  );

  return Number(rows[0].count);
}

/** 관리자 계정이 있는지 (잔액 조정은 관리자만 할 수 있어요) */
export async function findAdminAccountId(
  connection: PoolConnection,
  adminId: number,
): Promise<number | null> {
  const [rows] = await connection.execute<(RowDataPacket & { id: number })[]>(
    `SELECT id
     FROM admin_accounts
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [adminId],
  );

  return rows.length > 0 ? rows[0].id : null;
}

/** 출처 종류별 참조 칼럼 (값은 고정 목록에서만 골라요 — SQL 에 사용자 입력을 이어 붙이지 않아요) */
const SOURCE_COLUMNS = {
  charge: 'charge_request_id',
  payment: 'payment_id',
  refund: 'payment_refund_id',
} as const;

export type LedgerSourceType = keyof typeof SOURCE_COLUMNS;

/** 같은 출처로 이미 남긴 원장 항목 id (없으면 null). 중복 기록을 막을 때 써요. */
export async function findLedgerEntryIdBySource(
  connection: PoolConnection,
  entryType: LedgerSourceType,
  sourceId: number,
): Promise<number | null> {
  const column = SOURCE_COLUMNS[entryType];
  const [rows] = await connection.execute<(RowDataPacket & { id: number })[]>(
    `SELECT id
     FROM credit_ledger_entries
     WHERE entry_type = ? AND ${column} = ? AND deleted_at IS NULL
     LIMIT 1`,
    [entryType, sourceId],
  );

  return rows.length > 0 ? rows[0].id : null;
}

/** 새로 넣을 원장 항목 (balance_after 는 서비스가 계산해서 넘겨요) */
export interface NewCreditLedgerEntry {
  userId: number;
  entryType: CreditEntryType;
  amount: number;
  balanceAfter: number;
  chargeRequestId?: number | null;
  paymentId?: number | null;
  paymentRefundId?: number | null;
  adjustedByAdminId?: number | null;
  reason?: string | null;
}

/** 원장에 한 줄 넣고 새 id 를 돌려줘요. */
export async function insertCreditLedgerEntry(
  connection: PoolConnection,
  entry: NewCreditLedgerEntry,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO credit_ledger_entries
       (user_id, entry_type, amount, balance_after,
        charge_request_id, payment_id, payment_refund_id, adjusted_by_admin_id, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.userId,
      entry.entryType,
      entry.amount,
      entry.balanceAfter,
      entry.chargeRequestId ?? null,
      entry.paymentId ?? null,
      entry.paymentRefundId ?? null,
      entry.adjustedByAdminId ?? null,
      entry.reason ?? null,
    ],
  );

  return result.insertId;
}

/* ─────────────────── SRV-25: 잔액 · 거래 내역 읽기 ─────────────────── */

/**
 * GET /me/credit 에 쓸 값 (원장 · 충전 요청에서 계산)
 *
 * 네 값을 한 번의 SELECT 로 읽어서, 잔액과 사용액 · 충전 대기 금액이 서로 다른 시점의 값이 되지 않게 해요.
 */
export interface CreditSummaryRow {
  balance: number;
  /** 결제로 나간 합계 − 환불로 돌아온 합계 (원장의 payment · refund 만) */
  used: number;
  /** 처리 중(pending · needs_review)인 충전 요청 금액 합계 */
  pendingChargeAmount: number;
  /** 이 SELECT 를 실행한 시각 (UTC ISO 8601) */
  asOf: string;
}

interface CreditSummaryQueryRow extends RowDataPacket {
  balance: string | number;
  paid: string | number;
  refunded: string | number;
  pending_charge_amount: string | number;
  as_of: Date;
}

/** 회원 한 명의 잔액 · 사용액 · 충전 대기 금액을 한 번에 읽어요. 탈퇴했거나 없는 회원이면 null. */
export async function findCreditSummary(userId: number): Promise<CreditSummaryRow | null> {
  const [rows] = await getPool().execute<CreditSummaryQueryRow[]>(
    `SELECT u.credit_balance AS balance,
            (SELECT COALESCE(SUM(-cle.amount), 0)
             FROM credit_ledger_entries cle
             WHERE cle.user_id = u.id
               AND cle.entry_type = 'payment'
               AND cle.deleted_at IS NULL) AS paid,
            (SELECT COALESCE(SUM(cle.amount), 0)
             FROM credit_ledger_entries cle
             WHERE cle.user_id = u.id
               AND cle.entry_type = 'refund'
               AND cle.deleted_at IS NULL) AS refunded,
            (SELECT COALESCE(SUM(cr.amount), 0)
             FROM charge_requests cr
             WHERE cr.user_id = u.id
               AND cr.status IN ('pending', 'needs_review')
               AND cr.deleted_at IS NULL) AS pending_charge_amount,
            CURRENT_TIMESTAMP(3) AS as_of
     FROM users u
     WHERE u.id = ? AND u.deleted_at IS NULL
     LIMIT 1`,
    [userId],
  );

  const row = rows[0];

  if (!row) {
    return null;
  }

  return {
    balance: Number(row.balance),
    // 사용액은 '나간 돈 − 돌아온 돈' 이에요. 조정은 쓴 돈이 아니라서 넣지 않아요.
    used: Number(row.paid) - Number(row.refunded),
    pendingChargeAmount: Number(row.pending_charge_amount),
    asOf: row.as_of.toISOString(),
  };
}

/** 거래 내역 한 줄 (원장 한 줄 또는 승인 전 충전 요청 + 보여 줄 이름) */
export interface CreditTransactionRow {
  /** 이 줄이 온 곳 (원장 · 충전 요청) */
  source: TransactionSource;
  /** 원장 id 또는 충전 요청 id — cursor 의 id 예요 */
  sourceId: number;
  /** 원장 종류 (승인 전 충전 요청 줄이면 null) */
  entryType: CreditEntryType | null;
  amount: number;
  occurredAt: string;
  chargeRequestId: number | null;
  paymentId: number | null;
  paymentRefundId: number | null;
  /** 환불이 가리키는 원래 결제 id (refId 로 내려요) */
  refundPaymentId: number | null;
  reason: string | null;
  /** 충전 요청 상태 (충전 원장 · 승인 전 충전 요청일 때) */
  chargeStatus: string | null;
  /** 요청 당시 입금자명 (충전 원장 · 승인 전 충전 요청일 때) */
  depositorName: string | null;
  /** 결제 상태 (결제 · 환불 원장일 때) */
  paymentStatus: string | null;
  /** 부스 이름 (결제 · 환불 원장일 때) */
  boothName: string | null;
  /** 결제한 첫 메뉴 이름 (결제 · 환불 원장일 때) */
  firstMenuName: string | null;
  /** 결제한 메뉴 가지 수 (결제 · 환불 원장일 때) */
  itemCount: number;
}

interface CreditTransactionQueryRow extends RowDataPacket {
  row_source: TransactionSource;
  source_id: number;
  entry_type: CreditEntryType | null;
  amount: string | number;
  occurred_at: Date;
  charge_request_id: number | null;
  payment_id: number | null;
  payment_refund_id: number | null;
  refund_payment_id: number | null;
  reason: string | null;
  charge_status: string | null;
  depositor_name: string | null;
  payment_status: string | null;
  booth_name: string | null;
  first_menu_name: string | null;
  item_count: string | number;
}

/** 첫 페이지 합계 (승인된 충전 · 결제 − 환불) */
export interface CreditTransactionSummaryRow {
  chargeTotal: number;
  useTotal: number;
}

interface TransactionSummaryQueryRow extends RowDataPacket {
  charge_total: string | number;
  use_total: string | number;
}

export interface FindCreditTransactionsOptions {
  /** 원장 종류 필터. 비어 있으면 전부 */
  entryTypes?: readonly CreditEntryType[] | undefined;
  /** 승인 전 충전 요청(`pending` · `needs_review` · `rejected`)도 함께 읽을지 */
  includeChargeRequests: boolean;
  /** 이 기준 다음(더 과거) 항목만. 첫 페이지는 생략 */
  cursor?: TransactionCursor | undefined;
  /** 읽을 행 수 (서비스가 '더 있는지' 알려고 limit + 1 을 넘겨요) */
  limit: number;
}

/** 원장 · 승인 전 충전 요청을 한 모양으로 맞춘 목록 (안쪽 SELECT) */
const SELECT_TRANSACTIONS = `
  SELECT *
  FROM (
    SELECT
      'ledger' AS row_source,
      cle.id AS source_id,
      cle.entry_type,
      cle.amount,
      cle.created_at AS occurred_at,
      cle.charge_request_id,
      cle.payment_id,
      cle.payment_refund_id,
      COALESCE(cle.payment_id, pr.payment_id) AS refund_payment_id,
      cle.reason,
      cr.status AS charge_status,
      cr.depositor_name,
      p.status AS payment_status,
      b.name AS booth_name,
      (SELECT pi.menu_name
       FROM payment_items pi
       WHERE pi.payment_id = p.id AND pi.deleted_at IS NULL
       ORDER BY pi.line_no
       LIMIT 1) AS first_menu_name,
      (SELECT COUNT(*)
       FROM payment_items pi
       WHERE pi.payment_id = p.id AND pi.deleted_at IS NULL) AS item_count
    FROM credit_ledger_entries cle
    LEFT JOIN charge_requests cr
      ON cr.id = cle.charge_request_id AND cr.deleted_at IS NULL
    LEFT JOIN payment_refunds pr
      ON pr.id = cle.payment_refund_id AND pr.deleted_at IS NULL
    LEFT JOIN payments p
      ON p.id = COALESCE(cle.payment_id, pr.payment_id) AND p.deleted_at IS NULL
    LEFT JOIN booths b
      ON b.id = p.booth_id AND b.deleted_at IS NULL
    WHERE cle.user_id = ? AND cle.deleted_at IS NULL

    UNION ALL

    SELECT
      'charge_request' AS row_source,
      cr.id AS source_id,
      NULL AS entry_type,
      cr.amount AS amount,
      cr.created_at AS occurred_at,
      cr.id AS charge_request_id,
      NULL AS payment_id,
      NULL AS payment_refund_id,
      NULL AS refund_payment_id,
      NULL AS reason,
      cr.status AS charge_status,
      cr.depositor_name,
      NULL AS payment_status,
      NULL AS booth_name,
      NULL AS first_menu_name,
      0 AS item_count
    FROM charge_requests cr
    WHERE cr.user_id = ? AND cr.deleted_at IS NULL AND cr.status <> 'approved'
  ) transactions
`;

/**
 * 회원의 거래 내역을 (시각, id) 내림차순으로 읽어요.
 *
 * 승인된 충전은 원장(`credit_ledger_entries`)에 남으니 그 한 줄만 쓰고, 승인 전 충전 요청
 * (`pending` · `needs_review` · `rejected`)은 원장 행이 없어서 충전 요청에서 직접 읽어요.
 * 그래서 승인된 충전이 두 번 나오지 않아요.
 *
 * 같은 밀리초에 두 건이 있어도 순서가 흔들리지 않게 출처 id · 출처까지 정렬 기준에 넣고,
 * cursor 에 그 세 값을 담아 다음 페이지를 정확히 이어 받아요. (빠지거나 겹치는 줄이 없어요)
 *
 * 결제 · 환불 줄에 보여 줄 부스 이름과 메뉴 요약은 원장이 가리키는 결제에서 읽어요.
 */
export async function findCreditTransactions(
  userId: number,
  options: FindCreditTransactionsOptions,
): Promise<CreditTransactionRow[]> {
  const ledgerConditions: string[] = [];
  const params: Array<string | number> = [userId];

  if (options.entryTypes && options.entryTypes.length > 0) {
    ledgerConditions.push(`cle.entry_type IN (${options.entryTypes.map(() => '?').join(', ')})`);
    params.push(...options.entryTypes);
  }

  let sql = SELECT_TRANSACTIONS;

  // 원장 조건은 안쪽 SELECT 안에 넣어야 해요. (바깥에 쓰면 UNION 의 두 갈래에 다 걸려요)
  if (ledgerConditions.length > 0) {
    sql = sql.replace(
      'WHERE cle.user_id = ? AND cle.deleted_at IS NULL',
      `WHERE cle.user_id = ? AND cle.deleted_at IS NULL AND ${ledgerConditions.join(' AND ')}`,
    );
  }

  // 두 번째 갈래(충전 요청)의 user_id 자리
  params.push(userId);

  // 승인 전 충전 요청을 읽지 않을 때(구매 탭)는 두 번째 갈래 결과를 비워요.
  if (!options.includeChargeRequests) {
    sql = sql.replace(
      `WHERE cr.user_id = ? AND cr.deleted_at IS NULL AND cr.status <> 'approved'`,
      'WHERE cr.user_id = ? AND 1 = 0',
    );
  }

  if (options.cursor !== undefined) {
    sql += ` WHERE (occurred_at < ? OR (occurred_at = ? AND (source_id < ? OR (source_id = ? AND row_source < ?))))`;
    params.push(options.cursor.occurredAt, options.cursor.occurredAt);
    params.push(options.cursor.id, options.cursor.id, options.cursor.source);
  }

  sql += ' ORDER BY occurred_at DESC, source_id DESC, row_source DESC LIMIT ?';
  params.push(options.limit);

  const [rows] = await getPool().execute<CreditTransactionQueryRow[]>(sql, params);

  return rows.map((row) => ({
    source: row.row_source,
    sourceId: row.source_id,
    entryType: row.entry_type,
    amount: Number(row.amount),
    occurredAt: row.occurred_at.toISOString(),
    chargeRequestId: row.charge_request_id,
    paymentId: row.payment_id,
    paymentRefundId: row.payment_refund_id,
    refundPaymentId: row.refund_payment_id,
    reason: row.reason,
    chargeStatus: row.charge_status,
    depositorName: row.depositor_name,
    paymentStatus: row.payment_status,
    boothName: row.booth_name,
    firstMenuName: row.first_menu_name,
    itemCount: Number(row.item_count),
  }));
}

/**
 * 첫 페이지 합계: 승인된 충전 합계(`chargeTotal`)와 결제 − 환불(`useTotal`).
 * 조정과 승인 전 충전 요청은 넣지 않아요. (잔액을 바꾼 원장만 셈)
 */
export async function findCreditTransactionSummary(
  userId: number,
): Promise<CreditTransactionSummaryRow> {
  const [rows] = await getPool().execute<TransactionSummaryQueryRow[]>(
    `SELECT
       COALESCE(SUM(CASE WHEN cle.entry_type = 'charge' THEN cle.amount ELSE 0 END), 0)
         AS charge_total,
       COALESCE(-SUM(CASE WHEN cle.entry_type IN ('payment', 'refund') THEN cle.amount ELSE 0 END), 0)
         AS use_total
     FROM credit_ledger_entries cle
     WHERE cle.user_id = ? AND cle.deleted_at IS NULL`,
    [userId],
  );

  const row = rows[0];

  return {
    chargeTotal: Number(row?.charge_total ?? 0),
    useTotal: Number(row?.use_total ?? 0),
  };
}
