import type {
  CreditEntryType,
  CreditSummary,
  CreditTransaction,
  CreditTransactionPage,
  TransactionType,
} from '../models/credit.model.js';
import * as creditRepository from '../repositories/credit.repository.js';
import type { CreditTransactionRow } from '../repositories/credit.repository.js';
import { NotFoundError } from '../utils/http-error.js';

/**
 * SRV-25: 크레딧 잔액 · 거래 내역 조회
 *
 * - GET /me/credit    : 지금 잔액 · 지금까지 쓴 크레딧 · 충전 대기 금액 · 읽은 시각
 * - GET /transactions : 원장(credit_ledger_entries)을 최신 순으로 한 페이지씩
 *
 * 원장이 크레딧이 움직인 모든 일을 남기니까(SRV-44), 거래 내역은 원장을 그대로 읽어요.
 * 그래서 목록의 금액을 모두 더하면 잔액과 맞고(queries/01 대사), 결제 · 충전 · 조정이 빠지지 않아요.
 */

/** 원장 종류 → 앱에 보여 주는 종류 (결제는 '구매') */
const API_TYPE_OF: Record<CreditEntryType, TransactionType> = {
  charge: 'charge',
  payment: 'purchase',
  refund: 'refund',
  adjustment: 'adjustment',
};

/** 앱의 종류 필터 → 원장 종류 */
const ENTRY_TYPE_OF: Record<TransactionType, CreditEntryType> = {
  charge: 'charge',
  purchase: 'payment',
  refund: 'refund',
  adjustment: 'adjustment',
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
  type?: TransactionType | undefined;
  /** 한 페이지 개수 (검증을 통과한 1~100) */
  limit: number;
  /** 앞 페이지의 nextCursor (원장 id) */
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

/** 원장 한 줄을 API 모양으로 바꿔요. */
function toTransaction(row: CreditTransactionRow): CreditTransaction {
  const type = API_TYPE_OF[row.entryType];

  switch (row.entryType) {
    case 'charge':
      return {
        // 충전 원장은 충전 요청 id 를 가리켜요.
        id: `charge-${row.chargeRequestId ?? row.id}`,
        type,
        title: '크레딧 충전',
        subtitle: row.depositorName === null ? null : `입금자명 ${row.depositorName}`,
        occurredAt: row.occurredAt,
        // 승인된 충전만 원장에 남아요. (SRV-44 가 확인해요)
        status: row.chargeStatus ?? 'approved',
        amount: row.amount,
        refId: row.chargeRequestId ?? row.id,
      };
    case 'payment': {
      const summary = menuSummary(row);

      return {
        id: `payment-${row.paymentId ?? row.id}`,
        type,
        // 목록 첫 줄은 '어디에서 샀는지' 예요. (예: 3-1 로제떡볶이)
        title: row.boothName ?? '결제',
        subtitle: summary,
        occurredAt: row.occurredAt,
        status: row.paymentStatus ?? 'completed',
        amount: row.amount,
        refId: row.paymentId ?? row.id,
      };
    }
    case 'refund': {
      const summary = menuSummary(row);

      return {
        id: `refund-${row.paymentRefundId ?? row.id}`,
        type,
        title: row.boothName ?? '결제 취소',
        subtitle: summary === null ? '결제 취소' : `${summary} 환불`,
        occurredAt: row.occurredAt,
        status: 'completed',
        amount: row.amount,
        refId: row.paymentRefundId ?? row.id,
      };
    }
    case 'adjustment':
      return {
        // 조정은 출처 테이블이 없어서 원장 id 가 곧 그 조정의 id 예요.
        id: `adjustment-${row.id}`,
        type,
        title: '크레딧 조정',
        subtitle: row.reason,
        occurredAt: row.occurredAt,
        status: 'completed',
        amount: row.amount,
        refId: row.id,
      };
  }
}

/**
 * GET /transactions — 최신 순 한 페이지
 *
 * 원장 id 내림차순이라 같은 시각의 두 건도 순서가 흔들리지 않고, cursor(마지막 원장 id)로
 * 다음 페이지를 정확히 이어 받아요. (빠지거나 겹치는 줄이 없어요)
 * 한 줄 더 읽어서(limit + 1) 다음 페이지가 있는지 확인해요.
 */
export async function getTransactions(
  options: GetTransactionsOptions,
): Promise<CreditTransactionPage> {
  const rows = await creditRepository.findCreditTransactions(options.userId, {
    entryTypes: options.type === undefined ? undefined : [ENTRY_TYPE_OF[options.type]],
    beforeId: options.cursor === undefined ? undefined : Number(options.cursor),
    limit: options.limit + 1,
  });

  const hasMore = rows.length > options.limit;
  const pageRows = hasMore ? rows.slice(0, options.limit) : rows;

  return {
    items: pageRows.map(toTransaction),
    // 다음 페이지가 없으면 null — 앱은 그때 '더 보기'를 숨겨요.
    nextCursor: hasMore ? String(pageRows[pageRows.length - 1].id) : null,
  };
}
