import { SignJWT } from 'jose';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import {
  encodeTransactionCursor,
  type CreditSummary,
  type CreditTransaction,
  type CreditTransactionPage,
} from '../src/models/credit.model.js';
import type { User } from '../src/models/user.model.js';
import type { CreditSummaryRow } from '../src/repositories/credit.repository.js';
import type { CreditTransactionRow } from '../src/repositories/credit.repository.js';
import type { PublicSettings } from '../src/models/public-settings.model.js';

// CI 에는 MySQL 이 없어서 회원 저장소 · 크레딧 저장소 · 공개 설정을 가짜로 바꿔요.
const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeCredit = vi.hoisted(() => ({
  findCreditSummary: vi.fn(),
  findCreditTransactions: vi.fn(),
  findCreditTransactionSummary: vi.fn(),
}));
const fakePublicSettings = vi.hoisted(() => ({ getPublicSettings: vi.fn() }));

vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/credit.repository.js', () => fakeCredit);
vi.mock('../src/services/public-settings.service.js', () => fakePublicSettings);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';
const OTHER_SECRET = 'other-secret-0123456789-abcdefghijklmno';

function user(overrides: Partial<User> = {}): User {
  return {
    id: 1042,
    authProvider: 'google',
    authSubject: 'google-sub-1042',
    email: 'jaewon@sdh.hs.kr',
    googleHostedDomain: 'sdh.hs.kr',
    name: '이재원',
    schoolMemberId: 7,
    verifiedAt: '2026-10-20T01:30:00.000Z',
    verifiedByUserId: null,
    verifiedByAdminId: null,
    depositCode: '2205',
    creditBalance: 12400,
    lastLoginAt: '2026-10-23T00:00:00.000Z',
    createdAt: '2026-10-20T01:30:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function publicSettings(overrides: Partial<PublicSettings> = {}): PublicSettings {
  return {
    appOpen: true,
    eventName: '2026 디지텍 바자회',
    eventStartDate: '2026-10-23',
    eventEndDate: '2026-10-24',
    depositAccount: { bank: '예시은행', accountNo: '000-1234-5678-90', holder: '디지텍 학생회' },
    depositorNameRule: '{studentNo} {name}',
    depositorNameExample: '2205 이재원',
    depositorNameRuleWithCode: '{depositCode} {name}',
    depositorNameExampleWithCode: 'V3071 김하린',
    chargeMin: 1000,
    chargeMax: null,
    balanceLimit: null,
    ...overrides,
  };
}

function summary(overrides: Partial<CreditSummaryRow> = {}): CreditSummaryRow {
  return {
    balance: 12400,
    used: 17600,
    pendingChargeAmount: 0,
    asOf: '2026-10-23T03:05:00.000Z',
    ...overrides,
  };
}

/** 원장 한 줄 (기본값은 결제) */
function row(overrides: Partial<CreditTransactionRow> = {}): CreditTransactionRow {
  return {
    source: 'ledger',
    sourceId: 5702,
    entryType: 'payment',
    amount: -3500,
    occurredAt: '2026-10-23T02:41:10.000Z',
    chargeRequestId: null,
    paymentId: 5702,
    paymentRefundId: null,
    refundPaymentId: null,
    reason: null,
    chargeStatus: null,
    depositorName: null,
    paymentStatus: 'completed',
    boothName: '3-1 로제떡볶이',
    firstMenuName: '로제떡볶이',
    itemCount: 2,
    ...overrides,
  };
}

/** 테스트용 Access 토큰 (실제 발급은 /auth/social · /auth/refresh) */
function signToken({
  sub = '1042',
  secret = SECRET,
  expiresAt = '30m',
}: { sub?: string; secret?: string; expiresAt?: string | number } = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(secret));
}

function bodyOf<T>(res: Response): T {
  return res.body as T;
}

const anyString = expect.any(String) as string;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);

  fakeUsers.findById.mockResolvedValue(user());
  fakePublicSettings.getPublicSettings.mockResolvedValue(publicSettings());
  fakeCredit.findCreditSummary.mockResolvedValue(summary());
  fakeCredit.findCreditTransactions.mockResolvedValue([row()]);
  fakeCredit.findCreditTransactionSummary.mockResolvedValue({ chargeTotal: 10000, useTotal: 2000 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('GET /me/credit', () => {
  it('잔액 · 사용액 · 충전 대기 금액 · 기준 시각을 돌려준다', async () => {
    const token = await signToken();

    const res = await request(app).get('/me/credit').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(bodyOf<CreditSummary>(res)).toEqual({
      balance: 12400,
      used: 17600,
      pendingChargeAmount: 0,
      asOf: '2026-10-23T03:05:00.000Z',
    });
    expect(fakeCredit.findCreditSummary).toHaveBeenCalledWith(1042);
  });

  it('토큰이 없거나 위조면 401 UNAUTHORIZED', async () => {
    const noHeader = await request(app).get('/me/credit');
    expect(noHeader.status).toBe(401);
    expect(noHeader.body).toMatchObject({ code: 'UNAUTHORIZED', requestId: anyString });

    const wrongSecret = await request(app)
      .get('/me/credit')
      .set('Authorization', `Bearer ${await signToken({ secret: OTHER_SECRET })}`);
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeCredit.findCreditSummary).not.toHaveBeenCalled();
  });

  it('만료된 토큰이면 401 TOKEN_EXPIRED', async () => {
    const oneMinuteAgo = Math.floor(Date.now() / 1000) - 60;

    const res = await request(app)
      .get('/me/credit')
      .set('Authorization', `Bearer ${await signToken({ expiresAt: oneMinuteAgo })}`);

    expect(res.status).toBe(401);
    expect(bodyOf<{ code: string }>(res).code).toBe('TOKEN_EXPIRED');
  });

  it('앱이 아직 공개되지 않았으면 503 APP_NOT_OPEN', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue(publicSettings({ appOpen: false }));

    const res = await request(app)
      .get('/me/credit')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(503);
    expect(bodyOf<{ code: string }>(res).code).toBe('APP_NOT_OPEN');
    expect(fakeCredit.findCreditSummary).not.toHaveBeenCalled();
  });

  it('그 사이 탈퇴해 회원을 못 찾으면 404 NOT_FOUND', async () => {
    fakeCredit.findCreditSummary.mockResolvedValue(null);

    const res = await request(app)
      .get('/me/credit')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(404);
    expect(bodyOf<{ code: string }>(res).code).toBe('NOT_FOUND');
  });
});

describe('GET /transactions', () => {
  it('원장과 승인 전 충전 요청을 API 모양에 맞춰 돌려주고, 첫 페이지에 합계를 넣는다', async () => {
    fakeCredit.findCreditTransactions.mockResolvedValue([
      row(),
      row({
        sourceId: 12,
        entryType: 'adjustment',
        amount: -5000,
        occurredAt: '2026-10-23T02:20:00.000Z',
        paymentId: null,
        paymentStatus: null,
        boothName: null,
        firstMenuName: null,
        itemCount: 0,
        reason: '같은 입금으로 두 번 승인된 충전 정정',
      }),
      row({
        sourceId: 498,
        entryType: 'charge',
        amount: 10000,
        occurredAt: '2026-10-23T02:05:00.000Z',
        chargeRequestId: 498,
        chargeStatus: 'approved',
        depositorName: '2205 이재원',
        paymentId: null,
        paymentStatus: null,
        boothName: null,
        firstMenuName: null,
        itemCount: 0,
      }),
      row({
        source: 'charge_request',
        sourceId: 499,
        entryType: null,
        amount: 2000,
        occurredAt: '2026-10-23T01:50:00.000Z',
        chargeRequestId: 499,
        chargeStatus: 'needs_review',
        depositorName: '2205 이재원',
        paymentId: null,
        paymentStatus: null,
        boothName: null,
        firstMenuName: null,
        itemCount: 0,
      }),
    ]);

    const res = await request(app)
      .get('/transactions')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(bodyOf<CreditTransactionPage>(res)).toEqual({
      items: [
        {
          id: 'payment-5702',
          type: 'purchase',
          title: '3-1 로제떡볶이',
          subtitle: '로제떡볶이 외 1개',
          occurredAt: '2026-10-23T02:41:10.000Z',
          status: 'completed',
          amount: -3500,
          refId: 5702,
        },
        {
          id: 'adjustment-12',
          type: 'adjustment',
          title: '크레딧 조정',
          subtitle: '같은 입금으로 두 번 승인된 충전 정정',
          occurredAt: '2026-10-23T02:20:00.000Z',
          status: 'completed',
          amount: -5000,
          refId: 12,
        },
        {
          id: 'charge-498',
          type: 'charge',
          title: '크레딧 충전',
          subtitle: '입금자명 2205 이재원',
          occurredAt: '2026-10-23T02:05:00.000Z',
          status: 'approved',
          amount: 10000,
          refId: 498,
        },
        {
          id: 'charge-499',
          type: 'charge',
          title: '크레딧 충전',
          subtitle: '입금자명 2205 이재원',
          occurredAt: '2026-10-23T01:50:00.000Z',
          // 승인 전 충전 요청도 상태가 그대로 보여요.
          status: 'needs_review',
          amount: 2000,
          refId: 499,
        },
      ],
      summary: { chargeTotal: 10000, useTotal: 2000 },
      nextCursor: null,
    });

    // limit 을 안 보내면 기본 30 이고, '더 있는지' 알려고 한 줄 더 읽어요.
    expect(fakeCredit.findCreditTransactions).toHaveBeenCalledWith(1042, {
      entryTypes: undefined,
      includeChargeRequests: true,
      cursor: undefined,
      limit: 31,
    });
    expect(fakeCredit.findCreditTransactionSummary).toHaveBeenCalledWith(1042);
  });

  it('환불은 원래 결제 id 를 refId 로 보내고, 부스 이름 · 메뉴 요약으로 보여 준다', async () => {
    fakeCredit.findCreditTransactions.mockResolvedValue([
      row({
        sourceId: 900,
        entryType: 'refund',
        amount: 3500,
        paymentId: null,
        paymentRefundId: 88,
        refundPaymentId: 5702,
        itemCount: 1,
        firstMenuName: '로제떡볶이',
        paymentStatus: 'refunded',
      }),
    ]);

    const res = await request(app)
      .get('/transactions')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    const [refund] = bodyOf<CreditTransactionPage>(res).items;
    expect(refund).toEqual({
      id: 'refund-88',
      type: 'refund',
      title: '3-1 로제떡볶이',
      subtitle: '로제떡볶이 환불',
      occurredAt: '2026-10-23T02:41:10.000Z',
      status: 'completed',
      amount: 3500,
      // 환불 행 id 가 아니라 결제 상세를 열 수 있는 결제 id 예요.
      refId: 5702,
    });
  });

  it('메뉴가 한 가지면 "외 N개" 를 붙이지 않고, 이름을 못 찾으면 null', async () => {
    fakeCredit.findCreditTransactions.mockResolvedValue([
      row({ sourceId: 1, firstMenuName: '타코야끼 8알', itemCount: 1 }),
      row({ sourceId: 2, boothName: null, firstMenuName: null, itemCount: 0 }),
    ]);

    const res = await request(app)
      .get('/transactions')
      .set('Authorization', `Bearer ${await signToken()}`);

    const items = bodyOf<CreditTransactionPage>(res).items;
    expect(items[0].subtitle).toBe('타코야끼 8알');
    expect(items[0].title).toBe('3-1 로제떡볶이');
    // 부스 이름을 못 찾으면 '결제' 로 대신해요.
    expect(items[1].title).toBe('결제');
    expect(items[1].subtitle).toBeNull();
  });

  it('type 필터는 charge · purchase 만 받고, purchase 는 환불까지 함께 조회한다', async () => {
    const token = await signToken();

    await request(app).get('/transactions?type=purchase').set('Authorization', `Bearer ${token}`);
    expect(fakeCredit.findCreditTransactions).toHaveBeenLastCalledWith(1042, {
      entryTypes: ['payment', 'refund'],
      includeChargeRequests: false,
      cursor: undefined,
      limit: 31,
    });

    await request(app).get('/transactions?type=charge').set('Authorization', `Bearer ${token}`);
    expect(fakeCredit.findCreditTransactions).toHaveBeenLastCalledWith(1042, {
      entryTypes: ['charge'],
      includeChargeRequests: true,
      cursor: undefined,
      limit: 31,
    });
  });

  it('cursor 는 base64url 로 디코드해 (시각, id) 다음 조회에 쓰고, 다음 페이지는 summary: null', async () => {
    const cursor = encodeTransactionCursor({
      occurredAt: '2026-10-23T02:41:10.000Z',
      id: 20,
      source: 'ledger',
    });

    const res = await request(app)
      .get(`/transactions?limit=2&cursor=${cursor}`)
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(fakeCredit.findCreditTransactions).toHaveBeenCalledWith(1042, {
      entryTypes: undefined,
      includeChargeRequests: true,
      cursor: { occurredAt: '2026-10-23T02:41:10.000Z', id: 20, source: 'ledger' },
      limit: 3,
    });
    // 첫 페이지가 아니라서 합계를 다시 세지 않아요.
    expect(fakeCredit.findCreditTransactionSummary).not.toHaveBeenCalled();
    expect(bodyOf<CreditTransactionPage>(res).summary).toBeNull();
  });

  it('더 읽을 줄이 있으면 마지막 줄의 (시각, id) 를 base64url nextCursor 로 돌려준다', async () => {
    // limit 2 인데 3줄이 왔어요 → 한 페이지는 2줄, 다음 페이지가 있어요.
    fakeCredit.findCreditTransactions.mockResolvedValue([
      row({ sourceId: 30, paymentId: 30, occurredAt: '2026-10-23T03:00:00.000Z' }),
      row({ sourceId: 20, paymentId: 20, occurredAt: '2026-10-23T02:00:00.000Z' }),
      row({ sourceId: 10, paymentId: 10, occurredAt: '2026-10-23T01:00:00.000Z' }),
    ]);

    const res = await request(app)
      .get('/transactions?limit=2')
      .set('Authorization', `Bearer ${await signToken()}`);

    const page = bodyOf<CreditTransactionPage>(res);
    expect(page.items.map((item: CreditTransaction) => item.id)).toEqual([
      'payment-30',
      'payment-20',
    ]);
    expect(page.items).toHaveLength(2);
    expect(page.summary).toEqual({ chargeTotal: 10000, useTotal: 2000 });
    expect(page.nextCursor).toBe(
      encodeTransactionCursor({
        occurredAt: '2026-10-23T02:00:00.000Z',
        id: 20,
        source: 'ledger',
      }),
    );
    // 앱은 이 값을 그대로 다시 보내요.
    expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('다음 페이지가 없으면 nextCursor 는 null', async () => {
    fakeCredit.findCreditTransactions.mockResolvedValue([
      row({ sourceId: 30, paymentId: 30 }),
      row({ sourceId: 20, paymentId: 20 }),
    ]);

    const res = await request(app)
      .get('/transactions?limit=2')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(bodyOf<CreditTransactionPage>(res).nextCursor).toBeNull();
  });

  it('쿼리가 틀리면 400 VALIDATION_FAILED (fields 에 칸별 이유)', async () => {
    const token = await signToken();

    const badType = await request(app)
      .get('/transactions?type=refund')
      .set('Authorization', `Bearer ${token}`);
    expect(badType.status).toBe(400);
    expect(badType.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(bodyOf<{ fields: Record<string, string> }>(badType).fields.type).toBe(
      'type 은 charge · purchase 중 하나로 보내 주세요.',
    );

    const tooMany = await request(app)
      .get('/transactions?limit=101')
      .set('Authorization', `Bearer ${token}`);
    expect(tooMany.status).toBe(400);
    expect(bodyOf<{ fields: Record<string, string> }>(tooMany).fields.limit).toBe(
      'limit 은 100 이하여야 해요.',
    );

    const zero = await request(app)
      .get('/transactions?limit=0')
      .set('Authorization', `Bearer ${token}`);
    expect(zero.status).toBe(400);

    for (const cursor of ['payment-5702', '5700', 'bm90LWpzb24']) {
      const badCursor = await request(app)
        .get(`/transactions?cursor=${cursor}`)
        .set('Authorization', `Bearer ${token}`);
      expect(badCursor.status, cursor).toBe(400);
      expect(bodyOf<{ fields: Record<string, string> }>(badCursor).fields.cursor).toBe(
        'cursor 는 nextCursor 값을 그대로 보내 주세요.',
      );
    }

    expect(fakeCredit.findCreditTransactions).not.toHaveBeenCalled();
  });

  it('토큰이 없으면 401, 앱이 비공개면 503 (조회하지 않아요)', async () => {
    const noHeader = await request(app).get('/transactions');
    expect(noHeader.status).toBe(401);

    fakePublicSettings.getPublicSettings.mockResolvedValue(publicSettings({ appOpen: false }));
    const closed = await request(app)
      .get('/transactions')
      .set('Authorization', `Bearer ${await signToken()}`);
    expect(closed.status).toBe(503);
    expect(bodyOf<{ code: string }>(closed).code).toBe('APP_NOT_OPEN');

    expect(fakeCredit.findCreditTransactions).not.toHaveBeenCalled();
  });
});
