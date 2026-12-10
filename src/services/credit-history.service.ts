import type {
  CreditEntryType,
  CreditSummary,
  CreditTransaction,
  CreditTransactionPage,
  TransactionFilterType,
  TransactionSummary,
  TransactionType,
} from '../models/credit.model.js';
import { decodeTransactionCursor, encodeTransactionCursor } from '../models/credit.model.js';
import * as creditRepository from '../repositories/credit.repository.js';
import type { CreditTransactionRow } from '../repositories/credit.repository.js';
import { NotFoundError } from '../utils/http-error.js';

/**
 * SRV-25: 크레딧 잔액 · 거래 내역 조회
 *
 * - GET /me/credit    : 지금 잔액 · 지금까지 쓴 크레딧 · 충전 대기 금액 · 읽은 시각
 * - GET /transactions : 원장과 승인 전 충전 요청을 (시각, id) 최신 순으로 한 페이지씩
 *
 * 원장(credit_ledger_entries)이 크레딧이 움직인 모든 일을 남기니까(SRV-44) 승인된 충전 · 결제 ·
 * 환불 · 조정은 원장을 그대로 읽어요. 승인 전 충전 요청(pending · needs_review · rejected)은
 * 원장 행이 없어서 충전 요청에서 읽고, 승인된 충전은 원장 한 줄로만 나와요.
 */

/** 원장 종류 → 앱에 보여 주는 종류 (결제는 '구매') */
const API_TYPE_OF: Record<CreditEntryType, TransactionType> = {
  charge: 'charge',
  payment: 'purchase',
  refund: 'refund',
  adjustment: 'adjustment',
};

/** `type` 필터 → 원장 종류 (purchase 는 환불까지 함께 봐요) */
const LEDGER_TYPES_OF: Record<TransactionFilterType, readonly CreditEntryType[]> = {
  charge: ['charge'],
  purchase: ['payment', 'refund'],
};

/** GET /me/credit — 잔액 · 사용액 · 충전 대기 금액 */
export async function getCreditSummary(userId: number): Promise<CreditSummary> {
  const summary = await creditRepository.findCreditSummary(userId);

  // app-auth 가 이 요청에서 회원을 읽었으니 원래는 나올 수 없어요. (그 사이 탈퇴한 경우)
  if (summary === null) {
    throw new NotFoundError({ message: '회원을 찾을 수 없어요.' });
  }

  return summary;
}

export interface GetTransactionsOptions {
  /** app-auth 가 읽은 회원 id */
  userId: number;
  /** 종류 필터 (없으면 전부) */
  type?: TransactionFilterType | undefined;
  /** 한 페이지 개수 (검증을 통과한 1~100) */
  limit: number;
  /** 앞 페이지의 nextCursor (검증을 통과한 base64url) */
  cursor?: string | undefined;
}

/** 결제한 메뉴를 "첫 메뉴 외 N개" 로 줄여요. 메뉴가 없으면 null. */
function menuSummary(row: CreditTransactionRow): string | null {
  if (row.firstMenuName === null) {
    return null;
  }

  const others = row.itemCount - 1;

  return others > 0 ? `${row.firstMenuName} 외 ${others}개` : row.firstMenuName;
}

/** 승인 전 충전 요청 한 줄 (원장 행이 없어서 충전 요청에서 읽어요) */
function chargeRequestTransaction(row: CreditTransactionRow): CreditTransaction {
  return {
    id: `charge-${row.sourceId}`,
    type: 'charge',
    title: '크레딧 충전',
    subtitle: row.depositorName === null ? null : `입금자명 ${row.depositorName}`,
    occurredAt: row.occurredAt,
    // pending · needs_review · rejected
    status: row.chargeStatus ?? 'pending',
    amount: row.amount,
    refId: row.sourceId,
  };
}

/** 원장 한 줄을 API 모양으로 바꿔요. */
function toTransaction(row: CreditTransactionRow): CreditTransaction {
  if (row.source === 'charge_request') {
    return chargeRequestTransaction(row);
  }

  const type = API_TYPE_OF[row.entryType ?? 'adjustment'];

  switch (row.entryType) {
    case 'charge':
      return {
        // 충전 원장은 충전 요청 id 를 가리켜요.
        id: `charge-${row.chargeRequestId ?? row.sourceId}`,
        type,
        title: '크레딧 충전',
        subtitle: row.depositorName === null ? null : `입금자명 ${row.depositorName}`,
        occurredAt: row.occurredAt,
        // 승인된 충전만 원장에 남아요. (SRV-44 가 확인해요)
        status: row.chargeStatus ?? 'approved',
        amount: row.amount,
        refId: row.chargeRequestId ?? row.sourceId,
      };
    case 'payment': {
      const summary = menuSummary(row);

      return {
        id: `payment-${row.paymentId ?? row.sourceId}`,
        type,
        // 목록 첫 줄은 '어디에서 샀는지' 예요. (예: 3-1 로제떡볶이)
        title: row.boothName ?? '결제',
        subtitle: summary,
        occurredAt: row.occurredAt,
        status: row.paymentStatus ?? 'completed',
        amount: row.amount,
        refId: row.paymentId ?? row.sourceId,
      };
    }
    case 'refund': {
      const summary = menuSummary(row);

      return {
        id: `refund-${row.paymentRefundId ?? row.sourceId}`,
        type,
        title: row.boothName ?? '결제 취소',
        subtitle: summary === null ? '결제 취소' : `${summary} 환불`,
        occurredAt: row.occurredAt,
        status: 'completed',
        amount: row.amount,
        // 환불은 원래 결제를 가리켜요. (앱이 결제 상세를 열 수 있게)
        refId: row.refundPaymentId ?? row.sourceId,
      };
    }
    default:
      return {
        // 조정은 출처 테이블이 없어서 원장 id 가 곧 그 조정의 id 예요.
        id: `adjustment-${row.sourceId}`,
        type: 'adjustment',
        title: '크레딧 조정',
        subtitle: row.reason,
        occurredAt: row.occurredAt,
        status: 'completed',
        amount: row.amount,
        refId: row.sourceId,
      };
  }
}

/**
 * GET /transactions — 최신 순 한 페이지
 *
 * (시각, id) 내림차순이라 같은 시각의 두 건도 순서가 흔들리지 않고, cursor(그 두 값을 담은
 * base64url)로 다음 페이지를 정확히 이어 받아요. (빠지거나 겹치는 줄이 없어요)
 * 한 줄 더 읽어서(limit + 1) 다음 페이지가 있는지 확인해요.
 *
 * 첫 페이지에만 `summary` 를 넣고, 다음 페이지는 `summary: null` 이에요.
 */
export async function getTransactions(
  options: GetTransactionsOptions,
): Promise<CreditTransactionPage> {
  const cursor =
    options.cursor === undefined
      ? undefined
      : (decodeTransactionCursor(options.cursor) ?? undefined);

  const [rows, summary] = await Promise.all([
    creditRepository.findCreditTransactions(options.userId, {
      // 필터가 없으면 원장 전체 + 승인 전 충전 요청이에요.
      entryTypes: options.type === undefined ? undefined : LEDGER_TYPES_OF[options.type],
      includeChargeRequests: options.type === undefined || options.type === 'charge',
      cursor,
      limit: options.limit + 1,
    }),
    cursor === undefined
      ? creditRepository.findCreditTransactionSummary(options.userId)
      : Promise.resolve<TransactionSummary | null>(null),
  ]);

  const hasMore = rows.length > options.limit;
  const pageRows = hasMore ? rows.slice(0, options.limit) : rows;
  const last = pageRows[pageRows.length - 1];

  return {
    items: pageRows.map(toTransaction),
    summary,
    // 다음 페이지가 없으면 null — 앱은 그때 '더 보기'를 숨겨요.
    nextCursor:
      hasMore && last !== undefined
        ? encodeTransactionCursor({
            occurredAt: last.occurredAt,
            id: last.sourceId,
            source: last.source,
          })
        : null,
  };
}
