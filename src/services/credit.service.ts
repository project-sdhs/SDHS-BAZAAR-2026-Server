import type { PoolConnection } from 'mysql2/promise';

import { withTransaction } from '../db/transaction.js';
import type { CreditEntryResult, CreditEntryType } from '../models/credit.model.js';
import {
  countPaymentRefunds,
  findAdminAccountId,
  findLedgerEntryIdBySource,
  insertCreditLedgerEntry,
  lockChargeRequest,
  lockPayment,
  lockPaymentRefund,
  lockUserCredit,
  updateUserCreditBalance,
} from '../repositories/credit.repository.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/http-error.js';

/**
 * SRV-44: 크레딧 원장 공통 함수
 *
 * 충전 · 결제 · 환불 · 관리자 조정이 모두 이 함수로 원장을 남기고 잔액을 바꿔요.
 * 한 번의 호출이 하나의 트랜잭션 안에서 이렇게 끝나요.
 *
 * 1. 사용자 행을 잠그고 (SELECT ... FOR UPDATE) 지금 잔액을 읽어요.
 * 2. 출처(충전 요청 · 결제 · 환불)를 잠그고 상태 · 소유자 · 중복 기록을 확인해요.
 * 3. 금액이 마이너스면 잔액이 모자라지 않는지 확인해요. 모자라면 409 INSUFFICIENT_CREDIT.
 * 4. balance_after 를 계산해 credit_ledger_entries 에 넣고, 같은 트랜잭션에서 users.credit_balance 를 바꿔요.
 *
 * 꼭 지킬 것
 * - 결제처럼 여러 테이블을 한 트랜잭션에 묶어야 하는 일은 `*InTransaction` 을, 같은 트랜잭션 connection 과 함께 불러요.
 *   그러면 결제 행 · 원장 · 잔액이 전부 한 번에 커밋되거나 전부 롤백돼요.
 * - 잠금 순서는 항상 사용자 → 출처예요. 호출하는 쪽도 출처 행을 먼저 잠가야 한다면, 그 뒤에 부르되
 *   사용자 행을 먼저 잠그는 이 함수의 순서를 깨지 않도록 같은 트랜잭션 안에서 순서를 맞춰 주세요.
 * - 금액은 출처에서 읽어요. (충전 요청 금액 · 결제 총액) 호출자가 금액을 넘겨서 어긋나는 일이 없어요.
 *
 * @example
 * // 충전 승인 (SRV-45): 승인 상태 바꾸기와 원장 기록을 한 트랜잭션으로
 * await withTransaction(async (connection) => {
 *   await connection.execute('UPDATE charge_requests SET status = ?, approved_at = ? WHERE id = ?', [
 *     'approved', new Date(), chargeRequestId,
 *   ]);
 *   await recordChargeInTransaction(connection, { userId, chargeRequestId });
 * });
 *
 * @example
 * // 결제 (SRV-46): 결제 행을 넣은 뒤 같은 트랜잭션에서 차감
 * const paymentId = ...;
 * await recordPaymentInTransaction(connection, { userId, paymentId });
 */

/** 충전 승인 → 크레딧 */
export interface ChargeCreditInput {
  userId: number;
  chargeRequestId: number;
}

/** 결제 → 크레딧 차감 */
export interface PaymentCreditInput {
  userId: number;
  paymentId: number;
}

/** 결제 환불 → 크레딧 돌려주기 */
export interface RefundCreditInput {
  userId: number;
  paymentRefundId: number;
}

/** 관리자 잔액 조정 (양수면 늘리고, 음수면 줄여요) */
export interface AdjustmentCreditInput {
  userId: number;
  adminId: number;
  /** 0 이 아닌 정수 */
  amount: number;
  /** 조정 사유 (200자까지) */
  reason: string;
}

/** 조정 사유 칼럼 길이 (migrations/035 의 reason VARCHAR(200)) */
const REASON_MAX_LENGTH = 200;

/** 트랜잭션 안에서 쓸 원장 초안 */
interface LedgerDraft {
  userId: number;
  entryType: CreditEntryType;
  amount: number;
  chargeRequestId?: number | null;
  paymentId?: number | null;
  paymentRefundId?: number | null;
  adjustedByAdminId?: number | null;
  reason?: string | null;
}

/** 사용자 행을 잠그고 지금 잔액을 읽어요. 탈퇴 · 없는 회원이면 404. */
async function lockBalance(connection: PoolConnection, userId: number): Promise<number> {
  const user = await lockUserCredit(connection, userId);

  if (!user) {
    throw new NotFoundError({ code: 'USER_NOT_FOUND', message: '회원을 찾을 수 없어요.' });
  }

  return user.creditBalance;
}

/** 원장에 한 줄 넣고 잔액을 바꿔요. 잔액이 모자라면 아무것도 쓰지 않고 409. */
async function applyEntry(
  connection: PoolConnection,
  draft: LedgerDraft,
  balance: number,
  insufficientLabel: 'total' | 'amount',
): Promise<CreditEntryResult> {
  if (!Number.isSafeInteger(draft.amount) || draft.amount === 0) {
    throw new Error('원장 금액이 0 이거나 JavaScript 안전 정수 범위를 넘었습니다.');
  }

  const balanceAfter = balance + draft.amount;

  if (!Number.isSafeInteger(balanceAfter)) {
    throw new Error('바뀐 잔액이 JavaScript 안전 정수 범위를 넘었습니다.');
  }

  if (balanceAfter < 0) {
    throw new ConflictError({
      code: 'INSUFFICIENT_CREDIT',
      message: '크레딧이 부족해요.',
      extra: { balance, [insufficientLabel]: -draft.amount, shortfall: -balanceAfter },
    });
  }

  const entryId = await insertCreditLedgerEntry(connection, { ...draft, balanceAfter });

  const updated = await updateUserCreditBalance(connection, draft.userId, balanceAfter);

  if (!updated) {
    // 사용자 행을 잠근 채로 바꿨는데 1행도 안 바뀌면 데이터가 이상한 거예요. 트랜잭션을 롤백시켜요.
    throw new Error('크레딧 잔액을 갱신하지 못했습니다. (users 행이 잠금 중에 사라졌어요)');
  }

  return {
    entryId,
    userId: draft.userId,
    entryType: draft.entryType,
    amount: draft.amount,
    balanceAfter,
  };
}

/* ───────────────────────────── 충전 ───────────────────────────── */

/** 승인된 충전 요청을 크레딧으로 바꿔요. (트랜잭션을 직접 열어요) */
export function recordCharge(input: ChargeCreditInput): Promise<CreditEntryResult> {
  return withTransaction((connection) => recordChargeInTransaction(connection, input));
}

/**
 * 승인된 충전 요청을 크레딧으로 바꿔요. (이미 트랜잭션 안이면 이걸 불러요)
 *
 * - 충전 요청이 없거나 다른 사람 것이면 404 CHARGE_REQUEST_NOT_FOUND
 * - status 가 approved 가 아니거나 approved_at 이 없으면 409 CHARGE_NOT_APPROVED
 * - 이미 충전 원장이 있으면 409 CHARGE_ALREADY_RECORDED (중복 승인 방지)
 */
export async function recordChargeInTransaction(
  connection: PoolConnection,
  input: ChargeCreditInput,
): Promise<CreditEntryResult> {
  const balance = await lockBalance(connection, input.userId);
  const request = await lockChargeRequest(connection, input.chargeRequestId);

  if (!request || request.userId !== input.userId) {
    throw new NotFoundError({
      code: 'CHARGE_REQUEST_NOT_FOUND',
      message: '충전 요청을 찾을 수 없어요.',
    });
  }

  if (request.status !== 'approved' || request.approvedAt === null) {
    throw new ConflictError({
      code: 'CHARGE_NOT_APPROVED',
      message: '승인된 충전 요청만 크레딧으로 바꿀 수 있어요.',
    });
  }

  const recorded = await findLedgerEntryIdBySource(connection, 'charge', request.id);

  if (recorded !== null) {
    throw new ConflictError({
      code: 'CHARGE_ALREADY_RECORDED',
      message: '이미 크레딧으로 바꾼 충전 요청이에요.',
    });
  }

  return applyEntry(
    connection,
    {
      userId: input.userId,
      entryType: 'charge',
      amount: request.amount,
      chargeRequestId: request.id,
    },
    balance,
    'amount',
  );
}

/* ───────────────────────────── 결제 ───────────────────────────── */

/** 결제 금액만큼 크레딧을 차감해요. (트랜잭션을 직접 열어요) */
export function recordPayment(input: PaymentCreditInput): Promise<CreditEntryResult> {
  return withTransaction((connection) => recordPaymentInTransaction(connection, input));
}

/**
 * 결제 금액만큼 크레딧을 차감해요. (이미 트랜잭션 안이면 이걸 불러요 — 결제 행을 넣은 직후)
 *
 * - 결제가 없거나 다른 사람 것이면 404 PAYMENT_NOT_FOUND
 * - 이미 결제 원장이 있으면 409 PAYMENT_ALREADY_RECORDED
 * - 잔액이 모자라면 409 INSUFFICIENT_CREDIT (extra: balance · total · shortfall)
 */
export async function recordPaymentInTransaction(
  connection: PoolConnection,
  input: PaymentCreditInput,
): Promise<CreditEntryResult> {
  const balance = await lockBalance(connection, input.userId);
  const payment = await lockPayment(connection, input.paymentId);

  if (!payment || payment.userId !== input.userId) {
    throw new NotFoundError({ code: 'PAYMENT_NOT_FOUND', message: '결제를 찾을 수 없어요.' });
  }

  const recorded = await findLedgerEntryIdBySource(connection, 'payment', payment.id);

  if (recorded !== null) {
    throw new ConflictError({
      code: 'PAYMENT_ALREADY_RECORDED',
      message: '이미 크레딧을 차감한 결제예요.',
    });
  }

  return applyEntry(
    connection,
    {
      userId: input.userId,
      entryType: 'payment',
      amount: -payment.totalAmount,
      paymentId: payment.id,
    },
    balance,
    'total',
  );
}

/* ───────────────────────────── 환불 ───────────────────────────── */

/** 환불된 결제 금액을 크레딧으로 돌려줘요. (트랜잭션을 직접 열어요) */
export function recordRefund(input: RefundCreditInput): Promise<CreditEntryResult> {
  return withTransaction((connection) => recordRefundInTransaction(connection, input));
}

/**
 * 환불된 결제 금액을 크레딧으로 돌려줘요. (이미 트랜잭션 안이면 이걸 불러요)
 *
 * 환불 행(payment_refunds)을 넣고 payments.status 를 refunded 로 바꾼 **뒤에** 불러요.
 * - 환불 · 결제가 없거나 다른 사람 것이면 404 PAYMENT_REFUND_NOT_FOUND
 * - 결제가 아직 refunded 가 아니면 409 PAYMENT_NOT_REFUNDED (상태 변경이 먼저예요)
 * - 한 결제에 환불 행이 2개 이상이면 409 PAYMENT_ALREADY_REFUNDED
 * - 이미 환불 원장이 있으면 409 REFUND_ALREADY_RECORDED
 */
export async function recordRefundInTransaction(
  connection: PoolConnection,
  input: RefundCreditInput,
): Promise<CreditEntryResult> {
  const balance = await lockBalance(connection, input.userId);
  const refund = await lockPaymentRefund(connection, input.paymentRefundId);

  if (!refund || refund.userId !== input.userId) {
    throw new NotFoundError({
      code: 'PAYMENT_REFUND_NOT_FOUND',
      message: '환불을 찾을 수 없어요.',
    });
  }

  if (refund.paymentStatus !== 'refunded') {
    throw new ConflictError({
      code: 'PAYMENT_NOT_REFUNDED',
      message: '환불 처리가 끝난 결제만 크레딧을 돌려줄 수 있어요.',
    });
  }

  const refundCount = await countPaymentRefunds(connection, refund.paymentId);

  if (refundCount > 1) {
    throw new ConflictError({
      code: 'PAYMENT_ALREADY_REFUNDED',
      message: '이미 환불한 결제예요.',
    });
  }

  const recorded = await findLedgerEntryIdBySource(connection, 'refund', refund.id);

  if (recorded !== null) {
    throw new ConflictError({
      code: 'REFUND_ALREADY_RECORDED',
      message: '이미 크레딧을 돌려준 환불이에요.',
    });
  }

  return applyEntry(
    connection,
    {
      userId: input.userId,
      entryType: 'refund',
      amount: refund.paymentTotalAmount,
      paymentRefundId: refund.id,
    },
    balance,
    'amount',
  );
}

/* ─────────────────────────── 관리자 조정 ─────────────────────────── */

/** 관리자가 잔액을 조정해요. (트랜잭션을 직접 열어요) */
export function recordAdjustment(input: AdjustmentCreditInput): Promise<CreditEntryResult> {
  return withTransaction((connection) => recordAdjustmentInTransaction(connection, input));
}

/**
 * 관리자가 잔액을 조정해요. (이미 트랜잭션 안이면 이걸 불러요 — 관리 기록 · 감사 로그와 함께)
 *
 * - amount 는 0 이 아닌 정수여야 해요. 아니면 400 VALIDATION_FAILED
 * - reason 은 필수이고 200자까지예요. 아니면 400 VALIDATION_FAILED
 * - 관리자 계정이 없으면 404 ADMIN_NOT_FOUND
 * - 줄이는 조정인데 잔액이 모자라면 409 INSUFFICIENT_CREDIT (extra: balance · amount · shortfall)
 */
export async function recordAdjustmentInTransaction(
  connection: PoolConnection,
  input: AdjustmentCreditInput,
): Promise<CreditEntryResult> {
  const amount = input.amount;

  if (!Number.isSafeInteger(amount) || amount === 0) {
    throw new BadRequestError({
      message: '조정 금액은 0 이 아닌 정수여야 해요.',
      fields: { amount: '0 이 아닌 정수를 넣어 주세요.' },
    });
  }

  const reason = input.reason.trim();

  if (reason.length === 0) {
    throw new BadRequestError({
      message: '조정 사유를 적어 주세요.',
      fields: { reason: '사유를 적어 주세요.' },
    });
  }

  if (reason.length > REASON_MAX_LENGTH) {
    throw new BadRequestError({
      message: `조정 사유는 ${REASON_MAX_LENGTH}자까지 적을 수 있어요.`,
      fields: { reason: `${REASON_MAX_LENGTH}자까지 적을 수 있어요.` },
    });
  }

  const adminId = await findAdminAccountId(connection, input.adminId);

  if (adminId === null) {
    throw new NotFoundError({ code: 'ADMIN_NOT_FOUND', message: '관리자 계정을 찾을 수 없어요.' });
  }

  const balance = await lockBalance(connection, input.userId);

  return applyEntry(
    connection,
    {
      userId: input.userId,
      entryType: 'adjustment',
      amount,
      adjustedByAdminId: adminId,
      reason,
    },
    balance,
    'amount',
  );
}
