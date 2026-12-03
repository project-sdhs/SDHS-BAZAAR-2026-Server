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
