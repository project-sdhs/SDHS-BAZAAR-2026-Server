import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type { AdminAccountSummary } from '../src/models/admin-account-admin.model.js';
import * as adminAccountService from '../src/services/admin-account-admin.service.js';

/**
 * SRV-43: 관리자 계정 관리 (목록 · 추가 · 수정 · 삭제)
 *
 * CI 에는 MySQL · Redis 가 없어서 세션 · 저장소 · 트랜잭션을 가짜로 바꿔요.
 * 마지막 관리자 보호 · 자기 계정 삭제 금지 · 담당 범위 교체는 서비스가 하는 일이라
 * 가짜 저장소를 메모리에서 실제처럼 움직이게 해서 확인해요.
 */

const sessions = vi.hoisted(() => ({
  ADMIN_SESSION_TTL_SECONDS: 12 * 60 * 60,
  getAdminSession: vi.fn(),
  deleteAdminSession: vi.fn(),
  createAdminSession: vi.fn(),
  deleteAllAdminSessions: vi.fn(),
}));
vi.mock('../src/db/admin-session.js', () => sessions);

const accounts = vi.hoisted(() => ({ findById: vi.fn(), updateLastLogin: vi.fn() }));
vi.mock('../src/repositories/admin-account.repository.js', () => accounts);

const adminRepo = vi.hoisted(() => ({
  findAllAdmins: vi.fn(),
  findAdminById: vi.fn(),
  findAdminIdByEmail: vi.fn(),
  findAdminIdByUserId: vi.fn(),
  countAliveUsers: vi.fn(),
  countAliveBooths: vi.fn(),
  lockAdminRoleRows: vi.fn(),
  insertAdmin: vi.fn(),
  updateAdmin: vi.fn(),
  softDeleteAdmin: vi.fn(),
  findAliveBoothIds: vi.fn(),
  replaceAdminBooths: vi.fn(),
  clearAdminScopeMappings: vi.fn(),
}));
vi.mock('../src/repositories/admin-account-admin.repository.js', () => adminRepo);

const settingsRepo = vi.hoisted(() => ({ lockSingleton: vi.fn() }));
vi.mock('../src/repositories/bazaar-settings.repository.js', () => settingsRepo);

const audit = vi.hoisted(() => ({ insertAuditLog: vi.fn() }));
vi.mock('../src/repositories/audit-log.repository.js', () => audit);

const transaction = vi.hoisted(() => ({
  withTransaction: vi.fn((work: (connection: unknown) => unknown) => work({})),
}));
vi.mock('../src/db/transaction.js', () => transaction);

const app = createApp();

const ADMIN_WEB = 'http://localhost:5173';
const SESSION_ID = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f';
const CSRF_TOKEN = 'cSrF0123456789abcdefghijklmnopqrstuvwxyzABC';
const SESSION_COOKIE = `sid=${SESSION_ID}`;

const session = { adminAccountId: 1, csrfToken: CSRF_TOKEN, createdAt: '2026-12-14T00:00:00.000Z' };

function makeAccount(overrides: Partial<AdminAccount> = {}): AdminAccount {
  return {
    id: 1,
    email: 'admin@example.com',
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
    ...overrides,
  };
}

/** 가짜 저장소가 들고 있는 계정 (서비스가 쓰는 모양) */
interface StoredAdmin {
  id: number;
  email: string;
  name: string | null;
  role: 'admin' | 'teacher' | 'class_leader';
  scopeAll: boolean;
  canReviewPayments: boolean;
  canReviewCharges: boolean;
  userId: number | null;
  createdAt: string;
  lastLoginAt: string | null;
  deleted: boolean;
  boothIds: number[];
}

let store: Map<number, StoredAdmin>;
let sequence: number;

function storedAdmin(overrides: Partial<StoredAdmin> = {}): StoredAdmin {
  return {
    id: 1,
    email: 'admin@example.com',
    name: '정하늘',
    role: 'admin',
    scopeAll: true,
    canReviewPayments: true,
    canReviewCharges: true,
    userId: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastLoginAt: null,
    deleted: false,
    boothIds: [],
    ...overrides,
  };
}

function rowOf(admin: StoredAdmin) {
  return {
    id: admin.id,
    email: admin.email,
    name: admin.name,
    role: admin.role,
    scopeAll: admin.scopeAll,
    canReviewPayments: admin.canReviewPayments,
    canReviewCharges: admin.canReviewCharges,
    userId: admin.userId,
    disabledAt: null,
    createdAt: admin.createdAt,
    lastLoginAt: admin.lastLoginAt,
  };
}

/** 응답 본문 (supertest body 는 any 라서 타입을 붙여 읽어요) */
function body<T>(res: request.Response): T {
  return res.body as T;
}

interface ErrorBody {
  code: string;
  fields?: Record<string, string>;
}

describe('SRV-43 관리자 계정 관리', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_WEB_ORIGINS', ADMIN_WEB);

    sequence = 1;
    store = new Map([
      [1, storedAdmin()],
      [
        7,
        storedAdmin({
          id: 7,
          email: 'teacher@example.com',
          name: '김민정',
          role: 'teacher',
          scopeAll: false,
          canReviewPayments: true,
          canReviewCharges: false,
          boothIds: [23, 24],
        }),
      ],
    ]);

    sessions.getAdminSession.mockImplementation((id: string) =>
      Promise.resolve(id === SESSION_ID ? session : null),
    );
    sessions.deleteAdminSession.mockResolvedValue(true);
    sessions.deleteAllAdminSessions.mockResolvedValue(1);
    accounts.findById.mockImplementation((id: number) => {
      const found = store.get(id);
      return Promise.resolve(
        found && !found.deleted ? makeAccount({ ...found, createdAt: found.createdAt }) : null,
      );
    });

    settingsRepo.lockSingleton.mockResolvedValue(undefined);
    audit.insertAuditLog.mockResolvedValue(1);

    // 메모리 저장소 — 시그니처는 실제 저장소와 같게
    adminRepo.findAllAdmins.mockImplementation(() =>
      Promise.resolve(
        [...store.values()]
          .filter((admin) => !admin.deleted)
          .sort((a, b) => a.id - b.id)
          .map(rowOf),
      ),
    );
    adminRepo.findAdminById.mockImplementation((id: number) => {
      const found = store.get(id);
      return Promise.resolve(found && !found.deleted ? rowOf(found) : null);
    });
    adminRepo.findAdminIdByEmail.mockImplementation((email: string, excludeId: number | null) => {
      const found = [...store.values()].find(
        (admin) => !admin.deleted && admin.email === email && admin.id !== excludeId,
      );
      return Promise.resolve(found?.id ?? null);
    });
    adminRepo.findAdminIdByUserId.mockImplementation(
      (_connection: unknown, userId: number, excludeId: number | null) => {
        const found = [...store.values()].find(
          (admin) => !admin.deleted && admin.userId === userId && admin.id !== excludeId,
        );
        return Promise.resolve(found?.id ?? null);
      },
    );
    adminRepo.countAliveUsers.mockImplementation((_connection: unknown, ids: number[]) =>
      Promise.resolve(ids.filter((id) => id === 1042).length),
    );
    adminRepo.countAliveBooths.mockImplementation((ids: number[]) =>
      Promise.resolve(ids.filter((id) => id === 23 || id === 24).length),
    );
    adminRepo.lockAdminRoleRows.mockImplementation(() =>
      Promise.resolve(
        [...store.values()]
          .filter((admin) => !admin.deleted && admin.role === 'admin')
          .map((admin) => admin.id),
      ),
    );
    adminRepo.insertAdmin.mockImplementation(
      (
        _connection: unknown,
        admin: Omit<StoredAdmin, 'id' | 'createdAt' | 'lastLoginAt' | 'deleted' | 'boothIds'>,
      ) => {
        sequence += 1;
        const id = 10 + sequence;
        store.set(id, {
          ...admin,
          id,
          createdAt: '2026-12-17T00:00:00.000Z',
          lastLoginAt: null,
          deleted: false,
          boothIds: [],
        });
        return Promise.resolve(id);
      },
    );
    adminRepo.updateAdmin.mockImplementation(
      (_connection: unknown, id: number, changes: Record<string, unknown>) => {
        const found = store.get(id);
        if (found) {
          for (const [key, value] of Object.entries(changes)) {
            (found as unknown as Record<string, unknown>)[key] = value;
          }
        }
        return Promise.resolve();
      },
    );
    adminRepo.softDeleteAdmin.mockImplementation((_connection: unknown, id: number) => {
      const found = store.get(id);
      if (found) {
        found.deleted = true;
      }
      return Promise.resolve();
    });
    adminRepo.findAliveBoothIds.mockImplementation((_connection: unknown, adminId: number) =>
      Promise.resolve([...(store.get(adminId)?.boothIds ?? [])]),
    );
    adminRepo.replaceAdminBooths.mockImplementation(
      (_connection: unknown, adminId: number, boothIds: number[]) => {
        const found = store.get(adminId);
        if (found) {
          found.boothIds = [...boothIds];
        }
        return Promise.resolve();
      },
    );
    adminRepo.clearAdminScopeMappings.mockImplementation(
      (_connection: unknown, adminId: number) => {
        const found = store.get(adminId);
        if (found) {
          found.boothIds = [];
        }
        return Promise.resolve();
      },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  /** POST · PATCH · DELETE 는 Origin · CSRF 토큰까지 보내야 통과해요. */
  function write(
    method: 'post' | 'patch' | 'delete',
    path: string,
    payload?: unknown,
  ): request.Test {
    const test = request(app)
      [method](path)
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', ADMIN_WEB)
      .set('X-CSRF-Token', CSRF_TOKEN);

    return payload === undefined ? test : test.send(payload as object);
  }

  describe('GET /admin/admins', () => {
    it('살아 있는 계정을 API 문서 모양으로 돌려준다', async () => {
      const res = await request(app).get('/admin/admins').set('Cookie', SESSION_COOKIE);

      expect(res.status).toBe(200);
      const list = body<{ items: AdminAccountSummary[] }>(res);
      expect(list.items).toHaveLength(2);
      expect(list.items[0]).toMatchObject({
        id: 1,
        email: 'admin@example.com',
        role: 'admin',
        scope: { all: true, boothIds: [], canReviewPayments: true, canReviewCharges: true },
        createdAt: '2026-10-01T00:00:00.000Z',
        lastLoginAt: null,
      });
      expect(list.items[1]).toMatchObject({
        id: 7,
        role: 'teacher',
        // 응답의 scope 는 GET /admin/me 와 같은 실제 권한이에요. (선생님은 범위 · 검토 권한이 전체)
        scope: { all: true, boothIds: [], canReviewPayments: true, canReviewCharges: true },
      });
    });

    it('세션이 없으면 401 UNAUTHORIZED', async () => {
      const res = await request(app).get('/admin/admins');

      expect(res.status).toBe(401);
      expect(body<ErrorBody>(res).code).toBe('UNAUTHORIZED');
    });

    it('관리자가 아니면 403 NOT_ADMIN', async () => {
      store.set(1, storedAdmin({ role: 'teacher' }));

      const res = await request(app).get('/admin/admins').set('Cookie', SESSION_COOKIE);

      expect(res.status).toBe(403);
      expect(body<ErrorBody>(res).code).toBe('NOT_ADMIN');
    });
  });

  describe('POST /admin/admins', () => {
    it('관리자를 추가하면 범위 · 검토 권한이 항상 전체로 만들어진다', async () => {
      const res = await write('post', '/admin/admins', {
        email: 'New.Admin@Example.com',
        name: '박도현',
        role: 'admin',
      });

      expect(res.status).toBe(201);
      expect(body<AdminAccountSummary>(res)).toMatchObject({
        email: 'new.admin@example.com',
        name: '박도현',
        role: 'admin',
        scope: { all: true, boothIds: [], canReviewPayments: true, canReviewCharges: true },
      });
      expect(audit.insertAuditLog).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'admin_account.create' }),
      );
    });

    it('전체 범위 · 검토 권한을 끄는 false 를 보내도 역할에 맞게 true 로 정규화해 201', async () => {
      const res = await write('post', '/admin/admins', {
        email: 'off@example.com',
        role: 'admin',
        scope: { all: false, canReviewPayments: false, canReviewCharges: false },
      });

      // 입력을 거절하지 않고, 역할(admin)의 실제 권한인 전체 · 검토 권한으로 저장 · 응답해요.
      expect(res.status).toBe(201);
      expect(body<AdminAccountSummary>(res).scope).toEqual({
        all: true,
        boothIds: [],
        canReviewPayments: true,
        canReviewCharges: true,
      });
      expect(adminRepo.insertAdmin).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          scopeAll: true,
          canReviewPayments: true,
          canReviewCharges: true,
        }),
      );
    });

    it('선생님은 담당 부스를 저장하고, 응답 scope 는 실제 권한(전체)을 나타낸다', async () => {
      const res = await write('post', '/admin/admins', {
        email: 'teacher2@example.com',
        role: 'teacher',
        scope: { boothIds: [24, 23, 24], canReviewCharges: true },
      });

      expect(res.status).toBe(201);
      // 선생님은 모든 부스를 담당하므로 응답 scope 는 all: true · boothIds: [] 예요. (SRV-10)
      expect(body<AdminAccountSummary>(res).scope).toEqual({
        all: true,
        boothIds: [],
        canReviewPayments: true,
        canReviewCharges: true,
      });
      // 보낸 담당 부스는 중복을 빼고 정리해 저장해요. (관리 기록에 남아요)
      expect(adminRepo.replaceAdminBooths).toHaveBeenCalledWith({}, expect.any(Number), [23, 24]);
    });

    it('이미 쓰는 이메일이면 409 CONFLICT', async () => {
      const res = await write('post', '/admin/admins', {
        email: 'admin@example.com',
        role: 'teacher',
      });

      expect(res.status).toBe(409);
      expect(body<ErrorBody>(res).code).toBe('CONFLICT');
      expect(adminRepo.insertAdmin).not.toHaveBeenCalled();
    });

    it('반장 계정은 이 API 에서 만들 수 없다 (400 VALIDATION_FAILED, fields.role)', async () => {
      const res = await write('post', '/admin/admins', {
        email: 'leader@example.com',
        role: 'class_leader',
        userId: 1042,
      });

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).code).toBe('VALIDATION_FAILED');
      expect(body<ErrorBody>(res).fields).toHaveProperty('role');
      expect(adminRepo.insertAdmin).not.toHaveBeenCalled();
    });

    it('앱 회원 연결은 역할과 상관없이 살아 있는 회원 하나에만 붙는다', async () => {
      const first = await write('post', '/admin/admins', {
        email: 'teacher4@example.com',
        role: 'teacher',
        userId: 1042,
      });
      expect(first.status).toBe(201);

      // 같은 회원을 다른 계정에 또 연결할 수 없어요. (사용자당 살아 있는 계정 하나)
      const duplicate = await write('post', '/admin/admins', {
        email: 'teacher5@example.com',
        role: 'teacher',
        userId: 1042,
      });
      expect(duplicate.status).toBe(409);
      expect(body<ErrorBody>(duplicate).code).toBe('CONFLICT');

      // 없거나 탈퇴한 회원은 검증 오류예요. (외래 키 오류 500 이 아니라)
      const missing = await write('post', '/admin/admins', {
        email: 'teacher6@example.com',
        role: 'admin',
        userId: 9_999_999,
      });
      expect(missing.status).toBe(400);
      expect(body<ErrorBody>(missing).fields).toHaveProperty('userId');
    });

    it('없거나 지운 부스를 담당으로 넣으면 400 VALIDATION_FAILED (fields.scope.boothIds)', async () => {
      const res = await write('post', '/admin/admins', {
        email: 'teacher3@example.com',
        role: 'teacher',
        scope: { boothIds: [999] },
      });

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).code).toBe('VALIDATION_FAILED');
      expect(body<ErrorBody>(res).fields).toHaveProperty('scope.boothIds');
    });

    it('본문이 틀리면 400 VALIDATION_FAILED (fields)', async () => {
      const res = await write('post', '/admin/admins', { email: 'not-an-email', role: 'root' });

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).code).toBe('VALIDATION_FAILED');
      expect(body<ErrorBody>(res).fields).toHaveProperty('email');
      expect(body<ErrorBody>(res).fields).toHaveProperty('role');
    });
  });

  describe('PATCH /admin/admins/{id}', () => {
    it('보낸 값만 바꾸고 담당 부스는 집합을 통째로 교체한다', async () => {
      const res = await write('patch', '/admin/admins/7', {
        name: '김민정 선생님',
        scope: { boothIds: [24] },
      });

      expect(res.status).toBe(200);
      expect(body<AdminAccountSummary>(res)).toMatchObject({
        id: 7,
        name: '김민정 선생님',
        role: 'teacher',
        // 응답 scope 는 실제 권한(선생님 = 전체)이고, 저장 매핑은 [24] 로 교체했어요.
        scope: { all: true, boothIds: [] },
      });
      expect(adminRepo.replaceAdminBooths).toHaveBeenCalledWith({}, 7, [24]);

      // 관리 기록의 before · after 에는 바꾸기 전 · 후 담당 부스가 각각 남아요. (ERD 규칙 9)
      const [, entry] = audit.insertAuditLog.mock.calls.at(-1) as [
        unknown,
        {
          action: string;
          before: { scope: { boothIds: number[] } };
          after: { scope: { boothIds: number[] } };
        },
      ];
      expect(entry.action).toBe('admin_account.update');
      expect(entry.before.scope.boothIds).toEqual([23, 24]);
      expect(entry.after.scope.boothIds).toEqual([24]);
    });

    it('반장 역할로는 바꿀 수 없다 (400 VALIDATION_FAILED, fields.role)', async () => {
      const res = await write('patch', '/admin/admins/7', { role: 'class_leader' });

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).code).toBe('VALIDATION_FAILED');
      expect(body<ErrorBody>(res).fields).toHaveProperty('role');
      expect(adminRepo.updateAdmin).not.toHaveBeenCalled();
    });

    it('반장 계정의 역할은 이 API 에서 바꾸지 않는다 (400)', async () => {
      store.set(
        8,
        storedAdmin({
          id: 8,
          email: 'leader@example.com',
          name: '이재원',
          role: 'class_leader',
          scopeAll: false,
          canReviewPayments: false,
          canReviewCharges: false,
          userId: 1042,
        }),
      );

      const res = await write('patch', '/admin/admins/8', { role: 'teacher' });

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).fields).toHaveProperty('role');
      expect(adminRepo.updateAdmin).not.toHaveBeenCalled();
    });

    it('기존 반장 계정은 role 을 생략해도 회원 연결을 풀거나 바꿀 수 없다 (400, fields.userId)', async () => {
      store.set(
        8,
        storedAdmin({
          id: 8,
          email: 'leader@example.com',
          name: '이재원',
          role: 'class_leader',
          scopeAll: false,
          canReviewPayments: false,
          canReviewCharges: false,
          userId: 1042,
        }),
      );

      const unlinked = await write('patch', '/admin/admins/8', { userId: null });
      expect(unlinked.status).toBe(400);
      expect(body<ErrorBody>(unlinked).code).toBe('VALIDATION_FAILED');
      expect(body<ErrorBody>(unlinked).fields).toHaveProperty('userId');

      const relinked = await write('patch', '/admin/admins/8', { userId: 1051 });
      expect(relinked.status).toBe(400);
      expect(body<ErrorBody>(relinked).fields).toHaveProperty('userId');

      // 기존 연결(user_id)이 그대로 남아 있어요. (ERD 규칙 45 — 반장은 user_id 필수)
      expect(store.get(8)?.userId).toBe(1042);
      expect(adminRepo.updateAdmin).not.toHaveBeenCalled();
    });

    it('기존 반장 계정에 담당 부스를 저장할 수 없다 (400, fields.scope.boothIds)', async () => {
      store.set(
        8,
        storedAdmin({
          id: 8,
          email: 'leader@example.com',
          name: '이재원',
          role: 'class_leader',
          scopeAll: false,
          canReviewPayments: false,
          canReviewCharges: false,
          userId: 1042,
        }),
      );

      const res = await write('patch', '/admin/admins/8', { scope: { boothIds: [24] } });

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).code).toBe('VALIDATION_FAILED');
      expect(body<ErrorBody>(res).fields).toHaveProperty('scope.boothIds');
      expect(adminRepo.replaceAdminBooths).not.toHaveBeenCalled();
      expect(adminRepo.updateAdmin).not.toHaveBeenCalled();
    });

    it('PATCH 에 false 범위를 보내도 역할에 맞게 true 로 정규화한다', async () => {
      const res = await write('patch', '/admin/admins/7', {
        scope: { all: false, canReviewPayments: false, canReviewCharges: false },
      });

      expect(res.status).toBe(200);
      expect(body<AdminAccountSummary>(res).scope).toEqual({
        all: true,
        boothIds: [],
        canReviewPayments: true,
        canReviewCharges: true,
      });
      expect(adminRepo.updateAdmin).toHaveBeenCalledWith(
        {},
        7,
        expect.objectContaining({
          scopeAll: true,
          canReviewPayments: true,
          canReviewCharges: true,
        }),
      );
    });

    it('없는 계정이면 404 NOT_FOUND', async () => {
      const res = await write('patch', '/admin/admins/999', { name: '없는 사람' });

      expect(res.status).toBe(404);
      expect(body<ErrorBody>(res).code).toBe('NOT_FOUND');
    });

    it('마지막 관리자는 관리자 역할을 내릴 수 없다 (409)', async () => {
      const res = await write('patch', '/admin/admins/1', { role: 'teacher' });

      expect(res.status).toBe(409);
      expect(body<ErrorBody>(res).code).toBe('CONFLICT');
      expect(adminRepo.updateAdmin).not.toHaveBeenCalled();
    });

    it('이메일이 다른 계정과 겹치면 409 CONFLICT', async () => {
      const res = await write('patch', '/admin/admins/7', { email: 'admin@example.com' });

      expect(res.status).toBe(409);
      expect(body<ErrorBody>(res).code).toBe('CONFLICT');
    });
  });

  describe('DELETE /admin/admins/{id}', () => {
    it('계정을 지우면 204 이고 그 계정의 세션도 지운다', async () => {
      const res = await write('delete', '/admin/admins/7');

      expect(res.status).toBe(204);
      expect(adminRepo.softDeleteAdmin).toHaveBeenCalledWith({}, 7);
      expect(adminRepo.clearAdminScopeMappings).toHaveBeenCalledWith({}, 7);
      expect(sessions.deleteAllAdminSessions).toHaveBeenCalledWith(7);
      // 지우기 전에 읽은 담당 부스가 관리 기록 before 에 남아요. (ERD 규칙 9)
      const [, entry] = audit.insertAuditLog.mock.calls.at(-1) as [
        unknown,
        { action: string; before: { scope: { boothIds: number[] } } },
      ];
      expect(entry.action).toBe('admin_account.delete');
      expect(entry.before.scope.boothIds).toEqual([23, 24]);
    });

    it('커밋 뒤 세션 정리가 실패해도 삭제 응답은 204 고, 세션 정리를 다시 시도한다', async () => {
      sessions.deleteAllAdminSessions.mockRejectedValue(new Error('Redis 연결 실패'));

      const res = await write('delete', '/admin/admins/7');

      // 삭제는 이미 커밋됐으니 실패(500)로 바꾸지 않아요.
      expect(res.status).toBe(204);
      expect(adminRepo.softDeleteAdmin).toHaveBeenCalledWith({}, 7);
      expect(sessions.deleteAllAdminSessions).toHaveBeenCalledTimes(2);
    });

    it('자기 계정은 지울 수 없다 (409)', async () => {
      const res = await write('delete', '/admin/admins/1');

      expect(res.status).toBe(409);
      expect(body<ErrorBody>(res).code).toBe('CONFLICT');
      expect(adminRepo.softDeleteAdmin).not.toHaveBeenCalled();
    });

    it('마지막 관리자는 지울 수 없다 (409) — 서비스 확인', async () => {
      // 유일한 관리자(1번)를 다른 관리자가 지우는 상황은 세션으로는 만들 수 없어요.
      // (관리자만 지울 수 있고, 자기 계정은 따로 막아요) 그래서 서비스에 직접 넣어 확인해요.
      await expect(
        adminAccountService.deleteAdminAccount(1, {
          operator: { id: 99, email: 'other@example.com', name: '다른 관리자', role: 'admin' },
        }),
      ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

      expect(adminRepo.softDeleteAdmin).not.toHaveBeenCalled();
    });

    it('없는 계정이면 404 NOT_FOUND', async () => {
      const res = await write('delete', '/admin/admins/999');

      expect(res.status).toBe(404);
      expect(body<ErrorBody>(res).code).toBe('NOT_FOUND');
    });
  });
});
