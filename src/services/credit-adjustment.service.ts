import type { AdminRole } from '../models/admin-account.model.js';
import {
  resolveAdjustmentActorName,
  type CreditAdjustment,
} from '../models/credit-adjustment.model.js';
import * as auditLogRepository from '../repositories/audit-log.repository.js';
import { findLedgerEntryCreatedAt } from '../repositories/credit-adjustment.repository.js';
import { withTransaction } from '../db/transaction.js';
import { recordAdjustmentInTransaction } from './credit.service.js';

/**
 * SRV-39: 관리자 크레딧 조정
 *
 * 한 번의 호출이 트랜잭션 하나로 끝나요. (서버 규칙 1)
 *
 * 1. 원장 · 잔액 (SRV-44 `recordAdjustmentInTransaction`)
 *    - 사용자 행을 잠그고 잔액을 읽어요. 없거나 탈퇴한 회원이면 404 NOT_FOUND
 *    - 관리자 계정을 확인해요. 없으면 404 NOT_FOUND
 *    - amount 가 0 이 아니고 reason 이 1~200자인지 확인해요. 아니면 400 VALIDATION_FAILED
 *    - 차감인데 잔액이 모자라면 409 INSUFFICIENT_CREDIT (extra: balance · total · shortfall)
 *    - `credit_ledger_entries` 에 `adjustment` 한 줄 + `users.credit_balance` 를 같은 트랜잭션에서 바꿔요
 * 2. 관리 기록 (SRV-14) — `credit.adjust` 에 바꾸기 전 · 뒤 잔액과 사유를 같은 트랜잭션으로 남겨요
 * 3. 조정 시각 — 방금 넣은 원장 행의 `created_at` 을 같은 트랜잭션에서 읽어요
 *
 * 기록이 실패하면 조정도 같이 롤백돼요. (원장에만 남고 관리 기록이 빠지는 상태를 만들지 않아요)
 */

/** 컨트롤러가 넘기는 값 (로그인한 관리자 · 조정 대상 · 금액 · 사유) */
export interface CreditAdjustmentInput {
  /** 세션으로 확인한 관리자 계정 (res.locals.admin.account) */
  admin: { id: number; email: string; name: string | null; role: AdminRole };
  /** 조정 대상 회원 id */
  userId: number;
  /** 0 이 아닌 정수 (양수 지급 · 음수 차감) */
  amount: number;
  /** 조정 사유 (앞뒤 공백은 서비스가 지워요) */
  reason: string;
  /** 요청 ID (req.id) — 관리 기록과 서버 로그를 연결해요 */
  requestId?: string | undefined;
}

export async function adjustUserCredit(input: CreditAdjustmentInput): Promise<CreditAdjustment> {
  const reason = input.reason.trim();

  return withTransaction(async (connection) => {
    // 1) 원장 · 잔액 — 잠금 순서(사용자 → 출처)와 잔액 부족 409 는 SRV-44 가 지켜요.
    const entry = await recordAdjustmentInTransaction(connection, {
      userId: input.userId,
      adminId: input.admin.id,
      amount: input.amount,
      reason,
    });

    const balanceBefore = entry.balanceAfter - entry.amount;

    // 2) 관리 기록 — 원래 작업과 같은 트랜잭션이라 함께 커밋 · 롤백돼요.
    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.admin.id, role: input.admin.role },
      action: 'credit.adjust',
      target: { type: 'users', id: entry.userId },
      before: { creditBalance: balanceBefore },
      after: { creditBalance: entry.balanceAfter, amount: entry.amount },
      reason,
      requestId: input.requestId,
    });

    // 3) 조정 시각 — 방금 넣은 원장 행에서 읽어요. (애플리케이션 시각이 아니라 커밋되는 행의 시각)
    const adjustedAt = await findLedgerEntryCreatedAt(connection, entry.entryId);
    if (adjustedAt === null) {
      throw new Error('방금 넣은 원장 항목을 찾지 못했습니다.');
    }

    return {
      id: entry.entryId,
      userId: entry.userId,
      amount: entry.amount,
      reason,
      balanceBefore,
      balanceAfter: entry.balanceAfter,
      // DB 이름이 NULL 이어도 응답은 문자열: 이름이 없으면 세션으로 확인한 이메일을 넣어요.
      adjustedBy: { adminId: input.admin.id, name: resolveAdjustmentActorName(input.admin) },
      adjustedAt: adjustedAt.toISOString(),
    };
  });
}
