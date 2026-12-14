import { createHash } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';

import { withTransaction } from '../db/transaction.js';
import type {
  ChargeReviewItem,
  DepositImportError,
  DepositImportResult,
} from '../models/deposit-review.model.js';
import {
  approveChargeRequest,
  bankTransactionExists,
  createDepositImport,
  findChargeReviews,
  findChargeUserId,
  findImportedFile,
  findMaxIdenticalLineSequence,
  insertBankDeposit,
  lockDepositAccount,
  lockReviewChargeRequest,
  lockUnlinkedDeposit,
  rejectChargeRequest,
  updateDepositImportCounts,
} from '../repositories/deposit-review.repository.js';
import { insertAuditLog } from '../repositories/audit-log.repository.js';
import { lockUserCredit } from '../repositories/credit.repository.js';
import { recordChargeInTransaction } from './credit.service.js';
import { readUploadedCsv, type CsvRow } from './csv.service.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/http-error.js';
import { normalizeDepositorName } from '../utils/depositor-name.js';

const REQUIRED_COLUMNS = ['입금일시', '입금자명', '금액'] as const;
const MAX_SENDER_NAME_LENGTH = 50;

interface ParsedDepositRow {
  line: number;
  depositedAt: Date;
  depositorName: string;
  depositorNameNormalized: string;
  amount: number;
  bankTransactionNo: string | null;
  senderBankName: string | null;
}

interface ImportDepositInput {
  depositAccountId: number;
  adminId: number;
  adminRole: 'admin' | 'teacher' | 'class_leader';
  filename: string;
  buffer: Buffer;
  requestId?: string;
}

interface ReviewChargeInput {
  chargeRequestId: number;
  adminId: number;
  adminRole: 'admin' | 'teacher' | 'class_leader';
  requestId?: string;
}

function parseBankTimestamp(value: string): Date | null {
  const zoned = value.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/i,
  );
  if (zoned) {
    const [, yearText, monthText, dayText, hourText, minuteText, secondText = '0'] = zoned;
    const [year, month, day, hour, minute, second] = [
      yearText,
      monthText,
      dayText,
      hourText,
      minuteText,
      secondText,
    ].map(Number);
    const calendarDate = new Date(Date.UTC(year, month - 1, day));
    if (
      calendarDate.getUTCFullYear() !== year ||
      calendarDate.getUTCMonth() !== month - 1 ||
      calendarDate.getUTCDate() !== day ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return null;
    }

    const withTimezone = Date.parse(value);
    return Number.isFinite(withTimezone) ? new Date(withTimezone) : null;
  }

  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) {
    return null;
  }

  const [, yearText, monthText, dayText, hourText, minuteText, secondText = '0'] = match;
  const [year, month, day, hour, minute, second] = [
    yearText,
    monthText,
    dayText,
    hourText,
    minuteText,
    secondText,
  ].map(Number);
  const localTime = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    localTime.getUTCFullYear() !== year ||
    localTime.getUTCMonth() !== month - 1 ||
    localTime.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  return new Date(localTime.getTime() - 9 * 60 * 60 * 1000);
}

function parsePositiveAmount(value: string): number | null {
  const trimmed = value.trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:원)?$/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/,/g, '').replace(/원$/, '');
  if (!/^[1-9]\d*$/.test(normalized)) {
    return null;
  }
  const amount = Number(normalized);
  return Number.isSafeInteger(amount) ? amount : null;
}

function optionalValue(row: CsvRow, columns: readonly string[]): string | null {
  for (const column of columns) {
    const value = row.values[column]?.trim();
    if (value) {
      return value;
    }
  }
  return null;
}

function parseDepositRows(rows: CsvRow[]): {
  deposits: ParsedDepositRow[];
  errors: DepositImportError[];
} {
  const deposits: ParsedDepositRow[] = [];
  const errors: DepositImportError[] = [];

  for (const row of rows) {
    const depositedAt = parseBankTimestamp(row.values['입금일시']);
    if (!depositedAt) {
      errors.push({ line: row.line, message: '입금일시는 YYYY-MM-DD HH:mm[:ss] 형식이어야 해요.' });
      continue;
    }

    const depositorName = row.values['입금자명'].trim();
    if (!depositorName || depositorName.length > MAX_SENDER_NAME_LENGTH) {
      errors.push({ line: row.line, message: '입금자명은 1~50자여야 해요.' });
      continue;
    }

    const amount = parsePositiveAmount(row.values['금액']);
    if (amount === null) {
      errors.push({ line: row.line, message: '금액은 1 이상의 정수여야 해요.' });
      continue;
    }

    const bankTransactionNo = optionalValue(row, ['거래번호', '은행거래번호']);
    if (bankTransactionNo !== null && bankTransactionNo.length > 64) {
      errors.push({ line: row.line, message: '거래번호는 64자까지 입력할 수 있어요.' });
      continue;
    }

    const senderBankName = optionalValue(row, ['보낸은행', '은행']);
    if (senderBankName !== null && senderBankName.length > 30) {
      errors.push({ line: row.line, message: '보낸은행은 30자까지 입력할 수 있어요.' });
      continue;
    }

    deposits.push({
      line: row.line,
      depositedAt,
      depositorName,
      depositorNameNormalized: normalizeDepositorName(depositorName),
      amount,
      bankTransactionNo,
      senderBankName,
    });
  }

  return { deposits, errors };
}

function safeFilename(filename: string): string {
  const name = filename.split(/[\\/]/).pop()?.trim() || 'deposits.csv';
  return name.slice(0, 255);
}

function fileHash(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function isOpenChargeStatus(status: string): status is 'pending' | 'needs_review' {
  return status === 'pending' || status === 'needs_review';
}

export async function importDeposits(input: ImportDepositInput): Promise<DepositImportResult> {
  const csv = readUploadedCsv(input.buffer, { requiredColumns: REQUIRED_COLUMNS });
  const parsed = parseDepositRows(csv.rows);
  const errors = [...csv.errors, ...parsed.errors];
  const hash = fileHash(input.buffer);

  return withTransaction(async (connection) => {
    const accountExists = await lockDepositAccount(connection, input.depositAccountId);
    if (!accountExists) {
      throw new NotFoundError({ message: '입금 계좌를 찾을 수 없어요.' });
    }

    const duplicateFile = await findImportedFile(connection, input.depositAccountId, hash);
    const importId = await createDepositImport(connection, {
      depositAccountId: input.depositAccountId,
      originalFilename: safeFilename(input.filename),
      fileSizeBytes: input.buffer.byteLength,
      fileSha256: hash,
      uploadedByAdminId: input.adminId,
    });

    let importedCount = 0;
    let skippedCount = 0;

    for (const deposit of parsed.deposits) {
      if (duplicateFile) {
        skippedCount += 1;
        continue;
      }

      if (
        deposit.bankTransactionNo !== null &&
        (await bankTransactionExists(connection, input.depositAccountId, deposit.bankTransactionNo))
      ) {
        skippedCount += 1;
        continue;
      }

      const baseDeposit = {
        depositImportId: importId,
        csvLineNo: deposit.line,
        depositAccountId: input.depositAccountId,
        bankTransactionNo: deposit.bankTransactionNo,
        depositedAt: deposit.depositedAt,
        depositorName: deposit.depositorName,
        depositorNameNormalized: deposit.depositorNameNormalized,
        amount: deposit.amount,
        senderBankName: deposit.senderBankName,
      };
      const identicalLineSeq =
        deposit.bankTransactionNo === null
          ? (await findMaxIdenticalLineSequence(connection, baseDeposit)) + 1
          : 1;

      await insertBankDeposit(connection, { ...baseDeposit, identicalLineSeq });
      importedCount += 1;
    }

    await updateDepositImportCounts(connection, importId, skippedCount, errors.length);
    await insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.adminId, role: input.adminRole },
      action: 'deposit.import',
      target: { type: 'deposit_imports', id: importId },
      after: {
        depositAccountId: input.depositAccountId,
        importedCount,
        skippedCount,
        errorCount: errors.length,
        fileSha256: hash,
      },
      requestId: input.requestId,
    });

    return {
      id: importId,
      depositAccountId: input.depositAccountId,
      importedCount,
      skippedCount,
      errorCount: errors.length,
      errors,
    };
  });
}

export function listChargeReviews(
  status: 'pending' | 'needs_review',
  limit: number,
): Promise<ChargeReviewItem[]> {
  return findChargeReviews(status, limit);
}

async function lockChargeOwner(
  connection: PoolConnection,
  chargeRequestId: number,
): Promise<{
  userId: number;
  request: NonNullable<Awaited<ReturnType<typeof lockReviewChargeRequest>>>;
}> {
  const userId = await findChargeUserId(chargeRequestId);
  if (userId === null) {
    throw new NotFoundError({ message: '충전 요청을 찾을 수 없어요.' });
  }

  const user = await lockUserCredit(connection, userId);
  if (!user) {
    throw new NotFoundError({ message: '회원을 찾을 수 없어요.' });
  }

  const request = await lockReviewChargeRequest(connection, chargeRequestId);
  if (!request || request.userId !== userId) {
    throw new NotFoundError({ message: '충전 요청을 찾을 수 없어요.' });
  }
  if (!isOpenChargeStatus(request.status)) {
    throw new ConflictError({
      message: '대기 중이거나 확인이 필요한 충전 요청만 처리할 수 있어요.',
    });
  }

  return { userId, request };
}

export async function approveCharge(
  input: ReviewChargeInput & { bankDepositId: number },
): Promise<void> {
  await withTransaction(async (connection) => {
    const { userId, request } = await lockChargeOwner(connection, input.chargeRequestId);
    if (request.bankDepositId !== null) {
      throw new ConflictError({ message: '이미 은행 입금이 연결된 충전 요청이에요.' });
    }

    const deposit = await lockUnlinkedDeposit(connection, input.bankDepositId);
    if (!deposit) {
      throw new NotFoundError({ message: '사용할 수 있는 은행 입금 내역을 찾을 수 없어요.' });
    }
    if (deposit.depositAccountId !== request.depositAccountId) {
      throw new ConflictError({ message: '충전 요청과 다른 입금 계좌의 거래예요.' });
    }
    if (deposit.amount !== request.amount) {
      throw new ConflictError({ message: '충전 요청 금액과 은행 입금 금액이 달라요.' });
    }

    const updated = await approveChargeRequest(
      connection,
      input.chargeRequestId,
      input.bankDepositId,
      input.adminId,
    );
    if (!updated) {
      throw new ConflictError({ message: '충전 요청 상태가 바뀌어 처리할 수 없어요.' });
    }

    const entry = await recordChargeInTransaction(connection, {
      userId,
      chargeRequestId: input.chargeRequestId,
    });
    await insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.adminId, role: input.adminRole },
      action: 'charge.approve',
      target: { type: 'charge_requests', id: input.chargeRequestId },
      before: { status: request.status, bankDepositId: request.bankDepositId },
      after: {
        status: 'approved',
        bankDepositId: input.bankDepositId,
        creditEntryId: entry.entryId,
        balanceAfter: entry.balanceAfter,
      },
      requestId: input.requestId,
    });
  });
}

export async function rejectCharge(input: ReviewChargeInput & { reason: string }): Promise<void> {
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 200) {
    throw new BadRequestError({
      message: '반려 사유는 1~200자로 입력해 주세요.',
      fields: { reason: '반려 사유는 1~200자로 입력해 주세요.' },
    });
  }

  await withTransaction(async (connection) => {
    const { request } = await lockChargeOwner(connection, input.chargeRequestId);
    const updated = await rejectChargeRequest(
      connection,
      input.chargeRequestId,
      input.adminId,
      reason,
    );
    if (!updated) {
      throw new ConflictError({ message: '충전 요청 상태가 바뀌어 처리할 수 없어요.' });
    }

    await insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.adminId, role: input.adminRole },
      action: 'charge.reject',
      target: { type: 'charge_requests', id: input.chargeRequestId },
      before: { status: request.status },
      after: { status: 'rejected', reason },
      reason,
      requestId: input.requestId,
    });
  });
}
