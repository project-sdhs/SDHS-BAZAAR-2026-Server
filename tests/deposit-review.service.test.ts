import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  approveChargeRequest: vi.fn(),
  bankTransactionExists: vi.fn(),
  createDepositImport: vi.fn(),
  findChargeReviews: vi.fn(),
  findChargeUserId: vi.fn(),
  findImportedFile: vi.fn(),
  findMaxIdenticalLineSequence: vi.fn(),
  insertAuditLog: vi.fn(),
  insertBankDeposit: vi.fn(),
  lockDepositAccount: vi.fn(),
  lockReviewChargeRequest: vi.fn(),
  lockUnlinkedDeposit: vi.fn(),
  lockUserCredit: vi.fn(),
  recordChargeInTransaction: vi.fn(),
  rejectChargeRequest: vi.fn(),
  updateDepositImportCounts: vi.fn(),
}));

vi.mock('../src/db/transaction.js', () => ({
  withTransaction: (callback: (connection: never) => Promise<unknown>) =>
    callback({ execute: vi.fn().mockResolvedValue([[], {}]) } as never),
}));
vi.mock('../src/repositories/deposit-review.repository.js', () => ({
  approveChargeRequest: mocks.approveChargeRequest,
  bankTransactionExists: mocks.bankTransactionExists,
  createDepositImport: mocks.createDepositImport,
  findChargeReviews: mocks.findChargeReviews,
  findChargeUserId: mocks.findChargeUserId,
  findImportedFile: mocks.findImportedFile,
  findMaxIdenticalLineSequence: mocks.findMaxIdenticalLineSequence,
  insertBankDeposit: mocks.insertBankDeposit,
  lockDepositAccount: mocks.lockDepositAccount,
  lockReviewChargeRequest: mocks.lockReviewChargeRequest,
  lockUnlinkedDeposit: mocks.lockUnlinkedDeposit,
  rejectChargeRequest: mocks.rejectChargeRequest,
  updateDepositImportCounts: mocks.updateDepositImportCounts,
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

import {
  approveCharge,
  importDeposits,
  rejectCharge,
} from '../src/services/deposit-review.service.js';

const admin = { adminId: 7, adminRole: 'teacher' as const };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lockDepositAccount.mockResolvedValue(true);
  mocks.findImportedFile.mockResolvedValue(false);
  mocks.createDepositImport.mockResolvedValue(101);
  mocks.bankTransactionExists.mockResolvedValue(false);
  mocks.findMaxIdenticalLineSequence.mockResolvedValue(0);
  mocks.insertBankDeposit.mockResolvedValue(undefined);
  mocks.updateDepositImportCounts.mockResolvedValue(undefined);
  mocks.insertAuditLog.mockResolvedValue(1);
  mocks.findChargeUserId.mockResolvedValue(10);
  mocks.lockUserCredit.mockResolvedValue({ id: 10, creditBalance: 0 });
  mocks.lockReviewChargeRequest.mockResolvedValue({
    id: 20,
    userId: 10,
    depositAccountId: 3,
    amount: 5000,
    status: 'needs_review',
    bankDepositId: null,
  });
  mocks.lockUnlinkedDeposit.mockResolvedValue({
    id: 30,
    depositAccountId: 3,
    amount: 5000,
  });
  mocks.approveChargeRequest.mockResolvedValue(true);
  mocks.recordChargeInTransaction.mockResolvedValue({
    entryId: 40,
    userId: 10,
    entryType: 'charge',
    amount: 5000,
    balanceAfter: 5000,
  });
  mocks.rejectChargeRequest.mockResolvedValue(true);
});

describe('importDeposits', () => {
  it('imports valid rows, records malformed values, and stores the file audit', async () => {
    const result = await importDeposits({
      depositAccountId: 3,
      ...admin,
      filename: 'bank.csv',
      buffer: Buffer.from(
        '입금일시,입금자명,금액,거래번호\n2026-12-14 10:00,2205김민수,5000,T-1\nbad time,이서연,3000,T-2\n',
      ),
      requestId: 'request-1',
    });

    expect(result).toMatchObject({
      id: 101,
      depositAccountId: 3,
      importedCount: 1,
      skippedCount: 0,
      errorCount: 1,
      errors: [{ line: 3 }],
    });
    expect(mocks.insertBankDeposit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        depositImportId: 101,
        csvLineNo: 2,
        depositedAt: new Date('2026-12-14T01:00:00.000Z'),
        depositorNameNormalized: '2205김민수',
        amount: 5000,
        bankTransactionNo: 'T-1',
      }),
    );
    expect(mocks.updateDepositImportCounts).toHaveBeenCalledWith(expect.anything(), 101, 0, 1);
    expect(mocks.insertAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'deposit.import',
        target: { type: 'deposit_imports', id: 101 },
      }),
    );
  });

  it('skips rows when the same CSV has already been imported', async () => {
    mocks.findImportedFile.mockResolvedValue(true);
    const result = await importDeposits({
      depositAccountId: 3,
      ...admin,
      filename: 'bank.csv',
      buffer: Buffer.from('입금일시,입금자명,금액\n2026-12-14 10:00,2205김민수,5000\n'),
    });

    expect(result).toMatchObject({ importedCount: 0, skippedCount: 1, errorCount: 0 });
    expect(mocks.insertBankDeposit).not.toHaveBeenCalled();
  });

  it('skips a bank transaction number that is already stored', async () => {
    mocks.bankTransactionExists.mockResolvedValue(true);
    const result = await importDeposits({
      depositAccountId: 3,
      ...admin,
      filename: 'bank.csv',
      buffer: Buffer.from(
        '입금일시,입금자명,금액,거래번호\n2026-12-14 10:00,2205김민수,5000,T-1\n',
      ),
    });

    expect(result).toMatchObject({ importedCount: 0, skippedCount: 1 });
    expect(mocks.insertBankDeposit).not.toHaveBeenCalled();
  });

  it('rejects invalid calendar dates and malformed grouped amounts', async () => {
    const result = await importDeposits({
      depositAccountId: 3,
      ...admin,
      filename: 'invalid-rows.csv',
      buffer: Buffer.from(
        '입금일시,입금자명,금액\n2026-02-30 10:00,2205김민수,5000\n2026-12-14 10:00,이서연,"1,,000"\n',
      ),
    });

    expect(result).toMatchObject({
      importedCount: 0,
      errorCount: 2,
      errors: [{ line: 2 }, { line: 3 }],
    });
    expect(mocks.insertBankDeposit).not.toHaveBeenCalled();
  });

  it('converts an explicit Korea timezone timestamp to UTC', async () => {
    await importDeposits({
      depositAccountId: 3,
      ...admin,
      filename: 'zoned.csv',
      buffer: Buffer.from(
        '입금일시,입금자명,금액\n2026-12-14T10:00:00+09:00,2205김민수,"5,000원"\n',
      ),
    });

    expect(mocks.insertBankDeposit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ depositedAt: new Date('2026-12-14T01:00:00.000Z') }),
    );
  });
});

describe('manual charge review', () => {
  it('approves with the selected matching deposit and records the charge atomically', async () => {
    await expect(
      approveCharge({
        chargeRequestId: 20,
        bankDepositId: 30,
        ...admin,
      }),
    ).resolves.toBeUndefined();

    expect(mocks.approveChargeRequest).toHaveBeenCalledWith(expect.anything(), 20, 30, 7);
    expect(mocks.recordChargeInTransaction).toHaveBeenCalledWith(expect.anything(), {
      userId: 10,
      chargeRequestId: 20,
    });
    expect(mocks.insertAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'charge.approve' }),
    );
  });

  it('rejects a charge request with the admin-provided reason and audit record', async () => {
    await expect(
      rejectCharge({
        chargeRequestId: 20,
        reason: '입금 내역을 확인할 수 없음',
        ...admin,
      }),
    ).resolves.toBeUndefined();

    expect(mocks.rejectChargeRequest).toHaveBeenCalledWith(
      expect.anything(),
      20,
      7,
      '입금 내역을 확인할 수 없음',
    );
    expect(mocks.insertAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'charge.reject' }),
    );
  });

  it('does not approve when the selected deposit amount differs', async () => {
    mocks.lockUnlinkedDeposit.mockResolvedValue({
      id: 30,
      depositAccountId: 3,
      amount: 3000,
    });

    await expect(
      approveCharge({ chargeRequestId: 20, bankDepositId: 30, ...admin }),
    ).rejects.toThrow('충전 요청 금액과 은행 입금 금액이 달라요.');
    expect(mocks.approveChargeRequest).not.toHaveBeenCalled();
    expect(mocks.recordChargeInTransaction).not.toHaveBeenCalled();
  });

  it('does not replace an already linked deposit', async () => {
    mocks.lockReviewChargeRequest.mockResolvedValue({
      id: 20,
      userId: 10,
      depositAccountId: 3,
      amount: 5000,
      status: 'needs_review',
      bankDepositId: 29,
    });

    await expect(
      approveCharge({ chargeRequestId: 20, bankDepositId: 30, ...admin }),
    ).rejects.toThrow('이미 은행 입금이 연결된 충전 요청이에요.');
    expect(mocks.lockUnlinkedDeposit).not.toHaveBeenCalled();
    expect(mocks.approveChargeRequest).not.toHaveBeenCalled();
  });
});
