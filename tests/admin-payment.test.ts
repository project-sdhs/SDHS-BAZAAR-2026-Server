import request, { type Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { ADMIN_SESSION_COOKIE } from '../src/middlewares/admin-auth.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type {
  AdminPaymentPage,
  AdminPaymentRanking,
  AdminPaymentRefundResult,
} from '../src/models/admin-payment.model.js';
import type { AdminScope } from '../src/models/admin-scope.model.js';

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

const payments = vi.hoisted(() => ({
  countPayments: vi.fn(),
  findPaymentStats: vi.fn(),
  findPaymentIds: vi.fn(),
  findPaymentsByIds: vi.fn(),
  findPaymentsForExport: vi.fn(),
  findRanking: vi.fn(),
  findBazaarEventPeriod: vi.fn(),
  findRefundTarget: vi.fn(),
  lockPaymentForRefund: vi.fn(),
  findRefundWindowHours: vi.fn(),
  markPaymentRefunded: vi.fn(),
  insertPaymentRefund: vi.fn(),
}));
vi.mock('../src/repositories/admin-payment.repository.js', () => payments);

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

/** 결제 저장소가 돌려주는 한 건 (서비스가 API 모양으로 바꿔요) */
function paymentRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 5821,
    no: 31,
    total: 4800,
    paidAt: '2026-10-23T03:12:45.000Z',
    status: 'completed',
    source: 'board',
    refundedAt: null,
    refundedBy: null,
    booth: { id: 23, name: '2-3 타코야끼' },
    userId: 1042,
    buyerName: '이재원',
    studentNo: '2205',
    grade: 2,
    classNo: 3,
    items: [
      { menuId: 301, name: '타코야끼 8알', unitPrice: 3000, quantity: 1, amount: 3000 },
      { menuId: 302, name: '타코야끼 4알', unitPrice: 1800, quantity: 1, amount: 1800 },
    ],
    ...overrides,
  };
}

/** 환불이 끝까지 가는 기본 값 (잠금 · 환불 이력 · 원장) */
function mockRefundable(): void {
  payments.findRefundTarget.mockResolvedValue({
    id: 5821,
    userId: 1042,
    boothId: 23,
    status: 'completed',
  });
  credit.lockUserCredit.mockResolvedValue({ id: 1042, creditBalance: 7600 });
  payments.lockPaymentForRefund.mockResolvedValue({
    id: 5821,
    userId: 1042,
    boothId: 23,
    status: 'completed',
    totalAmount: 4800,
    paidAt: new Date('2026-10-23T02:30:00.000Z'),
    dbNow: new Date('2026-10-23T03:00:00.000Z'),
  });
  payments.findRefundWindowHours.mockResolvedValue(24);
  payments.markPaymentRefunded.mockResolvedValue(undefined);
  payments.insertPaymentRefund.mockResolvedValue(7);
  credit.lockPaymentRefund.mockResolvedValue({
    id: 7,
    paymentId: 5821,
    userId: 1042,
    paymentStatus: 'refunded',
    paymentTotalAmount: 4800,
  });
  credit.countPaymentRefunds.mockResolvedValue(1);
  credit.findLedgerEntryIdBySource.mockResolvedValue(null);
  credit.insertCreditLedgerEntry.mockResolvedValue(900);
  credit.updateUserCreditBalance.mockResolvedValue(true);
  payments.findPaymentsByIds.mockResolvedValue([
    paymentRecord({
      status: 'refunded',
      refundedAt: '2026-10-23T03:00:00.000Z',
      refundedBy: { adminId: 1, name: '정하늘' },
    }),
  ]);
  audit.insertAuditLog.mockResolvedValue(31);
}

/** 관리자 세션이 붙은 요청 */
function get(path: string) {
  return request(app).get(path).set('Cookie', SESSION_COOKIE);
}

function refund(body: unknown = {}) {
  return request(app)
    .post('/admin/payments/5821/refund')
    .set('Cookie', SESSION_COOKIE)
    .set('Origin', ADMIN_WEB)
    .set('X-CSRF-Token', CSRF_TOKEN)
    .send(body as object);
}

function bodyOf<T>(res: Response): T {
  return res.body as T;
}

describe('SRV-41 결제 내역 · 집계', () => {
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

  describe('GET /admin/payments', () => {
    it('한 페이지와 통계 · 결제 줄을 돌려준다 (반 이름은 서버가 만든다)', async () => {
      payments.countPayments.mockResolvedValue(1);
      payments.findPaymentStats.mockResolvedValue({
        count: 97,
        amount: 312600,
        boardRatio: 0.64,
        refundCount: 2,
      });
      payments.findPaymentIds.mockResolvedValue([5821]);
      payments.findPaymentsByIds.mockResolvedValue([paymentRecord()]);

      const res = await get(
        '/admin/payments?date=2026-10-23&boothId=23&source=board&refunded=false&q=2205',
      );

      expect(res.status).toBe(200);
      const body = bodyOf<AdminPaymentPage>(res);
      expect(body.page).toBe(1);
      expect(body.size).toBe(20);
      expect(body.total).toBe(1);
      expect(body.stats).toEqual({ count: 97, amount: 312600, boardRatio: 0.64, refundCount: 2 });
      expect(body.items[0]).toMatchObject({
        id: 5821,
        no: 31,
        booth: { id: 23, name: '2-3 타코야끼' },
        buyer: { userId: 1042, name: '이재원', studentNo: '2205', className: '2학년 3반' },
        total: 4800,
        paidAt: '2026-10-23T03:12:45.000Z',
        status: 'completed',
        source: 'board',
        refundedAt: null,
        refundedBy: null,
      });
      expect(body.items[0].items).toHaveLength(2);

      // 범위는 요청마다 계산한 AdminScope 에서 와요. 관리자는 전체(null)예요.
      expect(payments.findPaymentIds).toHaveBeenCalledWith(
        {
          businessDate: '2026-10-23',
          boothId: 23,
          boothIds: null,
          source: 'board',
          refunded: false,
          q: '2205',
        },
        { limit: 20, offset: 0 },
      );
    });

    it('반장은 담당 부스로 범위가 좁혀진다', async () => {
      scope.computeAdminScope.mockResolvedValue(
        adminScope({ role: 'class_leader', all: false, boothIds: [23] }),
      );
      payments.countPayments.mockResolvedValue(0);
      payments.findPaymentStats.mockResolvedValue({
        count: 0,
        amount: 0,
        boardRatio: 0,
        refundCount: 0,
      });
      payments.findPaymentIds.mockResolvedValue([]);
      payments.findPaymentsByIds.mockResolvedValue([]);

      const res = await get('/admin/payments?date=2026-10-23');

      expect(res.status).toBe(200);
      expect(payments.countPayments).toHaveBeenCalledWith(
        expect.objectContaining({ boothIds: [23] }),
      );
      expect(bodyOf<AdminPaymentPage>(res).items).toEqual([]);
    });

    it('담당하지 않는 부스를 콕 집으면 403 FORBIDDEN', async () => {
      scope.computeAdminScope.mockResolvedValue(
        adminScope({ role: 'class_leader', all: false, boothIds: [23] }),
      );
      scope.canAccessAdminBooth.mockReturnValue(false);

      const res = await get('/admin/payments?boothId=7');

      expect(res.status).toBe(403);
      expect(bodyOf<{ code: string }>(res).code).toBe('FORBIDDEN');
      expect(payments.findPaymentIds).not.toHaveBeenCalled();
    });

    it('size 가 100 을 넘거나 날짜 형식이 틀리면 400 VALIDATION_FAILED', async () => {
      const tooBig = await get('/admin/payments?size=200');
      expect(tooBig.status).toBe(400);
      expect(bodyOf<{ code: string; fields: Record<string, string> }>(tooBig).code).toBe(
        'VALIDATION_FAILED',
      );

      const badDate = await get('/admin/payments?date=2026-02-30');
      expect(badDate.status).toBe(400);
      expect(bodyOf<{ fields: Record<string, string> }>(badDate).fields.date).toBeDefined();

      // q 는 학번 · 결제 번호 20자까지예요.
      const longQuery = await get(`/admin/payments?q=${'1'.repeat(21)}`);
      expect(longQuery.status).toBe(400);
      expect(bodyOf<{ fields: Record<string, string> }>(longQuery).fields.q).toBeDefined();

      const badSource = await get('/admin/payments?source=qr');
      expect(badSource.status).toBe(400);
      expect(bodyOf<{ fields: Record<string, string> }>(badSource).fields.source).toBeDefined();

      const badRefunded = await get('/admin/payments?refunded=yes');
      expect(badRefunded.status).toBe(400);
      expect(bodyOf<{ fields: Record<string, string> }>(badRefunded).fields.refunded).toBeDefined();
    });

    it('세션이 없으면 401 UNAUTHORIZED', async () => {
      const res = await request(app).get('/admin/payments');

      expect(res.status).toBe(401);
      expect(bodyOf<{ code: string }>(res).code).toBe('UNAUTHORIZED');
    });
  });

  describe('GET /admin/payments/ranking', () => {
    it('금액 순으로 rank 를 1부터 붙여 돌려준다', async () => {
      payments.findRanking.mockResolvedValue([
        { boothId: 7, boothName: '3-1 로제떡볶이', paymentCount: 128, amount: 401500 },
        { boothId: 23, boothName: '2-3 타코야끼', paymentCount: 97, amount: 312600 },
      ]);

      const res = await get('/admin/payments/ranking?date=2026-10-23');

      expect(res.status).toBe(200);
      const body = bodyOf<AdminPaymentRanking>(res);
      expect(body.date).toBe('2026-10-23');
      expect(payments.findRanking).toHaveBeenCalledWith(
        { from: '2026-10-23', to: '2026-10-23' },
        null,
      );
      expect(body.items).toEqual([
        { rank: 1, boothId: 7, boothName: '3-1 로제떡볶이', paymentCount: 128, amount: 401500 },
        { rank: 2, boothId: 23, boothName: '2-3 타코야끼', paymentCount: 97, amount: 312600 },
      ]);
    });

    it('date 를 보내지 않으면 바자회 전체 기간으로 집계하고 응답 date 는 null 이다', async () => {
      payments.findBazaarEventPeriod.mockResolvedValue({ from: '2026-10-23', to: '2026-10-24' });
      payments.findRanking.mockResolvedValue([
        { boothId: 23, boothName: '2-3 타코야끼', paymentCount: 97, amount: 312600 },
      ]);

      const res = await get('/admin/payments/ranking');

      expect(res.status).toBe(200);
      const body = bodyOf<AdminPaymentRanking>(res);
      expect(body.date).toBeNull();
      expect(payments.findRanking).toHaveBeenCalledWith(
        { from: '2026-10-23', to: '2026-10-24' },
        null,
      );
      expect(body.items[0]).toMatchObject({ rank: 1, boothId: 23 });
    });

    it('반장은 403 NOT_ADMIN (순위는 관리자 · 선생님만)', async () => {
      scope.computeAdminScope.mockResolvedValue(
        adminScope({ role: 'class_leader', all: false, boothIds: [23] }),
      );

      const res = await get('/admin/payments/ranking');

      expect(res.status).toBe(403);
      expect(bodyOf<{ code: string }>(res).code).toBe('NOT_ADMIN');
    });
  });

  describe('POST /admin/payments/{id}/refund', () => {
    it('상태 · 환불 이력 · 원장 · 관리 기록을 한 트랜잭션으로 남기고 200 을 돌려준다', async () => {
      mockRefundable();

      const res = await refund({ reason: '잘못 결제' });

      expect(res.status).toBe(200);
      const body = bodyOf<AdminPaymentRefundResult>(res);
      expect(body).toMatchObject({
        id: 5821,
        status: 'refunded',
        refundedAt: '2026-10-23T03:00:00.000Z',
        refundedBy: { adminId: 1, name: '정하늘' },
        refund: {
          id: 7,
          adminId: 1,
          name: '정하늘',
          reason: '잘못 결제',
          refundedAt: '2026-10-23T03:00:00.000Z',
          balanceAfter: 12400,
        },
      });

      // 트랜잭션 안의 조회도 같은 연결을 써요. (풀 고갈 방지)
      expect(payments.findRefundTarget).toHaveBeenCalledWith({}, 5821);
      expect(payments.findRefundWindowHours).toHaveBeenCalledWith({});
      // 잠금 순서: 사용자 → 결제 (서버 규칙 15)
      expect(credit.lockUserCredit).toHaveBeenCalledWith({}, 1042);
      expect(payments.lockPaymentForRefund).toHaveBeenCalledWith({}, 5821);
      // 상태 변경 → 환불 이력 → 원장 순서
      expect(payments.markPaymentRefunded).toHaveBeenCalledWith({}, 5821);
      expect(payments.insertPaymentRefund).toHaveBeenCalledWith(
        {},
        {
          paymentId: 5821,
          adminId: 1,
          reason: '잘못 결제',
        },
      );
      expect(credit.insertCreditLedgerEntry).toHaveBeenCalledWith(
        {},
        {
          userId: 1042,
          entryType: 'refund',
          amount: 4800,
          paymentRefundId: 7,
          balanceAfter: 12400,
        },
      );
      expect(audit.insertAuditLog).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          actor: { type: 'admin_account', adminId: 1, role: 'admin' },
          action: 'payment.refund',
          target: { type: 'payments', id: 5821 },
          boothId: 23,
          before: { status: 'completed', creditBalance: 7600 },
          after: { status: 'refunded', creditBalance: 12400, refundedAmount: 4800 },
          reason: '잘못 결제',
        }),
      );
    });

    it('사유를 보내지 않으면 환불 이력 · 관리 기록의 사유가 null 이다', async () => {
      mockRefundable();

      const res = await refund();

      expect(res.status).toBe(200);
      expect(payments.insertPaymentRefund).toHaveBeenCalledWith(
        {},
        {
          paymentId: 5821,
          adminId: 1,
          reason: null,
        },
      );
      expect(bodyOf<AdminPaymentRefundResult>(res).refund.reason).toBeNull();
    });

    it('이미 환불한 결제는 409 CONFLICT 이고 아무것도 바꾸지 않는다', async () => {
      mockRefundable();
      payments.lockPaymentForRefund.mockResolvedValue({
        id: 5821,
        userId: 1042,
        boothId: 23,
        status: 'refunded',
        totalAmount: 4800,
        paidAt: new Date('2026-10-23T02:30:00.000Z'),
        dbNow: new Date('2026-10-23T03:00:00.000Z'),
      });

      const res = await refund({ reason: '두 번 환불' });

      expect(res.status).toBe(409);
      expect(bodyOf<{ code: string }>(res).code).toBe('CONFLICT');
      expect(payments.markPaymentRefunded).not.toHaveBeenCalled();
      expect(payments.insertPaymentRefund).not.toHaveBeenCalled();
    });

    it('환불 가능 기간(설정 refundWindowHours)이 지나면 409 CONFLICT', async () => {
      mockRefundable();
      payments.lockPaymentForRefund.mockResolvedValue({
        id: 5821,
        userId: 1042,
        boothId: 23,
        status: 'completed',
        totalAmount: 4800,
        // 하루 전 결제 · 지금은 다음 날 04:00 → 24시간이 지났어요.
        paidAt: new Date('2026-10-22T03:00:00.000Z'),
        dbNow: new Date('2026-10-23T04:00:00.000Z'),
      });

      const res = await refund({ reason: '늦은 환불' });

      expect(res.status).toBe(409);
      expect(bodyOf<{ refundableUntil: string }>(res).refundableUntil).toBe(
        '2026-10-23T03:00:00.000Z',
      );
      expect(payments.markPaymentRefunded).not.toHaveBeenCalled();
    });

    it('환불 가능 기간이 0 이어도 무제한으로 보지 않는다 (결제 시각이 지났으면 409)', async () => {
      mockRefundable();
      payments.findRefundWindowHours.mockResolvedValue(0);
      payments.lockPaymentForRefund.mockResolvedValue({
        id: 5821,
        userId: 1042,
        boothId: 23,
        status: 'completed',
        totalAmount: 4800,
        paidAt: new Date('2026-10-01T03:00:00.000Z'),
        dbNow: new Date('2026-10-23T04:00:00.000Z'),
      });

      const res = await refund();

      expect(res.status).toBe(409);
      expect(bodyOf<{ refundableUntil: string }>(res).refundableUntil).toBe(
        '2026-10-01T03:00:00.000Z',
      );
      expect(payments.markPaymentRefunded).not.toHaveBeenCalled();
    });

    it('기한 경계 — 정확히 기한이면 환불하고 1ms 지나면 409', async () => {
      mockRefundable();
      const paidAt = new Date('2026-10-23T02:30:00.000Z');
      const deadline = new Date(paidAt.getTime() + 24 * 60 * 60 * 1000);

      payments.lockPaymentForRefund.mockResolvedValue({
        id: 5821,
        userId: 1042,
        boothId: 23,
        status: 'completed',
        totalAmount: 4800,
        paidAt,
        dbNow: deadline,
      });
      expect((await refund()).status).toBe(200);

      payments.lockPaymentForRefund.mockResolvedValue({
        id: 5821,
        userId: 1042,
        boothId: 23,
        status: 'completed',
        totalAmount: 4800,
        paidAt,
        dbNow: new Date(deadline.getTime() + 1),
      });
      expect((await refund()).status).toBe(409);
    });

    it('없는 결제는 404 NOT_FOUND', async () => {
      payments.findRefundTarget.mockResolvedValue(null);

      const res = await refund({ reason: '없는 결제' });

      expect(res.status).toBe(404);
      expect(bodyOf<{ code: string }>(res).code).toBe('NOT_FOUND');
      expect(credit.lockUserCredit).not.toHaveBeenCalled();
    });

    it('담당 부스가 없는 계정(반장 플래그 꺼짐)은 403 FORBIDDEN 이고 트랜잭션을 열지 않는다', async () => {
      scope.computeAdminScope.mockResolvedValue(
        adminScope({ role: 'class_leader', all: false, boothIds: [], canReviewPayments: false }),
      );
      scope.hasAdminCapability.mockReturnValue(false);

      const res = await refund({ reason: '반장 환불' });

      expect(res.status).toBe(403);
      expect(bodyOf<{ code: string }>(res).code).toBe('FORBIDDEN');
      expect(transaction.withTransaction).not.toHaveBeenCalled();
    });

    it('반장은 자기 부스 결제를 환불할 수 있다 (결제 검토 권한이 없어도)', async () => {
      mockRefundable();
      scope.computeAdminScope.mockResolvedValue(
        adminScope({ role: 'class_leader', all: false, boothIds: [23], canReviewPayments: false }),
      );
      scope.hasAdminCapability.mockReturnValue(false);

      const res = await refund({ reason: '반장 환불' });

      expect(res.status).toBe(200);
      expect(payments.insertPaymentRefund).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ paymentId: 5821, adminId: 1 }),
      );
    });

    it('반장은 다른 부스 결제를 환불할 수 없다 (403 FORBIDDEN)', async () => {
      mockRefundable();
      scope.computeAdminScope.mockResolvedValue(
        adminScope({ role: 'class_leader', all: false, boothIds: [7], canReviewPayments: false }),
      );
      scope.hasAdminCapability.mockReturnValue(false);
      scope.canAccessAdminBooth.mockReturnValue(false);

      const res = await refund({ reason: '남의 부스' });

      expect(res.status).toBe(403);
      expect(bodyOf<{ code: string }>(res).code).toBe('FORBIDDEN');
      expect(payments.markPaymentRefunded).not.toHaveBeenCalled();
    });

    it('본문 없이 POST 해도 기본값(사유 없음)으로 환불한다', async () => {
      mockRefundable();

      const res = await request(app)
        .post('/admin/payments/5821/refund')
        .set('Cookie', SESSION_COOKIE)
        .set('Origin', ADMIN_WEB)
        .set('X-CSRF-Token', CSRF_TOKEN);

      expect(res.status).toBe(200);
      expect(payments.insertPaymentRefund).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ reason: null }),
      );
    });

    it('사유가 200자를 넘으면 400 VALIDATION_FAILED', async () => {
      mockRefundable();

      const res = await refund({ reason: 'a'.repeat(201) });

      expect(res.status).toBe(400);
      expect(bodyOf<{ fields: Record<string, string> }>(res).fields.reason).toBeDefined();
    });

    it('경로 id 가 숫자가 아니면 400 VALIDATION_FAILED', async () => {
      const res = await request(app)
        .post('/admin/payments/abc/refund')
        .set('Cookie', SESSION_COOKIE)
        .set('Origin', ADMIN_WEB)
        .set('X-CSRF-Token', CSRF_TOKEN)
        .send({});

      expect(res.status).toBe(400);
      expect(bodyOf<{ fields: Record<string, string> }>(res).fields.id).toBeDefined();
    });

    it('CSRF 토큰이 없으면 403 FORBIDDEN', async () => {
      const res = await request(app)
        .post('/admin/payments/5821/refund')
        .set('Cookie', SESSION_COOKIE)
        .set('Origin', ADMIN_WEB)
        .send({ reason: '토큰 없음' });

      expect(res.status).toBe(403);
    });
  });

  describe('GET /admin/payments/export', () => {
    it('BOM · 한국어 헤더로 CSV 를 내려준다 (메뉴는 한 칸에 모아요)', async () => {
      payments.findPaymentsForExport.mockResolvedValue({
        records: [
          paymentRecord(),
          paymentRecord({
            id: 5817,
            no: 30,
            total: 2000,
            source: 'print',
            paidAt: '2026-10-23T02:00:00.000Z',
            items: [{ menuId: 304, name: '라무네', unitPrice: 2000, quantity: 1, amount: 2000 }],
          }),
        ],
        next: null,
      });

      const res = await get('/admin/payments/export?date=2026-10-23&source=board');

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toMatch(
        /^attachment; filename="payments-\d{4}-\d{2}-\d{2}\.csv"$/,
      );

      const csv = res.text;
      expect(csv.startsWith('\uFEFF')).toBe(true);
      const lines = csv
        .replace(/^\uFEFF/, '')
        .trimEnd()
        .split('\r\n');
      expect(lines[0]).toBe(
        '결제 ID,결제 번호,결제일,부스,구매자,학번,반,메뉴,합계,출처,상태,결제 시각,환불 시각',
      );
      expect(lines[1]).toBe(
        '5821,31,2026-10-23,2-3 타코야끼,이재원,2205,2학년 3반,타코야끼 8알 · 타코야끼 4알,4800,board,completed,2026-10-23T03:12:45.000Z,',
      );
      expect(lines[2]).toContain('라무네,2000,print,completed');

      // 같은 필터를 그대로 넘겨요. (목록 · CSV · total · stats 가 같은 조건)
      expect(payments.findPaymentsForExport).toHaveBeenCalledWith(
        {
          businessDate: '2026-10-23',
          boothId: undefined,
          boothIds: null,
          source: 'board',
          refunded: undefined,
          q: undefined,
        },
        { limit: 1000, after: undefined },
      );
    });

    it('행이 많으면 나눠 읽어 5,000건 뒤도 빠뜨리지 않는다', async () => {
      const cursor = { paidAt: new Date('2026-10-23T02:00:00.000Z'), id: 4000 };

      payments.findPaymentsForExport
        .mockResolvedValueOnce({ records: [paymentRecord()], next: cursor })
        .mockResolvedValueOnce({
          records: [paymentRecord({ id: 5817, no: 30 })],
          next: null,
        });

      const res = await get('/admin/payments/export?date=2026-10-23');

      expect(res.status).toBe(200);
      expect(payments.findPaymentsForExport).toHaveBeenCalledTimes(2);
      expect(payments.findPaymentsForExport).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ businessDate: '2026-10-23' }),
        { limit: 1000, after: cursor },
      );

      const lines = res.text
        .replace(/^\uFEFF/, '')
        .trimEnd()
        .split('\r\n');
      // 헤더 + 두 묶음
      expect(lines).toHaveLength(3);
      expect(lines[1]).toContain('5821');
      expect(lines[2]).toContain('5817');
    });
  });
});
