import { z } from 'zod';

/**
 * 크레딧 원장 (DB-14 · migrations/035_create_credit_ledger_entries.sql)
 *
 * 크레딧이 움직이는 모든 일은 원장에 한 줄씩 남고, 같은 트랜잭션에서 users.credit_balance 를 같이 바꿔요.
 * (원장 사슬 · 잔액 캐시 대사는 queries/01, 03 이 검사해요)
 */

/** 원장 항목 종류 (마이그레이션의 entry_type CHECK 와 같아야 해요) */
export const CREDIT_ENTRY_TYPES = ['charge', 'payment', 'refund', 'adjustment'] as const;
export type CreditEntryType = (typeof CREDIT_ENTRY_TYPES)[number];

/** 원장에 남은 항목 한 줄 */
export interface CreditLedgerEntry {
  id: number;
  userId: number;
  entryType: CreditEntryType;
  /** 변동 금액: 충전 · 환불은 +, 결제는 −, 조정은 + 또는 − */
  amount: number;
  /** 변동 후 잔액 */
  balanceAfter: number;
  /** 충전 요청 (entry_type = charge 일 때만) */
  chargeRequestId: number | null;
  /** 결제 (entry_type = payment 일 때만) */
  paymentId: number | null;
  /** 환불 (entry_type = refund 일 때만) */
  paymentRefundId: number | null;
  /** 잔액을 조정한 관리자 (entry_type = adjustment 일 때만) */
  adjustedByAdminId: number | null;
  /** 조정 사유 (entry_type = adjustment 일 때만) */
  reason: string | null;
  createdAt: string;
}

/** 원장 기록 · 잔액 갱신을 마친 결과 */
export interface CreditEntryResult {
  /** 새로 넣은 credit_ledger_entries.id */
  entryId: number;
  userId: number;
  entryType: CreditEntryType;
  /** 원장에 남은 변동 금액 (부호 포함) */
  amount: number;
  /** 이 항목을 넣은 뒤의 잔액 (= users.credit_balance) */
  balanceAfter: number;
}

/* ─────────────────── SRV-25: 크레딧 잔액 · 거래 내역 ─────────────────── */

/**
 * GET /me/credit 응답 (API 문서 「크레딧」)
 *
 * 네 값을 한 번에 읽어요. 그래서 balance 와 used · pendingChargeAmount 가 서로 다른 시점의 값이 되지 않아요.
 */
export interface CreditSummary {
  /** 지금 잔액 (users.credit_balance) */
  balance: number;
  /** 지금까지 쓴 크레딧 = 결제로 나간 합계 − 환불로 돌아온 합계 (조정은 넣지 않아요) */
  used: number;
  /** 아직 승인되지 않은 충전 요청의 합계 (status 가 pending · needs_review) */
  pendingChargeAmount: number;
  /** 잔액을 읽은 시각 (UTC ISO 8601) */
  asOf: string;
}

/**
 * 거래 내역 한 줄의 종류 (API 표기)
 * 원장의 entry_type 'payment' 는 앱에서 '구매'로 보여 주려고 'purchase' 로 바꿔 내려요.
 */
export const TRANSACTION_TYPES = ['charge', 'purchase', 'refund', 'adjustment'] as const;
export type TransactionType = (typeof TRANSACTION_TYPES)[number];

/**
 * `GET /transactions` 의 `type` 필터 (API 문서)
 *
 * - `charge`   : 충전 (승인된 충전 + 승인 전 요청 `pending` · `needs_review` · `rejected`)
 * - `purchase` : 구매 탭 — 결제와 **환불**을 함께 돌려줘요. (환불은 `type: "refund"` 인 항목이에요)
 *
 * 조정(`adjustment`)은 필터로 고를 수 없고, `type` 을 안 보낸 전체 목록에만 나와요.
 */
export const TRANSACTION_FILTER_TYPES = ['charge', 'purchase'] as const;
export type TransactionFilterType = (typeof TRANSACTION_FILTER_TYPES)[number];

/** 한 줄의 출처: 원장(`credit_ledger_entries`) 또는 승인 전 충전 요청(`charge_requests`) */
export const TRANSACTION_SOURCES = ['ledger', 'charge_request'] as const;
export type TransactionSource = (typeof TRANSACTION_SOURCES)[number];

/** GET /transactions 한 줄 */
export interface CreditTransaction {
  /** 종류와 출처 id 를 붙인 값 (예: payment-5702 · charge-498 · adjustment-12) */
  id: string;
  type: TransactionType;
  /** 목록의 첫 줄 — 충전은 '크레딧 충전', 구매 · 환불은 부스 이름, 조정은 '크레딧 조정' */
  title: string;
  /** 목록의 둘째 줄 — 충전은 입금자명, 구매 · 환불은 메뉴 요약, 조정은 사유 */
  subtitle: string | null;
  /** 크레딧이 움직인 시각 (UTC ISO 8601) */
  occurredAt: string;
  /** 그 일의 지금 상태 (충전 요청 상태 · 결제 상태, 조정 · 환불은 completed) */
  status: string;
  /** 부호가 있는 변동 금액 (충전 · 환불 +, 결제 −, 조정은 + 또는 −) */
  amount: number;
  /** 출처 id — 충전 요청 id · 결제 id (환불은 **원래 결제 id**) · 조정은 원장 id */
  refId: number;
}

/** GET /transactions 응답: 최신 순 한 페이지 */
export interface CreditTransactionPage {
  items: CreditTransaction[];
  /** 첫 페이지에만 넣어요. 다음 페이지는 `null` 이에요. */
  summary: TransactionSummary | null;
  /** 다음 페이지가 있으면 그 cursor, 없으면 null. 앱은 이 값을 `?cursor=` 로 그대로 보내요. */
  nextCursor: string | null;
}

/**
 * 첫 페이지의 합계 (API 문서 `TransactionSummary`)
 *
 * - `chargeTotal`: 승인된 충전의 합계
 * - `useTotal`: 결제 − 환불 (지금까지 쓴 크레딧)
 *
 * 조정과 승인 전 충전 요청은 넣지 않아요.
 */
export interface TransactionSummary {
  chargeTotal: number;
  useTotal: number;
}

/** 다음 페이지를 찾는 기준: (발생 시각, 출처 id) 와 출처 */
export interface TransactionCursor {
  /** ISO 8601 (밀리초까지) */
  occurredAt: string;
  /** 원장 id 또는 충전 요청 id */
  id: number;
  source: TransactionSource;
}

/** cursor 오류 문구 (400 VALIDATION_FAILED 의 fields.cursor) */
export const INVALID_CURSOR_MESSAGE = 'cursor 는 nextCursor 값을 그대로 보내 주세요.';

/**
 * cursor → base64url 문자열. `{ t: occurredAt, i: id, s: source }` 를 담아요.
 * 같은 시각의 두 건도 id · 출처까지 담아서 다음 페이지가 빠지거나 겹치지 않아요.
 */
export function encodeTransactionCursor(cursor: TransactionCursor): string {
  return Buffer.from(
    JSON.stringify({ t: cursor.occurredAt, i: cursor.id, s: cursor.source }),
  ).toString('base64url');
}

/** base64url cursor → 기준. 모양이 틀리거나 값이 이상하면 null 이에요. */
export function decodeTransactionCursor(value: string): TransactionCursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }

  const { t, i, s } = parsed as { t?: unknown; i?: unknown; s?: unknown };

  if (typeof t !== 'string' || Number.isNaN(Date.parse(t))) {
    return null;
  }
  if (typeof i !== 'number' || !Number.isSafeInteger(i) || i <= 0) {
    return null;
  }
  if (typeof s !== 'string' || !(TRANSACTION_SOURCES as readonly string[]).includes(s)) {
    return null;
  }

  return { occurredAt: new Date(t).toISOString(), id: i, source: s as TransactionSource };
}

/** 한 번에 돌려주는 최대 개수 (쿼리 limit 상한) */
export const TRANSACTIONS_MAX_LIMIT = 100;

/** limit 을 안 보냈을 때 돌려주는 개수 */
export const TRANSACTIONS_DEFAULT_LIMIT = 30;

/**
 * GET /transactions 쿼리
 *
 * - type: 종류 필터 (`charge` · `purchase`). 없으면 전부예요. `purchase` 에는 환불도 들어가요.
 * - limit: 한 페이지 개수 (1~100, 기본 30)
 * - cursor: 앞 페이지 응답의 nextCursor 를 그대로 보내요. ((시각, id) 를 담은 base64url)
 */
export const transactionsQuery = z.object({
  type: z
    .enum(TRANSACTION_FILTER_TYPES, {
      error: 'type 은 charge · purchase 중 하나로 보내 주세요.',
    })
    .optional(),
  limit: z.coerce
    .number({ error: 'limit 은 1 이상의 정수여야 해요.' })
    .int('limit 은 1 이상의 정수여야 해요.')
    .min(1, 'limit 은 1 이상이어야 해요.')
    .max(TRANSACTIONS_MAX_LIMIT, `limit 은 ${TRANSACTIONS_MAX_LIMIT} 이하여야 해요.`)
    .default(TRANSACTIONS_DEFAULT_LIMIT),
  // 앱이 빈 값(?cursor=)을 보내도 첫 페이지로 봐요.
  cursor: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string({ error: INVALID_CURSOR_MESSAGE })
      .trim()
      .regex(/^[A-Za-z0-9_-]+$/, INVALID_CURSOR_MESSAGE)
      .refine((value) => decodeTransactionCursor(value) !== null, {
        error: INVALID_CURSOR_MESSAGE,
      })
      .optional(),
  ),
});
