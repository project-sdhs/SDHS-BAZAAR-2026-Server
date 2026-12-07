import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withTransaction } from '../src/db/transaction.js';
import * as creditRepository from '../src/repositories/credit.repository.js';
import * as creditService from '../src/services/credit.service.js';
import {
  recordAdjustmentInTransaction,
  recordChargeInTransaction,
  recordPaymentInTransaction,
  recordRefundInTransaction,
} from '../src/services/credit.service.js';

vi.mock('../src/db/transaction.js', () => ({
  withTransaction: vi.fn((fn: (connection: PoolConnection) => Promise<unknown>) =>
    fn({} as PoolConnection),
  ),
}));

vi.mock('../src/repositories/credit.repository.js', () => ({
  lockUserCredit: vi.fn(),
  updateUserCreditBalance: vi.fn(),
  lockChargeRequest: vi.fn(),
  lockPayment: vi.fn(),
  lockPaymentRefund: vi.fn(),
  countPaymentRefunds: vi.fn(),
  findAdminAccountId: vi.fn(),
  findLedgerEntryIdBySource: vi.fn(),
  insertCreditLedgerEntry: vi.fn(),
}));

const repository = vi.mocked(creditRepository);
const mockedWithTransaction = vi.mocked(withTransaction);

const connection = {} as PoolConnection;

// 서비스는 트랜잭션을 직접 열지 않아요. 테스트에서는 호출자가 여는 것처럼 감싸서 불러요.
const recordCharge = (input: Parameters<typeof recordChargeInTransaction>[1]) =>
  withTransaction((connection) => recordChargeInTransaction(connection, input));
const recordPayment = (input: Parameters<typeof recordPaymentInTransaction>[1]) =>
  withTransaction((connection) => recordPaymentInTransaction(connection, input));
const recordRefund = (input: Parameters<typeof recordRefundInTransaction>[1]) =>
  withTransaction((connection) => recordRefundInTransaction(connection, input));
const recordAdjustment = (input: Parameters<typeof recordAdjustmentInTransaction>[1]) =>
  withTransaction((connection) => recordAdjustmentInTransaction(connection, input));

const USER_ID = 7;
const ADMIN_ID = 3;
const CHARGE_REQUEST_ID = 21;
const PAYMENT_ID = 31;
const REFUND_ID = 41;

/** 정상 흐름의 기본값: 잔액 5,000 · 중복 없음 · 삽입 id 101 */
beforeEach(() => {
  vi.clearAllMocks();

  repository.lockUserCredit.mockResolvedValue({ id: USER_ID, creditBalance: 5000 });
  repository.findLedgerEntryIdBySource.mockResolvedValue(null);
  repository.insertCreditLedgerEntry.mockResolvedValue(101);
  repository.updateUserCreditBalance.mockResolvedValue(true);
  repository.countPaymentRefunds.mockResolvedValue(1);
  repository.findAdminAccountId.mockResolvedValue(ADMIN_ID);
});

describe('SRV-44 충전 원장', () => {
  it('승인된 충전 요청 금액을 더하고 잔액을 같은 트랜잭션에서 바꾼다', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: USER_ID,
      status: 'approved',
      amount: 10000,
      bankDepositId: 55,
      bankDepositAmount: 10000,
      approvedAt: new Date('2027-11-20T01:01:00.000Z'),
    });

    const result = await recordCharge({ userId: USER_ID, chargeRequestId: CHARGE_REQUEST_ID });

    expect(result).toEqual({
      entryId: 101,
      userId: USER_ID,
      entryType: 'charge',
      amount: 10000,
      balanceAfter: 15000,
    });
    expect(repository.insertCreditLedgerEntry).toHaveBeenCalledWith(connection, {
      userId: USER_ID,
      entryType: 'charge',
      amount: 10000,
      balanceAfter: 15000,
      chargeRequestId: CHARGE_REQUEST_ID,
    });
    expect(repository.updateUserCreditBalance).toHaveBeenCalledWith(connection, USER_ID, 15000);
  });

  it('트랜잭션을 직접 여는 버전은 내보내지 않는다 (출처 상태 변경과 원장은 한 트랜잭션이어야 함)', () => {
    expect(creditService).not.toHaveProperty('recordCharge');
    expect(creditService).not.toHaveProperty('recordPayment');
    expect(creditService).not.toHaveProperty('recordRefund');
    expect(creditService).not.toHaveProperty('recordAdjustment');
  });

  it('InTransaction 은 트랜잭션을 새로 열지 않고 넘겨받은 connection 을 쓴다', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: USER_ID,
      status: 'approved',
      amount: 1000,
      bankDepositId: 55,
      bankDepositAmount: 1000,
      approvedAt: new Date(),
    });

    await recordChargeInTransaction(connection, {
      userId: USER_ID,
      chargeRequestId: CHARGE_REQUEST_ID,
    });

    expect(mockedWithTransaction).not.toHaveBeenCalled();
    expect(repository.lockUserCredit).toHaveBeenCalledWith(connection, USER_ID);
    expect(repository.insertCreditLedgerEntry).toHaveBeenCalledWith(connection, expect.anything());
  });

  it('승인 전 · 반려된 충전 요청은 409 CONFLICT 로 막고 아무것도 쓰지 않는다', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: USER_ID,
      status: 'pending',
      amount: 10000,
      bankDepositId: 55,
      bankDepositAmount: 10000,
      approvedAt: null,
    });

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
    expect(repository.updateUserCreditBalance).not.toHaveBeenCalled();
  });

  it('approved 인데 approved_at 이 없으면 상태가 깨진 것으로 보고 409 로 막는다', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: USER_ID,
      status: 'approved',
      amount: 10000,
      bankDepositId: 55,
      bankDepositAmount: 10000,
      approvedAt: null,
    });

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('은행 입금이 연결되지 않은 승인 요청은 409 CONFLICT 로 막는다 (규칙 19)', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: USER_ID,
      status: 'approved',
      amount: 10000,
      bankDepositId: null,
      bankDepositAmount: null,
      approvedAt: new Date(),
    });

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
    expect(repository.updateUserCreditBalance).not.toHaveBeenCalled();
  });

  it('입금 금액이 요청 금액과 다르면 409 CONFLICT 로 막는다 (규칙 20)', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: USER_ID,
      status: 'approved',
      amount: 10000,
      bankDepositId: 55,
      bankDepositAmount: 9000,
      approvedAt: new Date(),
    });

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('이미 크레딧으로 바꾼 충전 요청은 409 CONFLICT 로 막는다', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: USER_ID,
      status: 'approved',
      amount: 10000,
      bankDepositId: 55,
      bankDepositAmount: 10000,
      approvedAt: new Date(),
    });
    repository.findLedgerEntryIdBySource.mockResolvedValue(99);

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(repository.findLedgerEntryIdBySource).toHaveBeenCalledWith(
      connection,
      'charge',
      CHARGE_REQUEST_ID,
    );
    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('다른 사람의 충전 요청이면 404 NOT_FOUND', async () => {
    repository.lockChargeRequest.mockResolvedValue({
      id: CHARGE_REQUEST_ID,
      userId: 999,
      status: 'approved',
      amount: 10000,
      bankDepositId: 55,
      bankDepositAmount: 10000,
      approvedAt: new Date(),
    });

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('없는 충전 요청이면 404 NOT_FOUND', async () => {
    repository.lockChargeRequest.mockResolvedValue(null);

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('없는 회원이면 404 NOT_FOUND', async () => {
    repository.lockUserCredit.mockResolvedValue(null);

    await expect(
      recordChargeInTransaction(connection, {
        userId: USER_ID,
        chargeRequestId: CHARGE_REQUEST_ID,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

describe('SRV-44 결제 원장', () => {
  beforeEach(() => {
    repository.lockPayment.mockResolvedValue({
      id: PAYMENT_ID,
      userId: USER_ID,
      status: 'completed',
      totalAmount: 3000,
    });
  });

  it('결제 총액만큼 빼고 balance_after 를 정확히 남긴다', async () => {
    const result = await recordPayment({ userId: USER_ID, paymentId: PAYMENT_ID });

    expect(result).toEqual({
      entryId: 101,
      userId: USER_ID,
      entryType: 'payment',
      amount: -3000,
      balanceAfter: 2000,
    });
    expect(repository.insertCreditLedgerEntry).toHaveBeenCalledWith(connection, {
      userId: USER_ID,
      entryType: 'payment',
      amount: -3000,
      balanceAfter: 2000,
      paymentId: PAYMENT_ID,
    });
    expect(repository.updateUserCreditBalance).toHaveBeenCalledWith(connection, USER_ID, 2000);
  });

  it('잔액이 모자라면 409 INSUFFICIENT_CREDIT 에 balance · total · shortfall 을 담고 아무것도 쓰지 않는다', async () => {
    repository.lockUserCredit.mockResolvedValue({ id: USER_ID, creditBalance: 1000 });

    await expect(
      recordPaymentInTransaction(connection, { userId: USER_ID, paymentId: PAYMENT_ID }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CREDIT',
      extra: { balance: 1000, total: 3000, shortfall: 2000 },
    });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
    expect(repository.updateUserCreditBalance).not.toHaveBeenCalled();
  });

  it('잔액과 결제 금액이 같으면 잔액 0 까지 차감한다', async () => {
    repository.lockUserCredit.mockResolvedValue({ id: USER_ID, creditBalance: 3000 });

    const result = await recordPaymentInTransaction(connection, {
      userId: USER_ID,
      paymentId: PAYMENT_ID,
    });

    expect(result.balanceAfter).toBe(0);
  });

  it('완료되지 않은 결제(이미 환불됨 등)는 409 CONFLICT 로 막는다 (규칙 13)', async () => {
    repository.lockPayment.mockResolvedValue({
      id: PAYMENT_ID,
      userId: USER_ID,
      status: 'refunded',
      totalAmount: 3000,
    });

    await expect(
      recordPaymentInTransaction(connection, { userId: USER_ID, paymentId: PAYMENT_ID }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
    expect(repository.updateUserCreditBalance).not.toHaveBeenCalled();
  });

  it('이미 차감한 결제는 409 CONFLICT', async () => {
    repository.findLedgerEntryIdBySource.mockResolvedValue(98);

    await expect(
      recordPaymentInTransaction(connection, { userId: USER_ID, paymentId: PAYMENT_ID }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('다른 사람의 결제면 404 NOT_FOUND', async () => {
    repository.lockPayment.mockResolvedValue({
      id: PAYMENT_ID,
      userId: 999,
      status: 'completed',
      totalAmount: 3000,
    });

    await expect(
      recordPaymentInTransaction(connection, { userId: USER_ID, paymentId: PAYMENT_ID }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('없는 결제면 404 NOT_FOUND', async () => {
    repository.lockPayment.mockResolvedValue(null);

    await expect(
      recordPaymentInTransaction(connection, { userId: USER_ID, paymentId: PAYMENT_ID }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('원장을 넣다가 실패하면 잔액을 바꾸지 않는다 (같은 트랜잭션이라 함께 롤백)', async () => {
    repository.insertCreditLedgerEntry.mockRejectedValue(new Error('INSERT 실패'));

    await expect(
      recordPaymentInTransaction(connection, { userId: USER_ID, paymentId: PAYMENT_ID }),
    ).rejects.toThrow('INSERT 실패');

    expect(repository.updateUserCreditBalance).not.toHaveBeenCalled();
  });
});

describe('SRV-44 환불 원장', () => {
  beforeEach(() => {
    repository.lockPaymentRefund.mockResolvedValue({
      id: REFUND_ID,
      paymentId: PAYMENT_ID,
      userId: USER_ID,
      paymentStatus: 'refunded',
      paymentTotalAmount: 2000,
    });
  });

  it('결제 총액을 그대로 돌려주고 balance_after 를 남긴다', async () => {
    const result = await recordRefund({ userId: USER_ID, paymentRefundId: REFUND_ID });

    expect(result).toEqual({
      entryId: 101,
      userId: USER_ID,
      entryType: 'refund',
      amount: 2000,
      balanceAfter: 7000,
    });
    expect(repository.insertCreditLedgerEntry).toHaveBeenCalledWith(connection, {
      userId: USER_ID,
      entryType: 'refund',
      amount: 2000,
      balanceAfter: 7000,
      paymentRefundId: REFUND_ID,
    });
  });

  it('결제가 아직 refunded 가 아니면 409 CONFLICT', async () => {
    repository.lockPaymentRefund.mockResolvedValue({
      id: REFUND_ID,
      paymentId: PAYMENT_ID,
      userId: USER_ID,
      paymentStatus: 'completed',
      paymentTotalAmount: 2000,
    });

    await expect(
      recordRefundInTransaction(connection, { userId: USER_ID, paymentRefundId: REFUND_ID }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('한 결제에 환불 행이 2개 이상이면 409 CONFLICT', async () => {
    repository.countPaymentRefunds.mockResolvedValue(2);

    await expect(
      recordRefundInTransaction(connection, { userId: USER_ID, paymentRefundId: REFUND_ID }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('이미 돌려준 환불은 409 CONFLICT', async () => {
    repository.findLedgerEntryIdBySource.mockResolvedValue(97);

    await expect(
      recordRefundInTransaction(connection, { userId: USER_ID, paymentRefundId: REFUND_ID }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('다른 사람의 환불이면 404 NOT_FOUND', async () => {
    repository.lockPaymentRefund.mockResolvedValue({
      id: REFUND_ID,
      paymentId: PAYMENT_ID,
      userId: 999,
      paymentStatus: 'refunded',
      paymentTotalAmount: 2000,
    });

    await expect(
      recordRefundInTransaction(connection, { userId: USER_ID, paymentRefundId: REFUND_ID }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

describe('SRV-44 관리자 잔액 조정', () => {
  it('늘리는 조정은 잔액 검사 없이 더하고 관리자 · 사유를 함께 남긴다', async () => {
    const result = await recordAdjustment({
      userId: USER_ID,
      adminId: ADMIN_ID,
      amount: 5000,
      reason: ' 현장 환불 ',
    });

    expect(result.balanceAfter).toBe(10000);
    expect(repository.insertCreditLedgerEntry).toHaveBeenCalledWith(connection, {
      userId: USER_ID,
      entryType: 'adjustment',
      amount: 5000,
      balanceAfter: 10000,
      adjustedByAdminId: ADMIN_ID,
      reason: '현장 환불',
    });
  });

  it('줄이는 조정은 잔액 안에서 빼고 balance_after 를 남긴다', async () => {
    const result = await recordAdjustment({
      userId: USER_ID,
      adminId: ADMIN_ID,
      amount: -2000,
      reason: '분실 신고 회수',
    });

    expect(result.balanceAfter).toBe(3000);
    expect(repository.insertCreditLedgerEntry).toHaveBeenCalledWith(
      connection,
      expect.objectContaining({ amount: -2000, balanceAfter: 3000 }),
    );
  });

  it('줄이는 조정이 잔액을 넘으면 409 INSUFFICIENT_CREDIT', async () => {
    await expect(
      recordAdjustmentInTransaction(connection, {
        userId: USER_ID,
        adminId: ADMIN_ID,
        amount: -8000,
        reason: '회수',
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CREDIT',
      extra: { balance: 5000, total: 8000, shortfall: 3000 },
    });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('금액이 0 이거나 정수가 아니면 400 VALIDATION_FAILED (fields.amount)', async () => {
    const zeroAmount = recordAdjustmentInTransaction(connection, {
      userId: USER_ID,
      adminId: ADMIN_ID,
      amount: 0,
      reason: '조정',
    });
    await expect(zeroAmount).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    await expect(zeroAmount).rejects.toHaveProperty('fields.amount');

    await expect(
      recordAdjustmentInTransaction(connection, {
        userId: USER_ID,
        adminId: ADMIN_ID,
        amount: 1.5,
        reason: '조정',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });

    expect(repository.lockUserCredit).not.toHaveBeenCalled();
  });

  it('사유가 비었거나 200자를 넘으면 400 VALIDATION_FAILED (fields.reason)', async () => {
    const emptyReason = recordAdjustmentInTransaction(connection, {
      userId: USER_ID,
      adminId: ADMIN_ID,
      amount: 1000,
      reason: '   ',
    });
    await expect(emptyReason).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    await expect(emptyReason).rejects.toHaveProperty('fields.reason');

    const longReason = recordAdjustmentInTransaction(connection, {
      userId: USER_ID,
      adminId: ADMIN_ID,
      amount: 1000,
      reason: '가'.repeat(201),
    });
    await expect(longReason).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    await expect(longReason).rejects.toHaveProperty('fields.reason');
  });

  it('없는 관리자 계정이면 404 NOT_FOUND', async () => {
    repository.findAdminAccountId.mockResolvedValue(null);

    await expect(
      recordAdjustmentInTransaction(connection, {
        userId: USER_ID,
        adminId: ADMIN_ID,
        amount: 1000,
        reason: '조정',
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

    expect(repository.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });
});
