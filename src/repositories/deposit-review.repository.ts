import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { ChargeReviewItem } from '../models/deposit-review.model.js';

export interface NewDepositImport {
  depositAccountId: number;
  originalFilename: string;
  fileSizeBytes: number;
  fileSha256: string;
  uploadedByAdminId: number;
}

export interface NewBankDeposit {
  depositImportId: number;
  csvLineNo: number;
  depositAccountId: number;
  bankTransactionNo: string | null;
  depositedAt: Date;
  depositorName: string;
  depositorNameNormalized: string;
  amount: number;
  identicalLineSeq: number;
  senderBankName: string | null;
}

interface IdRow extends RowDataPacket {
  id: number;
}

interface MaxSequenceRow extends RowDataPacket {
  max_sequence: number;
}

interface ChargeReviewRow extends RowDataPacket {
  id: number;
  user_id: number;
  amount: string | number;
  status: 'pending' | 'needs_review';
  depositor_name: string;
  reason: string | null;
  review_reason_code: string | null;
  created_at: Date;
  suggested_bank_deposit_id: number | null;
}

interface LockedChargeRequestRow extends RowDataPacket {
  id: number;
  user_id: number;
  deposit_account_id: number;
  amount: string | number;
  status: string;
  bank_deposit_id: number | null;
}

interface LockedBankDepositRow extends RowDataPacket {
  id: number;
  deposit_account_id: number;
  amount: string | number;
}

function toSafeInteger(value: string | number, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${label} 값이 JavaScript 안전 정수 범위를 넘었습니다.`);
  }
  return parsed;
}

/** 계좌 행을 잠가 동일 계좌의 CSV 중복 검사를 직렬화해요. */
export async function lockDepositAccount(
  connection: PoolConnection,
  depositAccountId: number,
): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM deposit_accounts
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [depositAccountId],
  );
  return rows.length === 1;
}

export async function findImportedFile(
  connection: PoolConnection,
  depositAccountId: number,
  fileSha256: string,
): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM deposit_imports
     WHERE deposit_account_id = ?
       AND file_sha256 = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [depositAccountId, fileSha256],
  );
  return rows.length > 0;
}

export async function createDepositImport(
  connection: PoolConnection,
  input: NewDepositImport,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO deposit_imports
       (deposit_account_id, original_filename, file_size_bytes, file_sha256,
        uploaded_by_admin_id)
     VALUES (?, ?, ?, ?, ?)`,
    [
      input.depositAccountId,
      input.originalFilename,
      input.fileSizeBytes,
      input.fileSha256,
      input.uploadedByAdminId,
    ],
  );
  return result.insertId;
}

/** 같은 은행 거래 번호가 이미 들어왔으면 재수입하지 않아요. */
export async function bankTransactionExists(
  connection: PoolConnection,
  depositAccountId: number,
  bankTransactionNo: string,
): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM bank_deposits
     WHERE deposit_account_id = ?
       AND bank_transaction_no = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [depositAccountId, bankTransactionNo],
  );
  return rows.length > 0;
}

export async function findMaxIdenticalLineSequence(
  connection: PoolConnection,
  input: Omit<NewBankDeposit, 'depositImportId' | 'csvLineNo' | 'identicalLineSeq'>,
): Promise<number> {
  const [rows] = await connection.execute<MaxSequenceRow[]>(
    `SELECT COALESCE(MAX(identical_line_seq), 0) AS max_sequence
     FROM bank_deposits
     WHERE deposit_account_id = ?
       AND bank_transaction_no IS NULL
       AND deposited_at = ?
       AND depositor_name_normalized = ?
       AND amount = ?
       AND sender_bank_name <=> ?
       AND deleted_at IS NULL`,
    [
      input.depositAccountId,
      input.depositedAt,
      input.depositorNameNormalized,
      input.amount,
      input.senderBankName,
    ],
  );
  return rows[0]?.max_sequence ?? 0;
}

export async function insertBankDeposit(
  connection: PoolConnection,
  input: NewBankDeposit,
): Promise<void> {
  await connection.execute(
    `INSERT INTO bank_deposits
       (deposit_import_id, csv_line_no, deposit_account_id, bank_transaction_no,
        deposited_at, depositor_name, depositor_name_normalized, amount,
        identical_line_seq, sender_bank_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.depositImportId,
      input.csvLineNo,
      input.depositAccountId,
      input.bankTransactionNo,
      input.depositedAt,
      input.depositorName,
      input.depositorNameNormalized,
      input.amount,
      input.identicalLineSeq,
      input.senderBankName,
    ],
  );
}

export async function updateDepositImportCounts(
  connection: PoolConnection,
  depositImportId: number,
  skippedCount: number,
  errorCount: number,
): Promise<void> {
  await connection.execute(
    `UPDATE deposit_imports
     SET skipped_count = ?, error_count = ?
     WHERE id = ?`,
    [skippedCount, errorCount, depositImportId],
  );
}

export async function findChargeReviews(
  status: 'pending' | 'needs_review',
  limit: number,
): Promise<ChargeReviewItem[]> {
  const [rows] = await getPool().execute<ChargeReviewRow[]>(
    `SELECT id, user_id, amount, status, depositor_name, reason,
            review_reason_code, created_at, suggested_bank_deposit_id
     FROM charge_requests
     WHERE status = ?
       AND deleted_at IS NULL
     ORDER BY created_at, id
     LIMIT ?`,
    [status, limit],
  );

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    amount: toSafeInteger(row.amount, '충전 요청 금액'),
    status: row.status,
    depositorName: row.depositor_name,
    reason: row.reason,
    reviewReasonCode: row.review_reason_code,
    requestedAt: row.created_at.toISOString(),
    suggestedBankDepositId: row.suggested_bank_deposit_id,
  }));
}

export async function findChargeUserId(chargeRequestId: number): Promise<number | null> {
  const [rows] = await getPool().execute<IdRow[]>(
    `SELECT user_id AS id
     FROM charge_requests
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [chargeRequestId],
  );
  return rows[0]?.id ?? null;
}

export async function lockReviewChargeRequest(
  connection: PoolConnection,
  chargeRequestId: number,
): Promise<{
  id: number;
  userId: number;
  depositAccountId: number;
  amount: number;
  status: string;
  bankDepositId: number | null;
} | null> {
  const [rows] = await connection.execute<LockedChargeRequestRow[]>(
    `SELECT id, user_id, deposit_account_id, amount, status, bank_deposit_id
     FROM charge_requests
     WHERE id = ?
       AND deleted_at IS NULL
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
    depositAccountId: row.deposit_account_id,
    amount: toSafeInteger(row.amount, '충전 요청 금액'),
    status: row.status,
    bankDepositId: row.bank_deposit_id,
  };
}

export async function lockUnlinkedDeposit(
  connection: PoolConnection,
  bankDepositId: number,
): Promise<{ id: number; depositAccountId: number; amount: number } | null> {
  const [rows] = await connection.execute<LockedBankDepositRow[]>(
    `SELECT id, deposit_account_id, amount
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

  const [linkedRows] = await connection.execute<IdRow[]>(
    `SELECT id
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
  };
}

export async function approveChargeRequest(
  connection: PoolConnection,
  chargeRequestId: number,
  bankDepositId: number,
  adminId: number,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE charge_requests
     SET status = 'approved',
         bank_deposit_id = ?,
         suggested_bank_deposit_id = NULL,
         review_reason_code = NULL,
         reason = NULL,
         reviewed_by_admin_id = ?,
         approved_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?
       AND status IN ('pending', 'needs_review')
       AND deleted_at IS NULL`,
    [bankDepositId, adminId, chargeRequestId],
  );
  return result.affectedRows === 1;
}

export async function rejectChargeRequest(
  connection: PoolConnection,
  chargeRequestId: number,
  adminId: number,
  reason: string,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE charge_requests
     SET status = 'rejected',
         review_reason_code = NULL,
         reason = ?,
         reviewed_by_admin_id = ?,
         rejected_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?
       AND status IN ('pending', 'needs_review')
       AND deleted_at IS NULL`,
    [reason, adminId, chargeRequestId],
  );
  return result.affectedRows === 1;
}
