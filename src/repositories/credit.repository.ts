import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import type { CreditEntryType } from '../models/credit.model.js';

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
