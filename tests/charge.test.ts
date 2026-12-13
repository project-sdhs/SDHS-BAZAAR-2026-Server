import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { ChargeRequest } from '../src/models/charge.model.js';
import type { SchoolMember } from '../src/models/school-member.model.js';
import type { User } from '../src/models/user.model.js';
import type { ChargeRules } from '../src/repositories/charge.repository.js';

// CI 에는 MySQL · Redis 가 없어서 저장소와 미들웨어 의존을 가짜로 바꿔요.
const fakeCharge = vi.hoisted(() => ({
  findChargeRules: vi.fn(),
  findChargeRequestForUser: vi.fn(),
  findChargeRequestByIdempotencyKeyForUpdate: vi.fn(),
  findPendingChargeForUpdate: vi.fn(),
  sumOpenChargeAmount: vi.fn(),
  insertChargeRequest: vi.fn(),
  allocateDepositCode: vi.fn(),
  setUserDepositCode: vi.fn(),
}));
const fakeUsers = vi.hoisted(() => ({
  findById: vi.fn(),
  findByIdIncludingDeletedForUpdate: vi.fn(),
}));
const fakeMembers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeTransaction = vi.hoisted(() => ({
  withTransaction: vi.fn((work: (connection: unknown) => unknown) => work({})),
}));
const fakePublicSettings = vi.hoisted(() => ({ getPublicSettings: vi.fn() }));
const fakeIdempotency = vi.hoisted(() => ({
  beginIdempotentRequest: vi.fn(),
  saveIdempotentResponse: vi.fn(),
  releaseIdempotentRequest: vi.fn(),
}));
const fakeRateLimit = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));

vi.mock('../src/repositories/charge.repository.js', () => fakeCharge);
vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/school-member.repository.js', () => fakeMembers);
vi.mock('../src/db/transaction.js', () => fakeTransaction);
vi.mock('../src/services/public-settings.service.js', () => fakePublicSettings);
vi.mock('../src/db/idempotency.js', () => fakeIdempotency);
vi.mock('../src/db/rate-limit.js', () => fakeRateLimit);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';
const OTHER_SECRET = 'other-secret-0123456789-abcdefghijklmno';
const KEY = '5f0c2a8e-7b1d-4c3e-9a6f-2d8b1e4c7a90';
const anyString = expect.any(String) as string;

/** 에러 응답의 fields (supertest body 는 any 라서 좁혀서 읽어요) */
function fieldsOf(body: unknown): Record<string, string> {
  return (body as { fields?: Record<string, string> }).fields ?? {};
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
    depositCode: null,
    creditBalance: 12400,
    lastLoginAt: null,
    createdAt: '2026-10-20T01:30:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function member(overrides: Partial<SchoolMember> = {}): SchoolMember {
  return {
    id: 7,
    email: 'jaewon@sdh.hs.kr',
    name: '이재원',
    memberType: 'student',
    classId: 8,
    studentNo: '2205',
    isClassLeader: true,
    source: 'google_sync',
    googleGroupId: null,
    lastSyncRunId: null,
    overriddenByAdminId: null,
    overriddenAt: null,
    createdAt: '2026-10-20T01:30:00.000Z',
    updatedAt: '2026-10-20T01:30:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function rules(overrides: Partial<ChargeRules> = {}): ChargeRules {
  return {
    limits: { chargeMin: 1000, chargeMax: 50000, balanceLimit: 60000 },
    depositorNameRule: '{studentNo} {name}',
    depositorNameRuleWithCode: '{depositCode} {name}',
    depositAccount: {
      id: 2,
      bank: '예시은행',
      accountNo: '000-1234-5678-90',
      holder: '디지텍 학생회',
    },
    ...overrides,
  };
}

/** API 문서 「충전 요청」의 응답 예시와 같은 모양 */
function chargeRequest(overrides: Partial<ChargeRequest> = {}): ChargeRequest {
  return {
    id: 512,
    amount: 10000,
    status: 'pending',
    depositorName: '2205 이재원',
    depositAccount: { bank: '예시은행', accountNo: '000-1234-5678-90', holder: '디지텍 학생회' },
    reason: null,
    requestedAt: '2026-10-23T03:20:00.000Z',
    approvedAt: null,
    rejectedAt: null,
    ...overrides,
  };
}

/** 테스트용 Access 토큰 (실제 발급은 /auth/social · /auth/refresh) */
function signToken({
  sub = '1042',
  secret = SECRET,
  expiresAt = '30m',
}: {
  sub?: string;
  secret?: string;
  expiresAt?: string | number;
} = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(secret));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);

  fakeTransaction.withTransaction.mockImplementation((work: (connection: unknown) => unknown) =>
    work({}),
  );
  fakeUsers.findById.mockResolvedValue(user());
  fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(user());
  fakeMembers.findById.mockResolvedValue(member());
  fakeCharge.findChargeRules.mockResolvedValue(rules());
  fakeCharge.findChargeRequestByIdempotencyKeyForUpdate.mockResolvedValue(null);
  fakeCharge.findPendingChargeForUpdate.mockResolvedValue(null);
  fakeCharge.sumOpenChargeAmount.mockResolvedValue(0);
  fakeCharge.insertChargeRequest.mockResolvedValue(512);
  fakeCharge.findChargeRequestForUser.mockResolvedValue(chargeRequest());
  fakePublicSettings.getPublicSettings.mockResolvedValue({
    appOpen: true,
    eventStartDate: '2026-12-01',
    eventEndDate: '2026-12-31',
  });
  fakeIdempotency.beginIdempotentRequest.mockResolvedValue({ state: 'started' });
  fakeIdempotency.saveIdempotentResponse.mockResolvedValue(undefined);
  fakeIdempotency.releaseIdempotentRequest.mockResolvedValue(undefined);
  fakeRateLimit.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('POST /credits/charge', () => {
  it('본문 amount 로 충전 요청을 만들고 API 문서 필드로 201 을 돌려준다', async () => {
    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(201);
    expect(res.headers['x-request-id']).toEqual(anyString);
    expect(res.body).toEqual(chargeRequest());
    expect(Object.keys(res.body as object)).toEqual(Object.keys(chargeRequest()));

    expect(fakeCharge.insertChargeRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 1042,
        depositAccountId: 2,
        idempotencyKey: KEY,
        amount: 10000,
        depositorName: '2205 이재원',
        // 은행 CSV 와 맞출 때 쓰는 정규화: 공백 제거
        depositorNameNormalized: '2205이재원',
      }),
    );
  });

  it('대기 중(pending)인 요청이 있으면 새로 만들지 않고 그 요청을 200 으로 돌려준다', async () => {
    fakeCharge.findPendingChargeForUpdate.mockResolvedValue(
      chargeRequest({ id: 509, amount: 5000, requestedAt: '2026-10-23T03:02:00.000Z' }),
    );

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 509, amount: 5000, status: 'pending' });
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
    // 같은 키로 보낸 요청이 없을 때만 pending 을 봐요.
    expect(fakeCharge.findChargeRequestByIdempotencyKeyForUpdate).toHaveBeenCalledWith(
      expect.anything(),
      1042,
      KEY,
    );
  });

  it('같은 키 · 같은 금액이면 상태와 상관없이 그 요청을 200 으로 돌려준다 (이미 승인된 요청)', async () => {
    fakeCharge.findChargeRequestByIdempotencyKeyForUpdate.mockResolvedValue(
      chargeRequest({
        id: 512,
        status: 'approved',
        approvedAt: '2026-10-23T03:24:10.000Z',
      }),
    );

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 512, amount: 10000, status: 'approved' });
    expect(fakeCharge.findPendingChargeForUpdate).not.toHaveBeenCalled();
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
  });

  it('같은 키 · 다른 금액이면 422 VALIDATION_FAILED (fields.Idempotency-Key)', async () => {
    fakeCharge.findChargeRequestByIdempotencyKeyForUpdate.mockResolvedValue(
      chargeRequest({ id: 512, amount: 5000 }),
    );

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      requestId: anyString,
    });
    expect(fieldsOf(res.body)['Idempotency-Key']).toEqual(expect.any(String));
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
  });

  it('확인 필요(needs_review) 요청은 재사용하지 않고 새 pending 을 만든다', async () => {
    // needs_review 는 sumOpenChargeAmount(보유 한도 합산)에만 들어오고, 재사용 대상이 아니에요.
    fakeCharge.sumOpenChargeAmount.mockResolvedValue(5000);

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(201);
    expect(fakeCharge.findPendingChargeForUpdate).toHaveBeenCalled();
    expect(fakeCharge.insertChargeRequest).toHaveBeenCalledTimes(1);
  });

  it('확인 중인 요청 금액도 보유 한도에 더해 한도를 넘으면 400 VALIDATION_FAILED · fields.amount', async () => {
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(user({ creditBalance: 52000 }));
    fakeCharge.sumOpenChargeAmount.mockResolvedValue(6000);

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 5000 });

    // 60,000 − 52,000 − 6,000 = 2,000원까지 가능
    expect(res.status).toBe(400);
    expect(fieldsOf(res.body).amount).toBe('보유 한도 때문에 2,000원까지 충전할 수 있어요.');
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
  });

  it('방문객이 처음 충전하면 V 코드를 발급해 회원에 남기고 그 코드로 입금자명을 만든다', async () => {
    fakeUsers.findById.mockResolvedValue(
      user({ schoolMemberId: null, name: '김하린', depositCode: null }),
    );
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(
      user({ schoolMemberId: null, name: '김하린', depositCode: null }),
    );
    fakeCharge.allocateDepositCode.mockResolvedValue('V3071');
    fakeCharge.findChargeRequestForUser.mockResolvedValue(
      chargeRequest({ depositorName: 'V3071 김하린' }),
    );

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(201);
    expect(fakeCharge.allocateDepositCode).toHaveBeenCalledTimes(1);
    expect(fakeCharge.setUserDepositCode).toHaveBeenCalledWith(expect.anything(), 1042, 'V3071');
    expect(fakeCharge.insertChargeRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ depositorName: 'V3071 김하린' }),
    );
    expect(fakeMembers.findById).not.toHaveBeenCalled();
  });

  it('입금자명 정규화는 공백 · 괄호를 지우고 영문을 대문자로 저장한다 (`V0001 (Test)` → `V0001TEST`)', async () => {
    fakeUsers.findById.mockResolvedValue(
      user({ schoolMemberId: null, name: 'Test', depositCode: null }),
    );
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(
      user({ schoolMemberId: null, name: 'Test', depositCode: null }),
    );
    fakeCharge.allocateDepositCode.mockResolvedValue('V0001');

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(201);
    expect(fakeCharge.insertChargeRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        depositorName: 'V0001 Test',
        depositorNameNormalized: 'V0001TEST',
      }),
    );
  });

  it('이미 V 코드가 있는 방문객은 새로 발급하지 않는다', async () => {
    fakeUsers.findById.mockResolvedValue(
      user({ schoolMemberId: null, name: '김하린', depositCode: 'V3071' }),
    );
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(
      user({ schoolMemberId: null, name: '김하린', depositCode: 'V3071' }),
    );

    await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(fakeCharge.allocateDepositCode).not.toHaveBeenCalled();
    expect(fakeCharge.setUserDepositCode).not.toHaveBeenCalled();
  });

  it('최소 금액보다 적으면 400 VALIDATION_FAILED · fields.amount', async () => {
    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 500 });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      requestId: anyString,
      fields: { amount: '1,000원부터 충전할 수 있어요.' },
    });
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
  });

  it('한 번에 넣을 수 있는 최대 금액보다 크면 400 VALIDATION_FAILED · fields.amount', async () => {
    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 50001 });

    expect(res.status).toBe(400);
    expect(fieldsOf(res.body).amount).toBe('한 번에 50,000원까지 충전할 수 있어요.');
  });

  it('보유 한도(잔액 + 확인 중인 충전)를 넘으면 400 VALIDATION_FAILED · fields.amount', async () => {
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(user({ creditBalance: 55000 }));
    fakeCharge.sumOpenChargeAmount.mockResolvedValue(3000);

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 5000 });

    // 60,000 − 55,000 − 3,000 = 2,000원까지 가능
    expect(res.status).toBe(400);
    expect(fieldsOf(res.body).amount).toBe('보유 한도 때문에 2,000원까지 충전할 수 있어요.');
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
  });

  it('보유 한도가 이미 다 찼으면 충전할 수 없다고 안내한다', async () => {
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(user({ creditBalance: 60000 }));

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 1000 });

    expect(res.status).toBe(400);
    expect(fieldsOf(res.body).amount).toBe('보유 한도가 다 차서 지금은 충전할 수 없어요.');
  });

  it.each([
    ['없음', {}, 400],
    ['문자열', { amount: '10000' }, 400],
    ['정수가 아님', { amount: 1000.5 }, 400],
    ['0', { amount: 0 }, 400],
    ['음수', { amount: -1000 }, 400],
  ])('amount 가 %s 이면 400 VALIDATION_FAILED (fields.amount)', async (_label, body, status) => {
    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send(body);

    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fieldsOf(res.body).amount).toEqual(expect.any(String));
    expect(fakeCharge.findChargeRules).not.toHaveBeenCalled();
  });

  it('토큰이 없거나 위조면 401 UNAUTHORIZED', async () => {
    const none = await request(app).post('/credits/charge').set('Idempotency-Key', KEY);
    expect(none.status).toBe(401);
    expect(none.body).toMatchObject({ code: 'UNAUTHORIZED' });

    const wrong = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken({ secret: OTHER_SECRET })}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });
    expect(wrong.status).toBe(401);

    expect(fakeCharge.findChargeRules).not.toHaveBeenCalled();
  });

  it('앱이 아직 공개되지 않았으면 503 APP_NOT_OPEN', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue({
      appOpen: false,
      eventEndDate: '2099-12-31',
    });

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'APP_NOT_OPEN' });
  });

  it('바자회가 끝났으면 409 EVENT_ENDED', async () => {
    fakePublicSettings.getPublicSettings.mockResolvedValue({
      appOpen: true,
      eventEndDate: '2020-01-01',
    });

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'EVENT_ENDED' });
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
  });

  it('입금 계좌가 설정되어 있지 않으면 500 INTERNAL (설정 문제)', async () => {
    fakeCharge.findChargeRules.mockResolvedValue(rules({ depositAccount: null }));

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL' });
    expect(fakeCharge.insertChargeRequest).not.toHaveBeenCalled();
  });

  it('Idempotency-Key 가 없거나 UUID v4 가 아니면 400 VALIDATION_FAILED', async () => {
    const token = await signToken();

    const missing = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 10000 });

    expect(missing.status).toBe(400);
    expect(fieldsOf(missing.body)['Idempotency-Key']).toEqual(expect.any(String));

    const wrong = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'not-a-uuid')
      .send({ amount: 10000 });

    expect(wrong.status).toBe(400);
    expect(fakeIdempotency.beginIdempotentRequest).not.toHaveBeenCalled();
  });

  it('같은 키로 이미 처리한 요청은 저장한 첫 응답을 그대로 돌려준다', async () => {
    fakeIdempotency.beginIdempotentRequest.mockResolvedValue({
      state: 'replay',
      response: { statusCode: 201, body: chargeRequest() },
    });

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(201);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(res.body).toEqual(chargeRequest());
    expect(fakeCharge.findChargeRules).not.toHaveBeenCalled();
  });

  it('같은 키의 요청을 아직 처리 중이면 409 IDEMPOTENCY_IN_PROGRESS', async () => {
    fakeIdempotency.beginIdempotentRequest.mockResolvedValue({ state: 'processing' });

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
  });

  it('충전 요청이 10분에 5번을 넘으면 429 RATE_LIMITED · Retry-After', async () => {
    fakeRateLimit.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });

    const res = await request(app)
      .post('/credits/charge')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Idempotency-Key', KEY)
      .send({ amount: 10000 });

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED' });
    expect(fakeRateLimit.checkRateLimit).toHaveBeenCalledWith('charge:user:1042', 5, 600);
  });
});

describe('GET /credits/charge/{id}', () => {
  it('내 충전 요청을 API 문서 필드로 돌려준다', async () => {
    const res = await request(app)
      .get('/credits/charge/512')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(chargeRequest());
    expect(fakeCharge.findChargeRequestForUser).toHaveBeenCalledWith(1042, 512);
  });

  it('없거나 다른 사람 요청이면 404 NOT_FOUND', async () => {
    fakeCharge.findChargeRequestForUser.mockResolvedValue(null);

    const res = await request(app)
      .get('/credits/charge/999')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND', requestId: anyString });
  });

  it.each(['abc', '0', '-1', '1.5', '12abc'])(
    'id 가 1 이상의 정수가 아니면(%s) DB 를 보지 않고 400 VALIDATION_FAILED',
    async (id) => {
      const res = await request(app)
        .get(`/credits/charge/${id}`)
        .set('Authorization', `Bearer ${await signToken()}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(fieldsOf(res.body).id).toEqual(expect.any(String));
      expect(fakeCharge.findChargeRequestForUser).not.toHaveBeenCalled();
    },
  );

  it('토큰이 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/credits/charge/512');

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
