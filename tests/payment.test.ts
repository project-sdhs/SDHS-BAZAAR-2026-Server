import { SignJWT } from 'jose';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { logger } from '../src/config/logger.js';
import { requestHashOf } from '../src/middlewares/idempotency.js';
import type { BoothSummary } from '../src/models/booth-detail.model.js';
import type { PaymentDetail, QrPayInfo } from '../src/models/payment.model.js';
import type { User } from '../src/models/user.model.js';

/**
 * SRV-28: QR 결제 API 테스트 (단위)
 *
 * CI 에는 MySQL · Redis 가 없어서 저장소 · 트랜잭션 · 횟수 제한 · 중복 요청 키를 가짜로 바꿔요.
 * 실제 DB 동작(동시 결제 · 결제 번호 · 잔액 · 원장)은 `tests/db/payment.test.ts` 에서 확인해요.
 */

const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakePublicSettings = vi.hoisted(() => ({ getPublicSettings: vi.fn() }));
const fakeRateLimit = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const fakeIdempotency = vi.hoisted(() => ({
  beginIdempotentRequest: vi.fn(),
  saveIdempotentResponse: vi.fn(),
  releaseIdempotentRequest: vi.fn(),
}));
const fakeTransaction = vi.hoisted(() => ({ withTransaction: vi.fn() }));
const fakeCreditRepository = vi.hoisted(() => ({ lockUserCredit: vi.fn() }));
const fakeCreditService = vi.hoisted(() => ({ recordPaymentInTransaction: vi.fn() }));
const fakeBoothDetail = vi.hoisted(() => ({
  findSummaryById: vi.fn(),
  findMenus: vi.fn(),
}));
const fakeBoothOperation = vi.hoisted(() => ({ findBoothOperation: vi.fn() }));
const fakePayments = vi.hoisted(() => ({
  findQrCode: vi.fn(),
  isOldQrBlocked: vi.fn(),
  findMenusForPayment: vi.fn(),
  isDailyPaymentNoReset: vi.fn(),
  readTransactionTime: vi.fn(),
  reservePaymentNo: vi.fn(),
  insertPayment: vi.fn(),
  insertPaymentItems: vi.fn(),
  findPaymentByKey: vi.fn(),
  findPaymentDetail: vi.fn(),
}));
// sse.js 는 결제 이벤트 발행(sseHub.publish)과 부스 운영 스트림(openSseStream, SRV-30)을 함께 내요.
// 이 테스트는 결제만 보므로 스트림은 아무것도 하지 않는 가짜로 둬요.
const fakeSse = vi.hoisted(() => ({
  sseHub: { publish: vi.fn() },
  openSseStream: () => () => undefined,
}));

vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/services/public-settings.service.js', () => fakePublicSettings);
vi.mock('../src/db/rate-limit.js', () => fakeRateLimit);
vi.mock('../src/db/idempotency.js', () => fakeIdempotency);
vi.mock('../src/db/transaction.js', () => fakeTransaction);
vi.mock('../src/repositories/credit.repository.js', () => fakeCreditRepository);
vi.mock('../src/services/credit.service.js', () => fakeCreditService);
vi.mock('../src/repositories/booth-detail.repository.js', () => fakeBoothDetail);
vi.mock('../src/repositories/booth-operation.repository.js', () => fakeBoothOperation);
vi.mock('../src/repositories/payment.repository.js', () => fakePayments);
vi.mock('../src/middlewares/sse.js', () => fakeSse);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';
const OTHER_SECRET = 'other-secret-0123456789-abcdefghijklmno';
const IDEMPOTENCY_KEY = '3f0f8f1a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const ANY_STRING = expect.any(String) as string;

function bodyOf<T>(res: Response): T {
  return res.body as T;
}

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
    lastLoginAt: null,
    createdAt: '2026-10-20T01:30:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function boothSummary(overrides: Partial<BoothSummary> = {}): BoothSummary {
  return {
    id: 23,
    name: '2-3 타코야끼',
    class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
    category: '간식',
    type: 'normal',
    status: 'open',
    location: null,
    openTime: '00:00',
    closeTime: '23:59',
    minPrice: 1800,
    menuCount: 2,
    imageUrl: null,
    ...overrides,
  };
}

/** QR 조회 · 결제 화면 메뉴 (품절 하나 포함) */
const menus = [
  {
    id: 301,
    name: '타코야끼 8알',
    description: '소스 3종 중 선택',
    price: 3000,
    onSale: true,
    sortOrder: 1,
    imageUrl: '/files/menus/301-4c1d.webp',
  },
  {
    id: 302,
    name: '타코야끼 4알',
    description: '맛보기',
    price: 1800,
    onSale: true,
    sortOrder: 2,
    imageUrl: null,
  },
  {
    id: 304,
    name: '라무네',
    description: null,
    price: 2000,
    onSale: false,
    sortOrder: 3,
    imageUrl: null,
  },
];

function paymentDetail(overrides: Partial<PaymentDetail> = {}): PaymentDetail {
  return {
    id: 5821,
    no: 31,
    booth: { id: 23, name: '2-3 타코야끼' },
    total: 4800,
    balanceBefore: 12400,
    balanceAfter: 7600,
    items: [
      { menuId: 301, name: '타코야끼 8알', unitPrice: 3000, quantity: 1, amount: 3000 },
      { menuId: 302, name: '타코야끼 4알', unitPrice: 1800, quantity: 1, amount: 1800 },
    ],
    paidAt: '2026-10-23T03:12:45.000Z',
    status: 'completed',
    source: 'print',
    refundedAt: null,
    ...overrides,
  };
}

/** 트랜잭션에서 읽는 DB 시각 T (2026-10-23 12:12:45 KST) */
const TRANSACTION_TIME = new Date('2026-10-23T03:12:45.000Z');

/** `findMenusForPayment` 가 돌려주는 모양 (이 부스 메뉴 · 품절 · 삭제 표시 포함) */
const PAYMENT_MENUS = menus.map((menu) => ({
  id: menu.id,
  boothId: 23,
  name: menu.name,
  price: menu.price,
  onSale: menu.onSale,
  deleted: false,
}));

/** 운영 중 부스 (00:00~23:59 라 테스트 실행 시각과 상관없어요) */
function operation(overrides: Record<string, unknown> = {}) {
  return {
    id: 23,
    name: '2-3 타코야끼',
    manualStatus: 'open',
    orderingPaused: false,
    pausedAt: null,
    openTime: '00:00:00',
    closeTime: '23:59:59',
    ...overrides,
  };
}

function signToken({
  sub = '1042',
  secret = SECRET,
}: { sub?: string; secret?: string } = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('30m')
    .sign(new TextEncoder().encode(secret));
}

async function authHeader(): Promise<[string, string]> {
  return ['Authorization', `Bearer ${await signToken()}`];
}

function payBody(overrides: Record<string, unknown> = {}) {
  return {
    qrCode: 'K7Q2M9X4TB',
    source: 'print',
    items: [
      { menuId: 301, quantity: 1 },
      { menuId: 302, quantity: 1 },
    ],
    clientTotal: 4800,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);

  fakeUsers.findById.mockResolvedValue(user());
  fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: true });
  fakeRateLimit.checkRateLimit.mockResolvedValue({
    allowed: true,
    count: 1,
    remaining: 29,
    retryAfterSeconds: 0,
  });
  fakeIdempotency.beginIdempotentRequest.mockResolvedValue({ state: 'started' });
  fakeIdempotency.saveIdempotentResponse.mockResolvedValue(undefined);
  fakeIdempotency.releaseIdempotentRequest.mockResolvedValue(undefined);
  fakeTransaction.withTransaction.mockImplementation(
    (fn: (connection: unknown) => Promise<unknown>) => fn({}),
  );
  fakeCreditRepository.lockUserCredit.mockResolvedValue({ id: 1042, creditBalance: 12400 });
  fakeCreditService.recordPaymentInTransaction.mockResolvedValue({
    entryId: 900,
    userId: 1042,
    entryType: 'payment',
    amount: -4800,
    balanceAfter: 7600,
  });
  fakeBoothDetail.findSummaryById.mockResolvedValue(boothSummary());
  fakeBoothDetail.findMenus.mockResolvedValue(menus.filter((menu) => menu.onSale));
  fakeBoothOperation.findBoothOperation.mockResolvedValue(operation());
  fakePayments.findQrCode.mockResolvedValue({ boothId: 23, deactivatedAt: null });
  fakePayments.isOldQrBlocked.mockResolvedValue(true);
  fakePayments.findMenusForPayment.mockResolvedValue(PAYMENT_MENUS);
  fakePayments.isDailyPaymentNoReset.mockResolvedValue(true);
  fakePayments.readTransactionTime.mockResolvedValue(TRANSACTION_TIME);
  fakePayments.reservePaymentNo.mockResolvedValue(31);
  fakePayments.insertPayment.mockResolvedValue(5821);
  fakePayments.insertPaymentItems.mockResolvedValue(undefined);
  fakePayments.findPaymentByKey.mockResolvedValue(null);
  fakePayments.findPaymentDetail.mockResolvedValue(paymentDetail());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('GET /pay/qr/{code}', () => {
  it('QR 로 결제 화면 정보(부스 · 메뉴 · 잔액)를 돌려준다', async () => {
    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set(...(await authHeader()));

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toEqual(ANY_STRING);

    const body = bodyOf<QrPayInfo>(res);
    expect(Object.keys(body)).toEqual(['code', 'source', 'booth', 'menus', 'balance']);
    expect(body.code).toBe('K7Q2M9X4TB');
    // src 를 보내지 않으면 인쇄 QR(print) 이에요.
    expect(body.source).toBe('print');
    expect(body.booth).toMatchObject({ id: 23, name: '2-3 타코야끼', status: 'open' });
    // 판매 중인 메뉴만 표시 순서대로 내려줘요. (품절 메뉴 304 는 빠져요)
    expect(body.menus.map((menu) => menu.id)).toEqual([301, 302]);
    expect(body.menus.every((menu) => menu.onSale)).toBe(true);
    expect(fakeBoothDetail.findMenus).toHaveBeenCalledWith(23, true);
    expect(body.balance).toBe(12400);
  });

  it('?src=board 면 출처를 그대로 돌려준다', async () => {
    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB?src=board')
      .set(...(await authHeader()));

    expect(res.status).toBe(200);
    expect(bodyOf<QrPayInfo>(res).source).toBe('board');
  });

  it('모르는 src 값은 400 VALIDATION_FAILED (fields.src)', async () => {
    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB?src=tablet')
      .set(...(await authHeader()));

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { src: ANY_STRING },
    });
    expect(fakePayments.findQrCode).not.toHaveBeenCalled();
  });

  it.each(['SHORT', 'K7Q2M9X4TBX', 'K7Q2M9X4T!'])(
    'QR 코드가 영문·숫자 10자리가 아니면(%s) 400 VALIDATION_FAILED',
    async (code) => {
      const res = await request(app)
        .get(`/pay/qr/${encodeURIComponent(code)}`)
        .set(...(await authHeader()));

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: { code: ANY_STRING } });
    },
  );

  it('없는 QR 이면 404 QR_INVALID', async () => {
    fakePayments.findQrCode.mockResolvedValue(null);

    const res = await request(app)
      .get('/pay/qr/AAAAAAAAAA')
      .set(...(await authHeader()));

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'QR_INVALID', requestId: ANY_STRING });
  });

  it('재발급 전 QR 은 설정이 막고 있으면 409 QR_INVALID', async () => {
    fakePayments.findQrCode.mockResolvedValue({
      boothId: 23,
      deactivatedAt: new Date('2026-10-23T04:00:00Z'),
    });

    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set(...(await authHeader()));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'QR_INVALID' });
  });

  it('설정이 옛 QR 을 막지 않으면 지난 QR 도 열어 준다', async () => {
    fakePayments.findQrCode.mockResolvedValue({
      boothId: 23,
      deactivatedAt: new Date('2026-10-23T04:00:00Z'),
    });
    fakePayments.isOldQrBlocked.mockResolvedValue(false);

    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set(...(await authHeader()));

    expect(res.status).toBe(200);
  });

  it('숨김 부스의 QR 이면 404 QR_INVALID', async () => {
    fakeBoothDetail.findSummaryById.mockResolvedValue(null);

    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set(...(await authHeader()));

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'QR_INVALID' });
  });

  it('주문을 멈춘 부스면 409 ORDERING_PAUSED (pausedAt · booth)', async () => {
    fakeBoothOperation.findBoothOperation.mockResolvedValue(
      operation({ orderingPaused: true, pausedAt: '2026-10-23T03:05:00.000Z' }),
    );

    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set(...(await authHeader()));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'ORDERING_PAUSED',
      pausedAt: '2026-10-23T03:05:00.000Z',
      booth: { id: 23, name: '2-3 타코야끼' },
    });
    expect(fakeBoothDetail.findMenus).not.toHaveBeenCalled();
  });

  it.each([['closed'], ['preparing']])(
    '마감 · 준비 중 부스면(%s) 409 BOOTH_CLOSED',
    async (manualStatus) => {
      fakeBoothOperation.findBoothOperation.mockResolvedValue(operation({ manualStatus }));

      const res = await request(app)
        .get('/pay/qr/K7Q2M9X4TB')
        .set(...(await authHeader()));

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'BOOTH_CLOSED' });
    },
  );

  it('앱이 공개되지 않았으면 503 APP_NOT_OPEN', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: false });

    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set(...(await authHeader()));

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
  });

  it('QR 조회 횟수를 넘기면 429 RATE_LIMITED (Retry-After)', async () => {
    fakeRateLimit.checkRateLimit.mockResolvedValue({
      allowed: false,
      count: 31,
      remaining: 0,
      retryAfterSeconds: 42,
    });

    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set(...(await authHeader()));

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED' });
    expect(res.headers['retry-after']).toBe('42');
  });

  it('토큰이 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/pay/qr/K7Q2M9X4TB');

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakePayments.findQrCode).not.toHaveBeenCalled();
  });

  it('다른 비밀키로 만든 토큰이면 401 UNAUTHORIZED', async () => {
    const res = await request(app)
      .get('/pay/qr/K7Q2M9X4TB')
      .set('Authorization', `Bearer ${await signToken({ secret: OTHER_SECRET })}`);

    expect(res.status).toBe(401);
  });
});

describe('POST /payments', () => {
  it('결제하면 영수증을 200 으로 돌려주고, 결제 · 원장을 한 번만 만든다', async () => {
    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(200);

    const body = bodyOf<PaymentDetail>(res);
    expect(Object.keys(body)).toEqual([
      'id',
      'no',
      'booth',
      'total',
      'balanceBefore',
      'balanceAfter',
      'items',
      'paidAt',
    ]);
    expect(body).toMatchObject({
      id: 5821,
      no: 31,
      booth: { id: 23, name: '2-3 타코야끼' },
      total: 4800,
      balanceBefore: 12400,
      balanceAfter: 7600,
    });

    // 같은 키(소문자) · 같은 본문 해시로 저장해요.
    expect(fakePayments.insertPayment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 1042,
        boothId: 23,
        source: 'print',
        paymentNo: 31,
        total: 4800,
        idempotencyKey: IDEMPOTENCY_KEY,
        requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      }),
    );
    // 결제 당시 이름 · 단가를 복사해 넣어요.
    expect(fakePayments.insertPaymentItems).toHaveBeenCalledWith(expect.anything(), 5821, [
      { menuId: 301, name: '타코야끼 8알', unitPrice: 3000, quantity: 1, amount: 3000 },
      { menuId: 302, name: '타코야끼 4알', unitPrice: 1800, quantity: 1, amount: 1800 },
    ]);
    expect(fakeCreditService.recordPaymentInTransaction).toHaveBeenCalledWith(expect.anything(), {
      userId: 1042,
      paymentId: 5821,
    });

    // 커밋 뒤에 부스 결제 채널로 알려요. (이름은 가려서)
    expect(fakeSse.sseHub.publish).toHaveBeenCalledTimes(1);
    expect(fakeSse.sseHub.publish).toHaveBeenCalledWith(
      'booth:23:payments',
      'payment.created',
      expect.objectContaining({
        id: 5821,
        no: 31,
        total: 4800,
        buyerMasked: '이*원',
        itemsSummary: '타코야끼 8알 · 타코야끼 4알',
      }),
    );
  });

  it('수량이 2 이상이면 SSE 요약에 × 수량을 붙인다', async () => {
    fakePayments.findMenusForPayment.mockResolvedValue(PAYMENT_MENUS);
    fakePayments.findPaymentDetail.mockResolvedValue(
      paymentDetail({
        total: 6000,
        items: [{ menuId: 301, name: '타코야끼 8알', unitPrice: 3000, quantity: 2, amount: 6000 }],
      }),
    );

    await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody({ items: [{ menuId: 301, quantity: 2 }], clientTotal: 6000 }))
      .expect(200);

    expect(fakeSse.sseHub.publish).toHaveBeenCalledWith(
      'booth:23:payments',
      'payment.created',
      expect.objectContaining({
        itemsSummary: '타코야끼 8알 × 2',
        items: [{ name: '타코야끼 8알', quantity: 2 }],
      }),
    );
  });

  it('잔액이 모자라면 409 INSUFFICIENT_CREDIT (balance · total · shortfall)', async () => {
    fakeCreditRepository.lockUserCredit.mockResolvedValue({ id: 1042, creditBalance: 3000 });

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'INSUFFICIENT_CREDIT',
      balance: 3000,
      total: 4800,
      shortfall: 1800,
    });
    expect(fakePayments.insertPayment).not.toHaveBeenCalled();
    expect(fakeSse.sseHub.publish).not.toHaveBeenCalled();
  });

  it('품절 · 사라진 메뉴가 있으면 409 MENU_CHANGED (serverTotal: null · 바뀐 메뉴)', async () => {
    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody({ items: [{ menuId: 304, quantity: 1 }], clientTotal: 2000 }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'MENU_CHANGED',
      serverTotal: null,
      changedMenuIds: [304],
    });
    expect(fakePayments.insertPayment).not.toHaveBeenCalled();
  });

  it('앱이 보여 준 합계가 서버 계산과 다르면 409 MENU_CHANGED (serverTotal)', async () => {
    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody({ clientTotal: 3000 }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'MENU_CHANGED',
      serverTotal: 4800,
      changedMenuIds: [],
    });
  });

  it('다른 부스의 메뉴 · 없는 메뉴 id 는 400 VALIDATION_FAILED (결제 · 원장 · 번호가 남지 않는다)', async () => {
    // 302 는 다른 부스(99) 메뉴, 999 는 어디에도 없는 메뉴예요.
    fakePayments.findMenusForPayment.mockResolvedValue([
      ...PAYMENT_MENUS.filter((menu) => menu.id !== 302),
      { id: 302, boothId: 99, name: '다른 부스 메뉴', price: 1800, onSale: true, deleted: false },
    ]);

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { items: expect.stringContaining('302') as string },
    });
    expect(fakePayments.reservePaymentNo).not.toHaveBeenCalled();
    expect(fakePayments.insertPayment).not.toHaveBeenCalled();
    expect(fakePayments.insertPaymentItems).not.toHaveBeenCalled();
    expect(fakeCreditService.recordPaymentInTransaction).not.toHaveBeenCalled();
    expect(fakeSse.sseHub.publish).not.toHaveBeenCalled();
  });

  it('이 부스에서 삭제된 메뉴면 409 MENU_CHANGED (serverTotal: null)', async () => {
    fakePayments.findMenusForPayment.mockResolvedValue([
      { id: 301, boothId: 23, name: '타코야끼 8알', price: 3000, onSale: true, deleted: true },
    ]);

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody({ items: [{ menuId: 301, quantity: 1 }], clientTotal: 3000 }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'MENU_CHANGED',
      serverTotal: null,
      changedMenuIds: [301],
    });
    expect(fakePayments.insertPayment).not.toHaveBeenCalled();
  });

  it('커밋 뒤 스트림 발행이 실패해도 200 으로 영수증을 주고, 차감은 한 번만 된다', async () => {
    const errorLog = vi.spyOn(logger, 'error');
    fakeSse.sseHub.publish.mockImplementation(() => {
      throw new Error('결제 스트림 장애');
    });

    const body = payBody();
    const first = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(body);

    expect(first.status).toBe(200);
    expect(bodyOf<PaymentDetail>(first)).toMatchObject({ id: 5821, total: 4800 });
    expect(fakePayments.insertPayment).toHaveBeenCalledTimes(1);
    expect(fakeCreditService.recordPaymentInTransaction).toHaveBeenCalledTimes(1);
    // 발행 실패는 로그에 남겨요. (응답은 200 그대로)
    expect(errorLog).toHaveBeenCalled();

    // 같은 키로 다시 와도 같은 결제를 돌려주고, 차감도 늘지 않아요.
    fakePayments.findPaymentByKey.mockResolvedValue({
      id: 5821,
      requestHash: requestHashOf('POST', '/payments', body),
    });

    const again = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(body);

    expect(again.status).toBe(200);
    expect(bodyOf<PaymentDetail>(again)).toMatchObject({ id: 5821 });
    expect(fakePayments.insertPayment).toHaveBeenCalledTimes(1);
    expect(fakeCreditService.recordPaymentInTransaction).toHaveBeenCalledTimes(1);

    errorLog.mockRestore();
  });

  it('결제 시각과 결제일을 트랜잭션에서 읽은 DB 시각 T 하나로 정한다', async () => {
    // 한국 시간 2026-10-24 00:30 (자정을 넘긴 시각)
    const afterMidnight = new Date('2026-10-23T15:30:00.000Z');
    fakePayments.readTransactionTime.mockResolvedValue(afterMidnight);

    await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody())
      .expect(200);

    // 앱이 보낸 시각이 아니라 T 의 한국 날짜(10-24)로 결제일 · 결제 번호 날짜를 정해요.
    expect(fakePayments.reservePaymentNo).toHaveBeenCalledWith(
      expect.anything(),
      23,
      '2026-10-24',
      true,
    );
    expect(fakePayments.insertPayment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        businessDate: '2026-10-24',
        paidAt: afterMidnight,
      }),
    );
  });

  it('설정 daily_payment_no_reset 이 꺼져 있으면 번호를 이어 세도록 넘긴다', async () => {
    fakePayments.isDailyPaymentNoReset.mockResolvedValue(false);

    await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody())
      .expect(200);

    expect(fakePayments.reservePaymentNo).toHaveBeenCalledWith(
      expect.anything(),
      23,
      '2026-10-23',
      false,
    );
  });

  it('없는 QR 이면 404 NOT_FOUND', async () => {
    fakePayments.findQrCode.mockResolvedValue(null);

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('재발급 전 QR 이면 409 QR_INVALID', async () => {
    fakePayments.findQrCode.mockResolvedValue({
      boothId: 23,
      deactivatedAt: new Date('2026-10-23T04:00:00Z'),
    });

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'QR_INVALID' });
  });

  it('주문 정지 · 마감 부스면 409 로 막는다', async () => {
    fakeBoothOperation.findBoothOperation.mockResolvedValue(
      operation({ orderingPaused: true, pausedAt: '2026-10-23T03:05:00.000Z' }),
    );

    const paused = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(paused.status).toBe(409);
    expect(paused.body).toMatchObject({
      code: 'ORDERING_PAUSED',
      booth: { id: 23, name: '2-3 타코야끼' },
    });

    fakeBoothOperation.findBoothOperation.mockResolvedValue(operation({ manualStatus: 'closed' }));

    const closed = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(closed.status).toBe(409);
    expect(closed.body).toMatchObject({ code: 'BOOTH_CLOSED' });
  });

  it('같은 키로 다시 오면(같은 본문) 새 결제 없이 그 결제를 200 으로 돌려준다', async () => {
    const body = payBody();

    fakePayments.findPaymentByKey.mockResolvedValue({
      id: 5821,
      requestHash: requestHashOf('POST', '/payments', body),
    });

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(body);

    expect(res.status).toBe(200);
    expect(bodyOf<PaymentDetail>(res)).toMatchObject({ id: 5821, total: 4800 });
    expect(fakePayments.insertPayment).not.toHaveBeenCalled();
    expect(fakePayments.reservePaymentNo).not.toHaveBeenCalled();
    // 응답을 다시 보낸 것뿐이라 결제 스트림에도 다시 보내지 않아요.
    expect(fakeSse.sseHub.publish).not.toHaveBeenCalled();
  });

  it('같은 키로 다른 본문을 보내면 422 VALIDATION_FAILED (DB 2차 방어)', async () => {
    fakePayments.findPaymentByKey.mockResolvedValue({
      id: 5821,
      requestHash: 'a'.repeat(64),
    });

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { 'Idempotency-Key': ANY_STRING },
    });
    expect(fakePayments.insertPayment).not.toHaveBeenCalled();
  });

  it.each([
    ['Idempotency-Key 가 없으면', undefined],
    ['Idempotency-Key 가 UUID v4 가 아니면', 'not-a-uuid'],
  ])('%s 400 VALIDATION_FAILED', async (_name, key) => {
    const req = request(app)
      .post('/payments')
      .set(...(await authHeader()));
    if (key !== undefined) {
      req.set('Idempotency-Key', key);
    }

    const res = await req.send(payBody());

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fakePayments.insertPayment).not.toHaveBeenCalled();
  });

  it.each([
    ['메뉴가 비어 있으면', { items: [] }],
    [
      '같은 메뉴를 두 번 담으면',
      {
        items: [
          { menuId: 301, quantity: 1 },
          { menuId: 301, quantity: 2 },
        ],
      },
    ],
    ['수량이 0이면', { items: [{ menuId: 301, quantity: 0 }] }],
    ['수량이 20을 넘으면', { items: [{ menuId: 301, quantity: 21 }] }],
    ['QR 코드가 10자리가 아니면', { qrCode: 'K7Q2' }],
    ['출처가 print · board 가 아니면', { source: 'kiosk' }],
    ['합계가 음수면', { clientTotal: -1 }],
  ])('%s 400 VALIDATION_FAILED', async (_name, overrides) => {
    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody(overrides));

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: expect.any(Object) as object,
    });
  });

  it('이미 처리 중인 키면 409 IDEMPOTENCY_IN_PROGRESS', async () => {
    fakeIdempotency.beginIdempotentRequest.mockResolvedValue({ state: 'processing' });

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
  });

  it('처음 응답을 저장해 둔 키면 저장한 응답을 그대로 돌려준다 (Idempotent-Replayed)', async () => {
    fakeIdempotency.beginIdempotentRequest.mockResolvedValue({
      state: 'replay',
      response: { statusCode: 200, body: { id: 5821, no: 31 } },
    });

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(200);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(fakeTransaction.withTransaction).not.toHaveBeenCalled();
  });

  it('결제 횟수를 넘기면 429 RATE_LIMITED', async () => {
    fakeRateLimit.checkRateLimit.mockResolvedValue({
      allowed: false,
      count: 11,
      remaining: 0,
      retryAfterSeconds: 30,
    });

    const res = await request(app)
      .post('/payments')
      .set(...(await authHeader()))
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payBody());

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED' });
    expect(fakeTransaction.withTransaction).not.toHaveBeenCalled();
  });
});

describe('GET /payments/{id}', () => {
  it('내 결제 상세를 돌려준다 (상태 · 출처 · 환불 시각 포함)', async () => {
    const res = await request(app)
      .get('/payments/5821')
      .set(...(await authHeader()));

    expect(res.status).toBe(200);

    const body = bodyOf<PaymentDetail>(res);
    expect(Object.keys(body)).toEqual([
      'id',
      'no',
      'booth',
      'total',
      'balanceBefore',
      'balanceAfter',
      'items',
      'paidAt',
      'status',
      'source',
      'refundedAt',
    ]);
    expect(body).toMatchObject({
      id: 5821,
      status: 'completed',
      source: 'print',
      refundedAt: null,
    });
    expect(fakePayments.findPaymentDetail).toHaveBeenCalledWith(1042, 5821);
  });

  it('다른 사람 결제 · 없는 결제면 404 NOT_FOUND', async () => {
    fakePayments.findPaymentDetail.mockResolvedValue(null);

    const res = await request(app)
      .get('/payments/9999')
      .set(...(await authHeader()));

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each(['abc', '0', '-1', '1.5'])('결제 id 가 양의 정수가 아니면(%s) 400', async (id) => {
    const res = await request(app)
      .get(`/payments/${id}`)
      .set(...(await authHeader()));

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: { id: ANY_STRING } });
    expect(fakePayments.findPaymentDetail).not.toHaveBeenCalled();
  });

  it('토큰이 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/payments/5821');

    expect(res.status).toBe(401);
  });
});
