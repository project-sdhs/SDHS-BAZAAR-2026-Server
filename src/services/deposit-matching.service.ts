import type { PoolConnection } from 'mysql2/promise';

import { logger } from '../config/logger.js';
import { withTransaction } from '../db/transaction.js';
import type {
  DepositMatchCandidate,
  DepositMatchDecision,
  DepositReviewReason,
} from '../models/deposit-matching.model.js';
import {
  approveChargeRequest,
  findExpiredPendingChargeRequests,
  findPotentialMatches,
  flagChargeRequestForReview,
  flagExpiredChargeRequest,
  lockPendingChargeRequest,
  lockUnlinkedBankDeposit,
} from '../repositories/deposit-matching.repository.js';
import { insertAuditLog } from '../repositories/audit-log.repository.js';
import { lockUserCredit } from '../repositories/credit.repository.js';
import { recordChargeInTransaction } from './credit.service.js';
import { normalizeDepositorName } from '../utils/depositor-name.js';

export const DEPOSIT_REVIEW_AFTER_MS = 30 * 60 * 1000;
const MATCHING_INTERVAL_MS = 60 * 1000;
const EXPIRED_BATCH_SIZE = 100;

const REVIEW_MESSAGES: Record<DepositReviewReason, string> = {
  no_deposit_30m: '요청 후 30분 동안 입금 내역을 찾지 못했어요.',
  missing_identifier: '입금자명에서 학번 또는 입금 코드를 확인할 수 없어요.',
  spacing_mismatch: '입금자명 표기가 충전 요청과 달라요.',
  amount_mismatch: '입금 금액이 충전 요청 금액과 달라요.',
  multiple_matches: '일치하는 충전 요청 또는 입금 내역이 여러 건이에요.',
};

interface MatchEdge {
  candidate: DepositMatchCandidate;
  type: 'exact' | 'missing_identifier' | 'spacing_mismatch' | 'amount_mismatch';
}

function identifierParts(
  name: string,
): { identifier: string; name: string; position: 'leading' | 'trailing' } | null {
  const compact = name.replace(/[\s()[\]{}]+/g, '').toUpperCase();
  const leading = compact.match(/^((?:V\d{4}|\d{4,8}))(.+)$/);
  if (leading) {
    return { identifier: leading[1], name: leading[2], position: 'leading' };
  }

  const trailing = compact.match(/^(.+?)((?:V\d{4}|\d{4,8}))$/);
  if (trailing) {
    return { identifier: trailing[2], name: trailing[1], position: 'trailing' };
  }

  return null;
}

function isIdentifierReorderingMatch(requestedName: string, depositorName: string): boolean {
  const request = identifierParts(requestedName);
  const deposit = identifierParts(depositorName);

  return (
    request !== null &&
    deposit !== null &&
    request.identifier === deposit.identifier &&
    request.name === deposit.name &&
    request.position !== deposit.position
  );
}

function isMissingIdentifierMatch(candidate: DepositMatchCandidate): boolean {
  const request = identifierParts(candidate.requestedName);
  const deposit = identifierParts(candidate.depositorName);

  return (
    (request !== null && normalizeDepositorName(candidate.depositorName) === request.name) ||
    (deposit !== null && normalizeDepositorName(candidate.requestedName) === deposit.name)
  );
}

function getEdges(candidates: DepositMatchCandidate[]): MatchEdge[] {
  const edges: MatchEdge[] = [];

  for (const candidate of candidates) {
    const sameName =
      normalizeDepositorName(candidate.requestedName) ===
      normalizeDepositorName(candidate.depositorName);
    const reorderedIdentifier = isIdentifierReorderingMatch(
      candidate.requestedName,
      candidate.depositorName,
    );
    if (sameName || reorderedIdentifier) {
      if (candidate.chargeAmount !== candidate.depositAmount) {
        edges.push({ candidate, type: 'amount_mismatch' });
        continue;
      }

      if (candidate.requestedName !== candidate.depositorName && !reorderedIdentifier) {
        edges.push({ candidate, type: 'spacing_mismatch' });
        continue;
      }

      edges.push({ candidate, type: 'exact' });
      continue;
    }

    if (!isMissingIdentifierMatch(candidate)) {
      continue;
    }

    edges.push({
      candidate,
      type:
        candidate.chargeAmount === candidate.depositAmount
          ? 'missing_identifier'
          : 'amount_mismatch',
    });
  }

  return edges;
}

/** 후보 목록을 일대일 자동 승인 또는 확인 사유로 정리해요. */
export function getDepositMatchDecisions(
  candidates: DepositMatchCandidate[],
): DepositMatchDecision[] {
  const edges = getEdges(candidates);
  const byRequest = new Map<number, MatchEdge[]>();
  const byDeposit = new Map<number, MatchEdge[]>();

  for (const edge of edges) {
    const requestEdges = byRequest.get(edge.candidate.chargeRequestId) ?? [];
    requestEdges.push(edge);
    byRequest.set(edge.candidate.chargeRequestId, requestEdges);

    const depositEdges = byDeposit.get(edge.candidate.bankDepositId) ?? [];
    depositEdges.push(edge);
    byDeposit.set(edge.candidate.bankDepositId, depositEdges);
  }

  const decisions: DepositMatchDecision[] = [];
  for (const [chargeRequestId, requestEdges] of byRequest) {
    const candidate = requestEdges[0].candidate;
    const hasMultipleMatches =
      requestEdges.length > 1 ||
      requestEdges.some((edge) => (byDeposit.get(edge.candidate.bankDepositId)?.length ?? 0) > 1);

    if (hasMultipleMatches) {
      decisions.push({
        kind: 'review',
        chargeRequestId,
        userId: candidate.userId,
        bankDepositId: requestEdges.length === 1 ? candidate.bankDepositId : null,
        reasonCode: 'multiple_matches',
      });
      continue;
    }

    const edge = requestEdges[0];
    if (edge.type === 'exact') {
      decisions.push({
        kind: 'approve',
        chargeRequestId,
        userId: candidate.userId,
        bankDepositId: candidate.bankDepositId,
        amount: candidate.chargeAmount,
      });
      continue;
    }

    decisions.push({
      kind: 'review',
      chargeRequestId,
      userId: candidate.userId,
      bankDepositId: candidate.bankDepositId,
      reasonCode: edge.type,
    });
  }

  return decisions;
}

async function lockUserRow(connection: PoolConnection, userId: number): Promise<void> {
  await connection.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
}

function sameCandidate(
  decision: DepositMatchDecision,
  request: NonNullable<Awaited<ReturnType<typeof lockPendingChargeRequest>>>,
  deposit: NonNullable<Awaited<ReturnType<typeof lockUnlinkedBankDeposit>>>,
): boolean {
  const candidate: DepositMatchCandidate = {
    chargeRequestId: request.id,
    userId: request.userId,
    depositAccountId: request.depositAccountId,
    chargeAmount: request.amount,
    requestedName: request.depositorName,
    requestedNameNormalized: request.depositorNameNormalized,
    requestedAt: request.createdAt,
    bankDepositId: deposit.id,
    depositAmount: deposit.amount,
    depositorName: deposit.depositorName,
    depositorNameNormalized: deposit.depositorNameNormalized,
    depositedAt: deposit.depositedAt,
  };
  const sameName =
    normalizeDepositorName(request.depositorName) === normalizeDepositorName(deposit.depositorName);

  return (
    request.userId === decision.userId &&
    request.depositAccountId === deposit.depositAccountId &&
    request.createdAt.getTime() <= deposit.depositedAt.getTime() &&
    (sameName ||
      isIdentifierReorderingMatch(request.depositorName, deposit.depositorName) ||
      isMissingIdentifierMatch(candidate))
  );
}

async function applyDecision(decision: DepositMatchDecision): Promise<boolean> {
  return withTransaction(async (connection) => {
    if (decision.kind === 'approve') {
      const user = await lockUserCredit(connection, decision.userId);
      if (!user) {
        return false;
      }
    } else {
      await lockUserRow(connection, decision.userId);
    }

    const request = await lockPendingChargeRequest(connection, decision.chargeRequestId);
    if (!request || request.userId !== decision.userId) {
      return false;
    }

    const deposit =
      decision.bankDepositId === null
        ? null
        : await lockUnlinkedBankDeposit(connection, decision.bankDepositId);

    if (decision.bankDepositId !== null) {
      if (!deposit || !sameCandidate(decision, request, deposit)) {
        return false;
      }
    }

    if (decision.kind === 'approve') {
      if (
        !deposit ||
        request.amount !== decision.amount ||
        deposit.amount !== decision.amount ||
        (request.depositorName !== deposit.depositorName &&
          !isIdentifierReorderingMatch(request.depositorName, deposit.depositorName))
      ) {
        return false;
      }

      const updated = await approveChargeRequest(
        connection,
        decision.chargeRequestId,
        decision.bankDepositId,
      );
      if (!updated) {
        return false;
      }

      const entry = await recordChargeInTransaction(connection, {
        userId: decision.userId,
        chargeRequestId: decision.chargeRequestId,
      });

      await insertAuditLog(connection, {
        actor: { type: 'system' },
        action: 'charge.auto_approve',
        target: { type: 'charge_requests', id: decision.chargeRequestId },
        before: { status: 'pending' },
        after: {
          status: 'approved',
          bankDepositId: decision.bankDepositId,
          amount: decision.amount,
          creditEntryId: entry.entryId,
          balanceAfter: entry.balanceAfter,
        },
      });

      return true;
    }

    const reason = REVIEW_MESSAGES[decision.reasonCode];
    const updated = await flagChargeRequestForReview(
      connection,
      decision.chargeRequestId,
      decision.reasonCode,
      reason,
      decision.bankDepositId,
    );
    if (!updated) {
      return false;
    }

    await insertAuditLog(connection, {
      actor: { type: 'system' },
      action: 'charge.needs_review',
      target: { type: 'charge_requests', id: decision.chargeRequestId },
      before: { status: 'pending' },
      after: {
        status: 'needs_review',
        reviewReasonCode: decision.reasonCode,
        suggestedBankDepositId: decision.bankDepositId,
      },
      reason,
    });

    return true;
  });
}

async function flagExpiredRequest(chargeRequestId: number, userId: number): Promise<boolean> {
  return withTransaction(async (connection) => {
    await lockUserRow(connection, userId);

    const request = await lockPendingChargeRequest(connection, chargeRequestId);
    if (!request || request.userId !== userId) {
      return false;
    }

    const reason = REVIEW_MESSAGES.no_deposit_30m;
    const updated = await flagExpiredChargeRequest(connection, chargeRequestId, reason);
    if (!updated) {
      return false;
    }

    await insertAuditLog(connection, {
      actor: { type: 'system' },
      action: 'charge.needs_review',
      target: { type: 'charge_requests', id: chargeRequestId },
      before: { status: 'pending' },
      after: {
        status: 'needs_review',
        reviewReasonCode: 'no_deposit_30m',
      },
      reason,
    });

    return true;
  });
}

export interface DepositMatchingJobResult {
  candidates: number;
  approved: number;
  flaggedForReview: number;
}

/** 입금 후보를 대사하고 30분이 지난 미처리 요청을 확인 대기로 전환해요. */
export async function runDepositMatchingJob(
  now: Date = new Date(),
): Promise<DepositMatchingJobResult> {
  const candidates = await findPotentialMatches();
  const decisions = getDepositMatchDecisions(candidates);
  let approved = 0;
  let flaggedForReview = 0;

  for (const decision of decisions) {
    const applied = await applyDecision(decision);
    if (applied && decision.kind === 'approve') {
      approved += 1;
    } else if (applied) {
      flaggedForReview += 1;
    }
  }

  const cutoff = new Date(now.getTime() - DEPOSIT_REVIEW_AFTER_MS);
  const expired = await findExpiredPendingChargeRequests(cutoff, EXPIRED_BATCH_SIZE);
  for (const request of expired) {
    if (await flagExpiredRequest(request.id, request.userId)) {
      flaggedForReview += 1;
    }
  }

  return { candidates: candidates.length, approved, flaggedForReview };
}

/** 서버 시작 후 즉시 실행하고, 완료 후 1분 간격으로 반복해요. */
export function startDepositMatchingWorker(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = async (): Promise<void> => {
    if (stopped) {
      return;
    }

    try {
      const result = await runDepositMatchingJob();
      if (result.approved > 0 || result.flaggedForReview > 0) {
        logger.info(result, '입금 자동 매칭 작업 완료');
      }
    } catch (error) {
      logger.error({ err: error }, '입금 자동 매칭 작업 실패');
    }

    if (!stopped) {
      timer = setTimeout(() => {
        void run();
      }, MATCHING_INTERVAL_MS);
    }
  };

  void run();

  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
    }
  };
}
