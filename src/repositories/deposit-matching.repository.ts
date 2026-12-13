import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { DepositMatchCandidate } from '../models/deposit-matching.model.js';

interface DepositMatchCandidateRow extends RowDataPacket {
  charge_request_id: number;
  user_id: number;
  deposit_account_id: number;
  charge_amount: string | number;
  requested_name: string;
  requested_name_normalized: string;
  requested_at: Date;
  bank_deposit_id: number;
  deposit_amount: string | number;
  depositor_name: string;
  depositor_name_normalized: string;
  deposited_at: Date;
}

interface ChargeRequestIdRow extends RowDataPacket {
  id: number;
  user_id: number;
}

interface LockedChargeRequestRow extends RowDataPacket {
  id: number;
  user_id: number;
  status: string;
  deposit_account_id: number;
  amount: string | number;
  depositor_name: string;
  depositor_name_normalized: string;
  created_at: Date;
}

interface LockedBankDepositRow extends RowDataPacket {
  id: number;
  deposit_account_id: number;
  amount: string | number;
  depositor_name: string;
  depositor_name_normalized: string;
  deposited_at: Date;
}

function toSafeInteger(value: string | number, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${label} 값이 JavaScript 안전 정수 범위를 넘었습니다.`);
  }
  return parsed;
}

/**
 * 입금 계좌와 시간 범위가 맞고, 이름이 같거나 식별 코드 누락 가능성이 있는 미연결 입금을 찾아요.
 * 이름이 앞·뒤로 이어지는 후보만 가져오고, 정확한 후보 판단은 서비스에서 해요.
 */
export async function findPotentialMatches(): Promise<DepositMatchCandidate[]> {
  const [rows] = await getPool().execute<DepositMatchCandidateRow[]>(
    `SELECT
       cr.id AS charge_request_id,
       cr.user_id,
       cr.deposit_account_id,
       CAST(cr.amount AS CHAR) AS charge_amount,
       cr.depositor_name AS requested_name,
       cr.depositor_name_normalized AS requested_name_normalized,
       cr.created_at AS requested_at,
       bd.id AS bank_deposit_id,
       CAST(bd.amount AS CHAR) AS deposit_amount,
       bd.depositor_name,
       bd.depositor_name_normalized,
       bd.deposited_at
     FROM bank_deposits bd
     JOIN charge_requests cr
       ON cr.deposit_account_id = bd.deposit_account_id
      AND cr.created_at <= bd.deposited_at
      AND cr.status = 'pending'
      AND cr.deleted_at IS NULL
     WHERE bd.deleted_at IS NULL
       AND (
         cr.depositor_name_normalized = bd.depositor_name_normalized
         OR cr.depositor_name_normalized LIKE CONCAT(bd.depositor_name_normalized, '%')
         OR cr.depositor_name_normalized LIKE CONCAT('%', bd.depositor_name_normalized)
         OR bd.depositor_name_normalized LIKE CONCAT(cr.depositor_name_normalized, '%')
         OR bd.depositor_name_normalized LIKE CONCAT('%', cr.depositor_name_normalized)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM charge_requests linked
         WHERE linked.bank_deposit_id = bd.id
           AND linked.deleted_at IS NULL
       )
     ORDER BY bd.id, cr.id`,
  );

  return rows.map((row) => ({
    chargeRequestId: row.charge_request_id,
    userId: row.user_id,
    depositAccountId: row.deposit_account_id,
    chargeAmount: toSafeInteger(row.charge_amount, '충전 요청 금액'),
    requestedName: row.requested_name,
    requestedNameNormalized: row.requested_name_normalized,
    requestedAt: row.requested_at,
    bankDepositId: row.bank_deposit_id,
    depositAmount: toSafeInteger(row.deposit_amount, '은행 입금 금액'),
    depositorName: row.depositor_name,
    depositorNameNormalized: row.depositor_name_normalized,
    depositedAt: row.deposited_at,
  }));
}

/** 확인 시간이 지난 pending 요청을 오래된 순서로 가져와요. */
export async function findExpiredPendingChargeRequests(
  cutoff: Date,
  limit: number,
): Promise<Array<{ id: number; userId: number }>> {
  const [rows] = await getPool().execute<ChargeRequestIdRow[]>(
    `SELECT id, user_id
     FROM charge_requests
     WHERE status = 'pending'
       AND deleted_at IS NULL
       AND created_at <= ?
     ORDER BY created_at, id
     LIMIT ?`,
    [cutoff, limit],
  );

  return rows.map((row) => ({ id: row.id, userId: row.user_id }));
}

/** 사용자를 먼저 잠근 뒤 요청 행을 잠가요. */
export async function lockPendingChargeRequest(
  connection: PoolConnection,
  chargeRequestId: number,
): Promise<{
  id: number;
  userId: number;
  depositAccountId: number;
  amount: number;
  depositorName: string;
  depositorNameNormalized: string;
  createdAt: Date;
} | null> {
  const [rows] = await connection.execute<LockedChargeRequestRow[]>(
    `SELECT id, user_id, status, deposit_account_id, amount,
            depositor_name, depositor_name_normalized, created_at
     FROM charge_requests
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [chargeRequestId],
  );

  const row = rows[0];
  if (!row || row.status !== 'pending') {
    return null;
  }

  return {
    id: row.id,
    userId: row.user_id,
    depositAccountId: row.deposit_account_id,
    amount: toSafeInteger(row.amount, '충전 요청 금액'),
    depositorName: row.depositor_name,
    depositorNameNormalized: row.depositor_name_normalized,
    createdAt: row.created_at,
  };
}

/** 입금을 잠그고, 요청한 계좌 · 입금 시각 · 사용 여부를 다시 검증해요. */
export async function lockUnlinkedBankDeposit(
  connection: PoolConnection,
  bankDepositId: number,
): Promise<{
  id: number;
  depositAccountId: number;
  amount: number;
  depositorName: string;
  depositorNameNormalized: string;
  depositedAt: Date;
} | null> {
  const [rows] = await connection.execute<LockedBankDepositRow[]>(
    `SELECT id, deposit_account_id, amount, depositor_name,
            depositor_name_normalized, deposited_at
     FROM bank_deposits
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [bankDepositId],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  const [linkedRows] = await connection.execute<ChargeRequestIdRow[]>(
    `SELECT id, user_id
     FROM charge_requests
     WHERE bank_deposit_id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [bankDepositId],
  );
  if (linkedRows.length > 0) {
    return null;
  }

  return {
    id: row.id,
    depositAccountId: row.deposit_account_id,
    amount: toSafeInteger(row.amount, '은행 입금 금액'),
    depositorName: row.depositor_name,
    depositorNameNormalized: row.depositor_name_normalized,
    depositedAt: row.deposited_at,
  };
}

export async function approveChargeRequest(
  connection: PoolConnection,
  chargeRequestId: number,
  bankDepositId: number,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE charge_requests
     SET status = 'approved',
         bank_deposit_id = ?,
         suggested_bank_deposit_id = NULL,
         review_reason_code = NULL,
         reason = NULL,
         approved_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?
       AND status = 'pending'
       AND deleted_at IS NULL`,
    [bankDepositId, chargeRequestId],
  );

  return result.affectedRows === 1;
}

export async function flagChargeRequestForReview(
  connection: PoolConnection,
  chargeRequestId: number,
  reasonCode: string,
  reason: string,
  suggestedBankDepositId: number | null,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE charge_requests
     SET status = 'needs_review',
         review_reason_code = ?,
         reason = ?,
         suggested_bank_deposit_id = ?
     WHERE id = ?
       AND status = 'pending'
       AND deleted_at IS NULL`,
    [reasonCode, reason, suggestedBankDepositId, chargeRequestId],
  );

  return result.affectedRows === 1;
}

/** 30분이 지난 요청을 입금 없음 확인 대기로 바꿔요. */
export async function flagExpiredChargeRequest(
  connection: PoolConnection,
  chargeRequestId: number,
  reason: string,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE charge_requests
     SET status = 'needs_review',
         review_reason_code = 'no_deposit_30m',
         reason = ?
     WHERE id = ?
       AND status = 'pending'
       AND deleted_at IS NULL`,
    [reason, chargeRequestId],
  );

  return result.affectedRows === 1;
}
