import express, { type RequestHandler, type Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  loadAdminScope,
  requireAdminBooth,
  requireAdminCapability,
  requireAdminClass,
  requireAdminRole,
  type AdminScopeLocals,
} from '../src/middlewares/admin-scope.js';
import { errorHandler } from '../src/middlewares/error-handler.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type { AdminScope } from '../src/models/admin-scope.model.js';
import { toAdminScopePayload } from '../src/models/admin-scope.model.js';
import type { SchoolMember } from '../src/models/school-member.model.js';
import type { User } from '../src/models/user.model.js';
import {
  canAccessAdminBooth,
  canAccessAdminClass,
  computeAdminScope,
  hasAdminCapability,
} from '../src/services/admin-scope.service.js';

// CI에는 MySQL이 없어서 저장소들을 가짜로 바꿔서 테스트해요.
const scopes = vi.hoisted(() => ({
  findBoothIdsByAdminId: vi.fn(),
  findClassIdsByAdminId: vi.fn(),
}));
const users = vi.hoisted(() => ({ findById: vi.fn() }));
const members = vi.hoisted(() => ({ findById: vi.fn() }));
const classTeachers = vi.hoisted(() => ({ findBySchoolMemberId: vi.fn() }));
const appScopes = vi.hoisted(() => ({ findBoothsByClassIds: vi.fn() }));

vi.mock('../src/repositories/admin-scope.repository.js', () => scopes);
vi.mock('../src/repositories/user.repository.js', () => users);
vi.mock('../src/repositories/school-member.repository.js', () => members);
vi.mock('../src/repositories/class-teacher.repository.js', () => classTeachers);
vi.mock('../src/repositories/app-scope.repository.js', () => appScopes);

/** 반 → 부스 (8반: 23번 부스, 9반: 31 · 32번 부스) */
const CLASS_BOOTHS: Record<number, number[]> = { 8: [23], 9: [31, 32] };

function makeAccount(overrides: Partial<AdminAccount> = {}): AdminAccount {
  return {
    id: 7,
    email: 'leader@example.com',
    name: '이재원',
    role: 'class_leader',
    scopeAll: false,
    canReviewPayments: false,
    canReviewCharges: false,
    userId: 1042,
    disabledAt: null,
    lastLoginAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 1042,
    authProvider: 'google',
    authSubject: 'google-1042',
    email: 'student@example.com',
    googleHostedDomain: null,
    name: '이재원',
    schoolMemberId: 500,
    verifiedAt: null,
    verifiedByUserId: null,
    verifiedByAdminId: null,
    depositCode: '2205',
    creditBalance: 0,
    lastLoginAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function makeMember(overrides: Partial<SchoolMember> = {}): SchoolMember {
  return {
    id: 500,
    email: 'student@example.com',
    name: '이재원',
    memberType: 'student',
    classId: 8,
    studentNo: '2205',
    isClassLeader: true,
    source: 'manual',
    googleGroupId: null,
    lastSyncRunId: null,
    overriddenByAdminId: null,
    overriddenAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  scopes.findBoothIdsByAdminId.mockResolvedValue([]);
  scopes.findClassIdsByAdminId.mockResolvedValue([]);
  users.findById.mockResolvedValue(makeUser());
  members.findById.mockResolvedValue(makeMember());
  classTeachers.findBySchoolMemberId.mockResolvedValue([]);
  appScopes.findBoothsByClassIds.mockImplementation((classIds: number[]) =>
    Promise.resolve(
      classIds.flatMap((classId) =>
        (CLASS_BOOTHS[classId] ?? []).map((boothId) => ({ boothId, classId })),
      ),
    ),
  );
});

describe('computeAdminScope', () => {
  it('관리자 역할은 모든 부스 · 반을 담당하고 검토 권한도 갖는다', async () => {
    const scope = await computeAdminScope(makeAccount({ role: 'admin' }));

    expect(scope).toEqual<AdminScope>({
      role: 'admin',
      all: true,
      boothIds: [],
      classIds: [],
      canReviewPayments: true,
      canReviewCharges: true,
    });
    // all 이면 담당 부스 · 반을 조회하지 않아요.
    expect(scopes.findBoothIdsByAdminId).not.toHaveBeenCalled();
    expect(appScopes.findBoothsByClassIds).not.toHaveBeenCalled();
  });

  it('scope_all 이 켜진 계정도 모든 부스 · 반을 담당하되 검토 권한은 계정 값을 따른다', async () => {
    const scope = await computeAdminScope(
      makeAccount({ role: 'teacher', scopeAll: true, canReviewPayments: true }),
    );

    expect(scope).toMatchObject({
      role: 'teacher',
      all: true,
      canReviewPayments: true,
      canReviewCharges: false,
    });
  });

  it('반장은 반장 플래그가 켜진 반의 부스를 담당한다', async () => {
    const scope = await computeAdminScope(makeAccount());

    expect(scope.role).toBe('class_leader');
    expect(scope.all).toBe(false);
    expect(scope.boothIds).toEqual([23]);
    expect(scope.classIds).toEqual([8]);
    expect(appScopes.findBoothsByClassIds).toHaveBeenCalledWith([8]);
  });

  it('반장 플래그가 꺼지면 그 반 부스 · 반이 범위에서 빠진다', async () => {
    members.findById.mockResolvedValue(makeMember({ isClassLeader: false }));

    const scope = await computeAdminScope(makeAccount());

    expect(scope.boothIds).toEqual([]);
    expect(scope.classIds).toEqual([]);
    expect(appScopes.findBoothsByClassIds).not.toHaveBeenCalled();
  });

  it('직접 지정한 담당 부스 · 반은 역할과 상관없이 합쳐지고, 중복은 빼고 정렬한다', async () => {
    scopes.findBoothIdsByAdminId.mockResolvedValue([31, 23]);
    scopes.findClassIdsByAdminId.mockResolvedValue([9, 8]);

    const scope = await computeAdminScope(makeAccount());

    expect(scope.boothIds).toEqual([23, 31]);
    expect(scope.classIds).toEqual([8, 9]);
  });

  it('선생님은 담당 반과 백오피스 담당 반을 합치고, 부스는 직접 지정한 것만 담당한다', async () => {
    members.findById.mockResolvedValue(
      makeMember({ memberType: 'teacher', classId: null, isClassLeader: false }),
    );
    classTeachers.findBySchoolMemberId.mockResolvedValue([
      { classId: 9, isHomeroom: true },
      { classId: 8, isHomeroom: true },
    ]);
    scopes.findClassIdsByAdminId.mockResolvedValue([10]);
    scopes.findBoothIdsByAdminId.mockResolvedValue([41]);

    const scope = await computeAdminScope(makeAccount({ role: 'teacher' }));

    expect(scope.role).toBe('teacher');
    expect(scope.classIds).toEqual([8, 9, 10]);
    expect(scope.boothIds).toEqual([41]);
    expect(appScopes.findBoothsByClassIds).not.toHaveBeenCalled();
  });

  it('연결된 앱 회원이 없으면(반장 계정 연결 없음) 직접 지정한 범위만 쓴다', async () => {
    scopes.findBoothIdsByAdminId.mockResolvedValue([23]);

    const scope = await computeAdminScope(makeAccount({ userId: null }));

    expect(scope.boothIds).toEqual([23]);
    expect(scope.classIds).toEqual([]);
    expect(users.findById).not.toHaveBeenCalled();
  });

  it('탈퇴 · 명부 미연결 회원은 범위를 만들지 않는다', async () => {
    users.findById.mockResolvedValue(makeUser({ schoolMemberId: null }));

    const scope = await computeAdminScope(makeAccount());

    expect(scope.boothIds).toEqual([]);
    expect(scope.classIds).toEqual([]);
    expect(members.findById).not.toHaveBeenCalled();
  });

  it('검토 권한은 관리자가 아니면 계정에 지정된 값을 그대로 쓴다', async () => {
    const scope = await computeAdminScope(
      makeAccount({ canReviewPayments: true, canReviewCharges: false }),
    );

    expect(scope.canReviewPayments).toBe(true);
    expect(scope.canReviewCharges).toBe(false);
  });
});

describe('canAccessAdminBooth · canAccessAdminClass · hasAdminCapability', () => {
  const scope: AdminScope = {
    role: 'class_leader',
    all: false,
    boothIds: [23],
    classIds: [8],
    canReviewPayments: false,
    canReviewCharges: true,
  };

  it('담당 부스 · 반만 허용하고, all 이면 전부 허용한다', () => {
    expect(canAccessAdminBooth(scope, 23)).toBe(true);
    expect(canAccessAdminBooth(scope, 31)).toBe(false);
    expect(canAccessAdminClass(scope, 8)).toBe(true);
    expect(canAccessAdminClass(scope, 9)).toBe(false);

    const all: AdminScope = { ...scope, all: true, boothIds: [], classIds: [] };
    expect(canAccessAdminBooth(all, 31)).toBe(true);
    expect(canAccessAdminClass(all, 9)).toBe(true);
  });

  it('검토 권한을 payments · charges 로 나눠 확인한다', () => {
    expect(hasAdminCapability(scope, 'payments')).toBe(false);
    expect(hasAdminCapability(scope, 'charges')).toBe(true);
  });
});

describe('toAdminScopePayload', () => {
  it('API 응답의 scope 와 같은 키만 내보낸다 (classIds 제외)', () => {
    const payload = toAdminScopePayload({
      role: 'class_leader',
      all: false,
      boothIds: [23],
      classIds: [8],
      canReviewPayments: false,
      canReviewCharges: false,
    });

    expect(payload).toEqual({
      all: false,
      boothIds: [23],
      canReviewPayments: false,
      canReviewCharges: false,
    });
    expect(Object.keys(payload).sort()).toEqual([
      'all',
      'boothIds',
      'canReviewCharges',
      'canReviewPayments',
    ]);
  });
});

/** requireAdminSession 을 지난 것처럼 res.locals.admin 을 채우는 미들웨어 */
function injectAdmin(account: AdminAccount): ScopeHandler {
  return (_req, res, next) => {
    res.locals.admin = {
      account,
      session: { adminAccountId: account.id, csrfToken: 'csrf', createdAt: '2026-11-01T00:00:00Z' },
      sessionId: 'session',
    };
    next();
  };
}

interface TestAppOptions {
  account?: AdminAccount;
  path?: string;
  middlewares?: ScopeHandler[] | (() => ScopeHandler[]);
}

/** require* 미들웨어가 돌려주는 타입 (res.locals 에 adminScope 가 있다고 보는 핸들러) */
type ScopeHandler = RequestHandler<ParamsDictionary, unknown, unknown, ParsedQs, AdminScopeLocals>;

/** injectAdmin → loadAdminScope → 시험할 미들웨어 순서로 붙인 작은 앱 */
function appWithScope({
  account = makeAccount(),
  path = '/x/:id',
  middlewares = [],
}: TestAppOptions) {
  const app = express();
  const handler: ScopeHandler = (_req, res) => {
    res.json({ ok: true });
  };
  const chain = typeof middlewares === 'function' ? middlewares() : middlewares;
  app.get(path, injectAdmin(account), loadAdminScope, ...chain, handler);
  app.use(errorHandler);
  return app;
}

describe('loadAdminScope', () => {
  it('요청마다 계산한 범위를 res.locals.adminScope 에 담는다', async () => {
    const app = express();
    const handler = (_req: express.Request, res: Response<{ role: string }, AdminScopeLocals>) => {
      res.json({ role: res.locals.adminScope.role });
    };
    app.get('/me', injectAdmin(makeAccount()), loadAdminScope, handler);

    const res = await request(app).get('/me');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ role: 'class_leader' });
  });
});

describe('requireAdminRole', () => {
  it('관리자 역할이 아니면 403 NOT_ADMIN', async () => {
    const res = await request(appWithScope({ middlewares: [requireAdminRole(['admin'])] })).get(
      '/x/1',
    );

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'NOT_ADMIN', message: '관리자만 할 수 있어요.' });
  });

  it('허용한 역할이면 통과한다', async () => {
    const res = await request(
      appWithScope({ middlewares: [requireAdminRole(['teacher', 'class_leader'])] }),
    ).get('/x/1');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});

describe('requireAdminBooth', () => {
  it('담당 부스면 통과하고 다른 부스면 403 FORBIDDEN', async () => {
    const app = appWithScope({ middlewares: [requireAdminBooth()] });

    expect((await request(app).get('/x/23')).status).toBe(200);

    const other = await request(app).get('/x/31');
    expect(other.status).toBe(403);
    expect(other.body).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('관리자(all)는 모든 부스를 통과한다', async () => {
    const res = await request(
      appWithScope({
        account: makeAccount({ role: 'admin', scopeAll: true }),
        middlewares: [requireAdminBooth()],
      }),
    ).get('/x/999');

    expect(res.status).toBe(200);
  });

  it('id 가 1 이상의 정수가 아니면 400 VALIDATION_FAILED', async () => {
    const res = await request(appWithScope({ middlewares: [requireAdminBooth()] })).get('/x/abc');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { id: 'id 는 1 이상의 정수여야 해요.' },
    });
  });

  it('경로 변수 이름을 바꿀 수 있다 (:boothId)', async () => {
    const app = appWithScope({
      path: '/booths/:boothId',
      middlewares: [requireAdminBooth('boothId')],
    });

    expect((await request(app).get('/booths/23')).status).toBe(200);
    expect((await request(app).get('/booths/31')).status).toBe(403);
  });
});

describe('requireAdminClass', () => {
  it('담당 반이면 통과하고 다른 반이면 403 FORBIDDEN', async () => {
    const app = appWithScope({ middlewares: [requireAdminClass()] });

    expect((await request(app).get('/x/8')).status).toBe(200);
    expect((await request(app).get('/x/9')).status).toBe(403);
  });
});

describe('requireAdminCapability', () => {
  it('권한이 없으면 403 FORBIDDEN, 있으면 통과한다', async () => {
    const account = makeAccount({ canReviewPayments: false, canReviewCharges: true });

    const payments = await request(
      appWithScope({ account, middlewares: [requireAdminCapability('payments')] }),
    ).get('/x/1');
    expect(payments.status).toBe(403);
    expect(payments.body).toMatchObject({ code: 'FORBIDDEN' });

    const charges = await request(
      appWithScope({ account, middlewares: [requireAdminCapability('charges')] }),
    ).get('/x/1');
    expect(charges.status).toBe(200);
  });

  it('관리자 역할은 검토 권한을 모두 갖는다', async () => {
    const res = await request(
      appWithScope({
        account: makeAccount({ role: 'admin' }),
        middlewares: [requireAdminCapability('payments'), requireAdminCapability('charges')],
      }),
    ).get('/x/1');

    expect(res.status).toBe(200);
  });
});
