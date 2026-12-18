import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DepositMatchCandidate } from '../src/models/deposit-matching.model.js';
import { normalizeDepositorName } from '../src/utils/depositor-name.js';

const mocks = vi.hoisted(() => ({
  approveChargeRequest: vi.fn(),
  findExpiredPendingChargeRequests: vi.fn(),
  findPotentialMatches: vi.fn(),
  flagChargeRequestForReview: vi.fn(),
  flagExpiredChargeRequest: vi.fn(),
  insertAuditLog: vi.fn(),
  lockPendingChargeRequest: vi.fn(),
  lockUnlinkedBankDeposit: vi.fn(),
  lockUserCredit: vi.fn(),
  recordChargeInTransaction: vi.fn(),
}));

vi.mock('../src/db/transaction.js', () => ({
  withTransaction: (callback: (connection: never) => Promise<unknown>) =>
    callback({ execute: vi.fn().mockResolvedValue([[], {}]) } as never),
}));
vi.mock('../src/repositories/deposit-matching.repository.js', () => ({
  approveChargeRequest: mocks.approveChargeRequest,
  findExpiredPendingChargeRequests: mocks.findExpiredPendingChargeRequests,
  findPotentialMatches: mocks.findPotentialMatches,
  flagChargeRequestForReview: mocks.flagChargeRequestForReview,
  flagExpiredChargeRequest: mocks.flagExpiredChargeRequest,
  lockPendingChargeRequest: mocks.lockPendingChargeRequest,
  lockUnlinkedBankDeposit: mocks.lockUnlinkedBankDeposit,
}));
vi.mock('../src/repositories/audit-log.repository.js', () => ({
  insertAuditLog: mocks.insertAuditLog,
}));
vi.mock('../src/repositories/credit.repository.js', () => ({
  lockUserCredit: mocks.lockUserCredit,
}));
vi.mock('../src/services/credit.service.js', () => ({
  recordChargeInTransaction: mocks.recordChargeInTransaction,
}));

import { runDepositMatchingJob } from '../src/services/deposit-matching.service.js';

function exactCandidate(): DepositMatchCandidate {
  const requestedName = '2205 이재원';
  return {
    chargeRequestId: 1,
    userId: 2,
    depositAccountId: 3,
    chargeAmount: 10000,
    requestedName,
    requestedNameNormalized: normalizeDepositorName(requestedName),
    requestedAt: new Date('2026-10-23T03:00:00.000Z'),
    bankDepositId: 4,
    depositAmount: 10000,
    depositorName: requestedName,
    depositorNameNormalized: normalizeDepositorName(requestedName),
    depositedAt: new Date('2026-10-23T03:05:00.000Z'),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findPotentialMatches.mockResolvedValue([]);
  mocks.findExpiredPendingChargeRequests.mockResolvedValue([]);
});

describe('runDepositMatchingJob', () => {
  it('approves, records credit, and audits an exact match in one transaction', async () => {
    const candidate = exactCandidate();
    mocks.findPotentialMatches.mockResolvedValue([candidate]);
    mocks.lockUserCredit.mockResolvedValue({ id: 2, creditBalance: 0 });
    mocks.lockPendingChargeRequest.mockResolvedValue({
      id: candidate.chargeRequestId,
      userId: candidate.userId,
      depositAccountId: candidate.depositAccountId,
      amount: candidate.chargeAmount,
      depositorName: candidate.requestedName,
      depositorNameNormalized: candidate.requestedNameNormalized,
      createdAt: candidate.requestedAt,
    });
    mocks.lockUnlinkedBankDeposit.mockResolvedValue({
      id: candidate.bankDepositId,
      depositAccountId: candidate.depositAccountId,
      amount: candidate.depositAmount,
      depositorName: candidate.depositorName,
      depositorNameNormalized: candidate.depositorNameNormalized,
      depositedAt: candidate.depositedAt,
    });
    mocks.approveChargeRequest.mockResolvedValue(true);
    mocks.recordChargeInTransaction.mockResolvedValue({
      entryId: 5,
      userId: candidate.userId,
      entryType: 'charge',
      amount: candidate.chargeAmount,
      balanceAfter: candidate.chargeAmount,
    });

    await expect(runDepositMatchingJob()).resolves.toEqual({
      candidates: 1,
      approved: 1,
      flaggedForReview: 0,
    });
    expect(mocks.approveChargeRequest).toHaveBeenCalledWith(
      expect.anything(),
      candidate.chargeRequestId,
      candidate.bankDepositId,
    );
    expect(mocks.recordChargeInTransaction).toHaveBeenCalledWith(expect.anything(), {
      userId: candidate.userId,
      chargeRequestId: candidate.chargeRequestId,
    });
    expect(mocks.insertAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'charge.auto_approve' }),
    );
  });

  it('stores a suggested deposit when an identifier is missing', async () => {
    const candidate = exactCandidate();
    candidate.depositorName = '이재원';
    candidate.depositorNameNormalized = normalizeDepositorName(candidate.depositorName);
    mocks.findPotentialMatches.mockResolvedValue([candidate]);
    mocks.lockPendingChargeRequest.mockResolvedValue({
      id: candidate.chargeRequestId,
      userId: candidate.userId,
      depositAccountId: candidate.depositAccountId,
      amount: candidate.chargeAmount,
      depositorName: candidate.requestedName,
      depositorNameNormalized: candidate.requestedNameNormalized,
      createdAt: candidate.requestedAt,
    });
    mocks.lockUnlinkedBankDeposit.mockResolvedValue({
      id: candidate.bankDepositId,
      depositAccountId: candidate.depositAccountId,
      amount: candidate.depositAmount,
      depositorName: candidate.depositorName,
      depositorNameNormalized: candidate.depositorNameNormalized,
      depositedAt: candidate.depositedAt,
    });
    mocks.flagChargeRequestForReview.mockResolvedValue(true);

    await expect(runDepositMatchingJob()).resolves.toEqual({
      candidates: 1,
      approved: 0,
      flaggedForReview: 1,
    });
    expect(mocks.flagChargeRequestForReview).toHaveBeenCalledWith(
      expect.anything(),
      candidate.chargeRequestId,
      'missing_identifier',
      '입금자명에서 학번 또는 입금 코드를 확인할 수 없어요.',
      candidate.bankDepositId,
    );
  });

  it('flags requests older than 30 minutes and records the review reason', async () => {
    const now = new Date('2026-10-23T04:00:00.000Z');
    mocks.findExpiredPendingChargeRequests.mockResolvedValue([{ id: 8, userId: 9 }]);
    mocks.lockPendingChargeRequest.mockResolvedValue({
      id: 8,
      userId: 9,
      depositAccountId: 3,
      amount: 10000,
      depositorName: '2205 이재원',
      depositorNameNormalized: normalizeDepositorName('2205 이재원'),
      createdAt: new Date('2026-10-23T03:00:00.000Z'),
    });
    mocks.flagExpiredChargeRequest.mockResolvedValue(true);

    await expect(runDepositMatchingJob(now)).resolves.toEqual({
      candidates: 0,
      approved: 0,
      flaggedForReview: 1,
    });
    expect(mocks.flagExpiredChargeRequest).toHaveBeenCalledWith(
      expect.anything(),
      8,
      '요청 후 30분 동안 입금 내역을 찾지 못했어요.',
    );
    expect(mocks.insertAuditLog).toHaveBeenCalledWith(expect.anything(), {
      actor: { type: 'system' },
      action: 'charge.needs_review',
      target: { type: 'charge_requests', id: 8 },
      before: { status: 'pending' },
      after: {
        status: 'needs_review',
        reviewReasonCode: 'no_deposit_30m',
      },
      reason: '요청 후 30분 동안 입금 내역을 찾지 못했어요.',
    });
  });
});
