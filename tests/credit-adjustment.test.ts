import request, { type Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { ADMIN_SESSION_COOKIE } from '../src/middlewares/admin-auth.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type { AdminScope } from '../src/models/admin-scope.model.js';
import type { CreditAdjustment } from '../src/models/credit-adjustment.model.js';

// CI 에는 MySQL · Redis 가 없어서 세션 · 저장소 · 트랜잭션을 가짜로 바꿔요.
const sessions = vi.hoisted(() => ({
  ADMIN_SESSION_TTL_SECONDS: 12 * 60 * 60,
  getAdminSession: vi.fn(),
  deleteAdminSession: vi.fn(),
}));
vi.mock('../src/db/admin-session.js', () => sessions);

const accounts = vi.hoisted(() => ({ findById: vi.fn() }));
vi.mock('../src/repositories/admin-account.repository.js', () => accounts);

const scope = vi.hoisted(() => ({
  computeAdminScope: vi.fn(),
  canAccessAdminBooth: vi.fn(() => true),
  canAccessAdminClass: vi.fn(() => true),
  hasAdminCapability: vi.fn(() => true),
}));
vi.mock('../src/services/admin-scope.service.js', () => scope);

const credit = vi.hoisted(() => ({
  lockUserCredit: vi.fn(),
  findAdminAccountId: vi.fn(),
  insertCreditLedgerEntry: vi.fn(),
  updateUserCreditBalance: vi.fn(),
  findLedgerEntryIdBySource: vi.fn(),
  lockChargeRequest: vi.fn(),
  lockPayment: vi.fn(),
  lockPaymentRefund: vi.fn(),
  countPaymentRefunds: vi.fn(),
}));
vi.mock('../src/repositories/credit.repository.js', () => credit);

const adjustments = vi.hoisted(() => ({ findLedgerEntryCreatedAt: vi.fn() }));
vi.mock('../src/repositories/credit-adjustment.repository.js', () => adjustments);

const audit = vi.hoisted(() => ({ insertAuditLog: vi.fn() }));
vi.mock('../src/repositories/audit-log.repository.js', () => audit);

// 트랜잭션은 진짜 DB 없이 작업만 실행해요. (COMMIT · ROLLBACK 은 DB 테스트에서 확인)
const transaction = vi.hoisted(() => ({
  withTransaction: vi.fn((work: (connection: unknown) => unknown) => work({})),
}));
vi.mock('../src/db/transaction.js', () => transaction);

const app = createApp();

const ADMIN_WEB = 'http://localhost:5173';
const SESSION_ID = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f'; // 43자
const CSRF_TOKEN = 'cSrF0123456789abcdefghijklmnopqrstuvwxyzABC';
const SESSION_COOKIE = `${ADMIN_SESSION_COOKIE}=${SESSION_ID}`;
const PATH = '/admin/users/1042/credit-adjustments';

const session = { adminAccountId: 1, csrfToken: CSRF_TOKEN, createdAt: '2026-12-14T00:00:00.000Z' };

const admin: AdminAccount = {
  id: 1,
  email: 'haneul@example.com',
  name: '정하늘',
  role: 'admin',
  scopeAll: true,
  canReviewPayments: true,
  canReviewCharges: true,
  userId: null,
  disabledAt: null,
  lastLoginAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  deletedAt: null,
};

function adminScope(overrides: Partial<AdminScope> = {}): AdminScope {
  return {
    role: 'admin',
    all: true,
    boothIds: [],
    classIds: [],
    canReviewPayments: true,
    canReviewCharges: true,
    ...overrides,
  };
}

/** 성공 케이스의 기본 응답 값 (원장 · 잔액 저장소가 돌려주는 값) */
function mockSuccessfulAdjustment(balanceBefore = 17400): void {
  credit.findAdminAccountId.mockResolvedValue(admin.id);
  credit.lockUserCredit.mockResolvedValue({ id: 1042, creditBalance: balanceBefore });
  credit.insertCreditLedgerEntry.mockResolvedValue(12);
  credit.updateUserCreditBalance.mockResolvedValue(true);
  adjustments.findLedgerEntryCreatedAt.mockResolvedValue(new Date('2026-10-23T02:20:00.000Z'));
  audit.insertAuditLog.mockResolvedValue(5);
}

/** 관리자 세션이 붙은 요청 (POST 라 Origin · CSRF 토큰도 함께 보내요) */
function post(body: unknown) {
  return request(app)
    .post(PATH)
    .set('Cookie', SESSION_COOKIE)
    .set('Origin', ADMIN_WEB)
    .set('X-CSRF-Token', CSRF_TOKEN)
    .send(body as object);
}

function fieldsOf(body: unknown): Record<string, string> {
  return (body as { fields?: Record<string, string> }).fields ?? {};
}

/** 에러 응답 본문 (supertest body 는 any 라서 좁혀서 읽어요) */
function bodyOf<T>(res: Response): T {
  return res.body as T;
}

describe('POST /admin/users/{userId}/credit-adjustments (SRV-39 크레딧 조정)', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_WEB_ORIGINS', ADMIN_WEB);
    sessions.getAdminSession.mockImplementation((id: string) =>
      Promise.resolve(id === SESSION_ID ? session : null),
    );
    sessions.deleteAdminSession.mockResolvedValue(true);
    accounts.findById.mockResolvedValue(admin);
    scope.computeAdminScope.mockResolvedValue(adminScope());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    transaction.withTransaction.mockImplementation((work: (connection: unknown) => unknown) =>
      work({}),
    );
  });

  it('관리자가 차감하면 201 과 원장 id · 앞뒤 잔액 · 관리자 정보를 돌려준다', async () => {
    mockSuccessfulAdjustment();

    const res = await post({ amount: -5000, reason: '같은 입금으로 두 번 승인된 충전 정정' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: 12,
      userId: 1042,
      amount: -5000,
      reason: '같은 입금으로 두 번 승인된 충전 정정',
      balanceBefore: 17400,
      balanceAfter: 12400,
      adjustedBy: { adminId: 1, name: '정하늘' },
      adjustedAt: '2026-10-23T02:20:00.000Z',
    } satisfies CreditAdjustment);

    // 같은 트랜잭션에서: 사용자 잠금 → 원장 한 줄 → 잔액 갱신
    expect(transaction.withTransaction).toHaveBeenCalledTimes(1);
    expect(credit.lockUserCredit).toHaveBeenCalledWith({}, 1042);
    expect(credit.insertCreditLedgerEntry).toHaveBeenCalledWith(
      {},
      {
        userId: 1042,
        entryType: 'adjustment',
        amount: -5000,
        balanceAfter: 12400,
        adjustedByAdminId: 1,
        reason: '같은 입금으로 두 번 승인된 충전 정정',
      },
    );
    expect(credit.updateUserCreditBalance).toHaveBeenCalledWith({}, 1042, 12400);
  });

  it('이름이 없는 관리자 계정이면 adjustedBy.name 에 세션으로 확인한 이메일이 들어간다', async () => {
    accounts.findById.mockResolvedValue({ ...admin, name: null });
    mockSuccessfulAdjustment();

    const res = await post({ amount: 1000, reason: '이름 없는 관리자 지급' });

    expect(res.status).toBe(201);
    const body = bodyOf<CreditAdjustment>(res);
    // 응답 타입은 string — DB 이름이 NULL 이면 세션으로 확인한 이메일로 채워요.
    expect(body.adjustedBy).toEqual({ adminId: admin.id, name: admin.email });
    expect(typeof body.adjustedBy.name).toBe('string');
  });

  it('지급(양수)이면 잔액이 늘고, 관리 기록에 앞뒤 잔액과 사유가 남는다', async () => {
    mockSuccessfulAdjustment(1000);

    const res = await post({ amount: 4000, reason: '  현장 환불 대신 지급  ' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ balanceBefore: 1000, balanceAfter: 5000, amount: 4000 });
    // 사유는 앞뒤 공백을 지워서 남겨요.
    expect(bodyOf<{ reason: string }>(res).reason).toBe('현장 환불 대신 지급');
    expect(audit.insertAuditLog).toHaveBeenCalledWith(
      {},
      {
        actor: { type: 'admin_account', adminId: 1, role: 'admin' },
        action: 'credit.adjust',
        target: { type: 'users', id: 1042 },
        before: { creditBalance: 1000 },
        after: { creditBalance: 5000, amount: 4000 },
        reason: '현장 환불 대신 지급',
        requestId: expect.any(String) as string,
      },
    );
  });

  it('선생님 · 반장은 403 NOT_ADMIN 이고 아무것도 바꾸지 않는다', async () => {
    scope.computeAdminScope.mockResolvedValue(adminScope({ role: 'teacher' }));

    const res = await post({ amount: 1000, reason: '지급' });

    expect(res.status).toBe(403);
    expect(bodyOf<{ code: string }>(res).code).toBe('NOT_ADMIN');
    expect(credit.lockUserCredit).not.toHaveBeenCalled();
    expect(credit.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('세션 쿠키가 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app)
      .post(PATH)
      .set('Origin', ADMIN_WEB)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ amount: 1000, reason: '지급' });

    expect(res.status).toBe(401);
    expect(bodyOf<{ code: string }>(res).code).toBe('UNAUTHORIZED');
  });

  it('CSRF 토큰이 다르면 403 FORBIDDEN (조정하지 않음)', async () => {
    const res = await request(app)
      .post(PATH)
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', ADMIN_WEB)
      .set('X-CSRF-Token', 'wrong-token')
      .send({ amount: 1000, reason: '지급' });

    expect(res.status).toBe(403);
    expect(bodyOf<{ code: string }>(res).code).toBe('FORBIDDEN');
    expect(credit.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('백오피스 주소가 아닌 곳에서 온 요청은 403 FORBIDDEN', async () => {
    const res = await request(app)
      .post(PATH)
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', 'https://evil.example.com')
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ amount: 1000, reason: '지급' });

    expect(res.status).toBe(403);
    expect(bodyOf<{ code: string }>(res).code).toBe('FORBIDDEN');
  });

  it('amount 가 0 이면 400 VALIDATION_FAILED (fields.amount)', async () => {
    const res = await post({ amount: 0, reason: '지급' });

    expect(res.status).toBe(400);
    expect(bodyOf<{ code: string }>(res).code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(res.body)).toHaveProperty('amount');
    expect(credit.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('amount 가 정수가 아니면 400 VALIDATION_FAILED (fields.amount)', async () => {
    const res = await post({ amount: 1.5, reason: '지급' });

    expect(res.status).toBe(400);
    expect(fieldsOf(res.body)).toHaveProperty('amount');
  });

  it('사유가 없거나 비어 있으면 400 VALIDATION_FAILED (fields.reason)', async () => {
    const missing = await post({ amount: 1000 });
    expect(missing.status).toBe(400);
    expect(fieldsOf(missing.body)).toHaveProperty('reason');

    const blank = await post({ amount: 1000, reason: '   ' });
    expect(blank.status).toBe(400);
    expect(fieldsOf(blank.body)).toHaveProperty('reason');
  });

  it('사유가 200자를 넘으면 400 VALIDATION_FAILED (fields.reason)', async () => {
    const res = await post({ amount: 1000, reason: '가'.repeat(201) });

    expect(res.status).toBe(400);
    expect(fieldsOf(res.body)).toHaveProperty('reason');
    expect(credit.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('경로의 userId 가 1 이상의 정수가 아니면 400 VALIDATION_FAILED (fields.userId)', async () => {
    const res = await request(app)
      .post('/admin/users/0/credit-adjustments')
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', ADMIN_WEB)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ amount: 1000, reason: '지급' });

    expect(res.status).toBe(400);
    expect(fieldsOf(res.body)).toHaveProperty('userId');
    expect(credit.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('없거나 탈퇴한 회원이면 404 NOT_FOUND', async () => {
    credit.findAdminAccountId.mockResolvedValue(admin.id);
    credit.lockUserCredit.mockResolvedValue(null);

    const res = await post({ amount: 1000, reason: '지급' });

    expect(res.status).toBe(404);
    expect(bodyOf<{ code: string }>(res).code).toBe('NOT_FOUND');
    expect(credit.insertCreditLedgerEntry).not.toHaveBeenCalled();
  });

  it('차감액이 잔액보다 크면 409 INSUFFICIENT_CREDIT (balance · total · shortfall)', async () => {
    credit.findAdminAccountId.mockResolvedValue(admin.id);
    credit.lockUserCredit.mockResolvedValue({ id: 1042, creditBalance: 3000 });
    credit.insertCreditLedgerEntry.mockResolvedValue(12);
    credit.updateUserCreditBalance.mockResolvedValue(true);

    const res = await post({ amount: -5000, reason: '정정' });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'INSUFFICIENT_CREDIT',
      balance: 3000,
      total: 5000,
      shortfall: 2000,
    });
    expect(credit.insertCreditLedgerEntry).not.toHaveBeenCalled();
    expect(credit.updateUserCreditBalance).not.toHaveBeenCalled();
  });

  it('관리 기록을 남기지 못하면 500 INTERNAL 이고 조정도 커밋하지 않는다', async () => {
    mockSuccessfulAdjustment();
    audit.insertAuditLog.mockRejectedValue(new Error('INSERT 실패'));

    const res = await post({ amount: -5000, reason: '정정' });

    expect(res.status).toBe(500);
    expect(bodyOf<{ code: string }>(res).code).toBe('INTERNAL');
    // 트랜잭션이 롤백되므로 응답 본문에 조정 결과가 없어야 해요.
    expect(res.body).not.toHaveProperty('balanceAfter');
  });
});
