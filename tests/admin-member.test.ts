import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Response } from 'supertest';

import { createApp } from '../src/app.js';
import { membersCsvFileName } from '../src/controllers/admin-member.controller.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type { AdminClassItem, AdminMemberPage } from '../src/models/admin-member.model.js';
import type { AdminScope } from '../src/models/admin-scope.model.js';
import type {
  AdminClassRecord,
  AdminMemberRecord,
} from '../src/repositories/admin-member.repository.js';
import * as adminMemberService from '../src/services/admin-member.service.js';

/**
 * SRV-36 회원 · 학교 명부 — CI 에는 MySQL · Redis 가 없어서 세션 · 저장소를 가짜로 바꿔요.
 *
 * 여기서 확인하는 것
 * - 백오피스 세션 · 역할(관리자 · 선생님만) · CSRF
 * - 반 목록 · 회원 목록 · 통계 · CSV 의 응답 모양 (API 문서와 같은 필드)
 * - 학생 일괄 확인이 한 트랜잭션에서 확인 + 관리 기록을 남기는지
 * - 담당 범위(반장) 밖 반을 콕 집어 물으면 403
 */

const ADMIN_WEB = 'http://localhost:5173';
const SESSION_ID = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f';
const CSRF_TOKEN = 'cSrF0123456789abcdefghijklmnopqrstuvwxyzABC';

const sessions = vi.hoisted(() => ({
  ADMIN_SESSION_TTL_SECONDS: 12 * 60 * 60,
  getAdminSession: vi.fn(),
  deleteAdminSession: vi.fn(),
}));
vi.mock('../src/db/admin-session.js', () => sessions);

const accounts = vi.hoisted(() => ({ findById: vi.fn() }));
vi.mock('../src/repositories/admin-account.repository.js', () => accounts);

const members = vi.hoisted(() => ({
  findClasses: vi.fn(),
  findMembers: vi.fn(),
  findMembersForExport: vi.fn(),
  countMembers: vi.fn(),
  findMemberStats: vi.fn(),
  findCashierUserIds: vi.fn(),
  findTeacherClasses: vi.fn(),
  findVerifyCandidates: vi.fn(),
  markVerified: vi.fn(),
}));
vi.mock('../src/repositories/admin-member.repository.js', () => members);

const auditLogs = vi.hoisted(() => ({ insertAuditLog: vi.fn() }));
vi.mock('../src/repositories/audit-log.repository.js', () => auditLogs);

// 확인 처리 · 관리 기록은 한 트랜잭션이라서, 가짜 connection 으로 콜백만 실행해요.
const transaction = vi.hoisted(() => ({ withTransaction: vi.fn() }));
vi.mock('../src/db/transaction.js', () => transaction);

// 반장 범위(SRV-09)를 계산할 때 읽는 저장소들이에요.
const users = vi.hoisted(() => ({ findById: vi.fn() }));
const schoolMembers = vi.hoisted(() => ({ findById: vi.fn() }));
const appScopes = vi.hoisted(() => ({ findBoothsByClassIds: vi.fn() }));
vi.mock('../src/repositories/user.repository.js', () => users);
vi.mock('../src/repositories/school-member.repository.js', () => schoolMembers);
vi.mock('../src/repositories/app-scope.repository.js', () => appScopes);

const app = createApp();

const sync = vi.hoisted(() => ({ latestSync: vi.fn(), syncMembers: vi.fn() }));
vi.mock('../src/services/member-sync.service.js', () => sync);

function adminAccount(overrides: Partial<AdminAccount> = {}): AdminAccount {
  return {
    id: 7,
    email: 'admin@example.com',
    name: '정하늘',
    role: 'admin',
    scopeAll: true,
    canReviewPayments: true,
    canReviewCharges: true,
    userId: null,
    disabledAt: null,
    lastLoginAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function session() {
  return { adminAccountId: 7, csrfToken: CSRF_TOKEN, createdAt: '2026-12-14T00:00:00.000Z' };
}

function classRecord(overrides: Partial<AdminClassRecord> = {}): AdminClassRecord {
  return {
    id: 8,
    grade: 2,
    classNo: 3,
    assignedCount: 28,
    booth: { id: 23, name: '2-3 타코야끼' },
    leader: { userId: 1042, name: '이재원' },
    ...overrides,
  };
}

function memberRecord(overrides: Partial<AdminMemberRecord> = {}): AdminMemberRecord {
  return {
    userId: 1051,
    name: '최민준',
    email: 'minjun.choi@sdh.hs.kr',
    authProvider: 'google',
    googleHostedDomain: 'sdh.hs.kr',
    verifiedAt: null,
    creditBalance: 6400,
    joinedAt: '2026-10-20T00:15:00.000Z',
    memberId: 701,
    memberName: '최민준',
    memberType: 'student',
    classId: 8,
    studentNo: '2214',
    isClassLeader: false,
    source: 'google_sync',
    grade: 2,
    classNo: 3,
    ...overrides,
  };
}

function stats(overrides: Record<string, number> = {}) {
  return {
    students: 842,
    appJoined: 731,
    unlinked: 18,
    pendingVerification: 46,
    teachers: 6,
    schoolNoGroup: 3,
    ...overrides,
  };
}

/** 응답 본문을 타입으로 읽어요. (supertest 의 body 는 any) */
function bodyOf<T>(res: Response): T {
  return res.body as T;
}

/** 세션 쿠키를 붙인 요청 (POST 는 Origin · CSRF 헤더까지) */
function get(path: string) {
  return request(app).get(path).set('Cookie', `sid=${SESSION_ID}`);
}

function post(path: string, body: unknown) {
  return request(app)
    .post(path)
    .set('Cookie', `sid=${SESSION_ID}`)
    .set('Origin', ADMIN_WEB)
    .set('X-CSRF-Token', CSRF_TOKEN)
    .send(body as object);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ADMIN_WEB_ORIGINS', ADMIN_WEB);

  sessions.getAdminSession.mockResolvedValue(session());
  sessions.deleteAdminSession.mockResolvedValue(true);
  accounts.findById.mockResolvedValue(adminAccount());

  members.findClasses.mockResolvedValue([classRecord()]);
  members.findMembers.mockResolvedValue([memberRecord()]);
  members.findMembersForExport.mockResolvedValue([memberRecord()]);
  members.countMembers.mockResolvedValue(1);
  members.findMemberStats.mockResolvedValue(stats());
  members.findCashierUserIds.mockResolvedValue([]);
  members.findTeacherClasses.mockResolvedValue([]);
  members.findVerifyCandidates.mockResolvedValue([
    { userId: 1051, verifiedAt: null, memberId: 701, classId: 8 },
  ]);
  members.markVerified.mockResolvedValue(1);
  auditLogs.insertAuditLog.mockResolvedValue(1);

  transaction.withTransaction.mockImplementation((fn: (connection: unknown) => unknown) =>
    fn({ execute: vi.fn() }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('백오피스 세션 · 역할', () => {
  const paths = ['/admin/classes', '/admin/members', '/admin/members/export'] as const;

  it('세션 쿠키가 없으면 네 API 모두 401 UNAUTHORIZED', async () => {
    for (const path of paths) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(401);
      expect(res.body, path).toMatchObject({ code: 'UNAUTHORIZED' });
    }

    const res = await request(app)
      .post('/admin/members/verify')
      .send({ userIds: [1051] });
    expect(res.status).toBe(401);
  });

  it('반장 계정은 반 목록(GET /admin/classes)을 볼 수 없다', async () => {
    accounts.findById.mockResolvedValue(adminAccount({ role: 'class_leader', scopeAll: false }));

    const res = await get('/admin/classes');

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'NOT_ADMIN' });
    expect(members.findClasses).not.toHaveBeenCalled();
  });

  it('선생님 계정은 전체를 볼 수 있다', async () => {
    accounts.findById.mockResolvedValue(adminAccount({ role: 'teacher', scopeAll: false }));

    const res = await get('/admin/classes');

    expect(res.status).toBe(200);
    expect(members.findClasses).toHaveBeenCalledWith({ classIds: null, grade: undefined });
  });

  it('POST 는 CSRF 토큰이 없으면 403 FORBIDDEN', async () => {
    const res = await request(app)
      .post('/admin/members/verify')
      .set('Cookie', `sid=${SESSION_ID}`)
      .set('Origin', ADMIN_WEB)
      .send({ userIds: [1051] });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(members.findVerifyCandidates).not.toHaveBeenCalled();
  });
});

describe('SRV-37 /admin/members/sync', () => {
  const path = '/admin/members/sync';

  it('returns the latest run and executes as the signed-in admin', async () => {
    sync.latestSync.mockResolvedValue(null);
    expect((await get(path)).body).toEqual({ lastRun: null });
    sync.syncMembers.mockResolvedValue({ status: 'succeeded' });
    expect((await post(path, {})).body).toEqual({ status: 'succeeded' });
    expect(sync.syncMembers).toHaveBeenCalledWith(adminAccount());
  });

  it('requires a session, CSRF and an administrator or teacher', async () => {
    await request(app).get(path).expect(401);
    await request(app).post(path).set('Cookie', `sid=${SESSION_ID}`).expect(403);
    accounts.findById.mockResolvedValue(adminAccount({ role: 'class_leader' }));
    await get(path).expect(403);
    await post(path, {}).expect(403);
    expect(sync.syncMembers).not.toHaveBeenCalled();
  });
});

describe('GET /admin/classes', () => {
  it('반 이름 · 배정 인원 · 부스 · 반장을 돌려준다', async () => {
    const res = await get('/admin/classes');

    expect(res.status).toBe(200);
    expect(bodyOf<{ items: AdminClassItem[] }>(res)).toEqual({
      items: [
        {
          id: 8,
          grade: 2,
          classNo: 3,
          name: '2학년 3반',
          assignedCount: 28,
          booth: { id: 23, name: '2-3 타코야끼' },
          leader: { userId: 1042, name: '이재원' },
        },
      ],
    });
  });

  it('부스 · 반장이 없으면 null', async () => {
    members.findClasses.mockResolvedValue([
      classRecord({ id: 6, grade: 2, classNo: 1, assignedCount: 0, booth: null, leader: null }),
    ]);

    const res = await get('/admin/classes');

    expect(res.status).toBe(200);
    expect(bodyOf<{ items: AdminClassItem[] }>(res).items[0]).toMatchObject({
      booth: null,
      leader: null,
      name: '2학년 1반',
    });
  });

  it('grade 로 거르고, 1~3 밖이면 400 VALIDATION_FAILED', async () => {
    const ok = await get('/admin/classes?grade=2');
    expect(ok.status).toBe(200);
    expect(members.findClasses).toHaveBeenCalledWith({ classIds: null, grade: 2 });

    for (const grade of ['0', '4', 'abc']) {
      const res = await get(`/admin/classes?grade=${grade}`);
      expect(res.status, grade).toBe(400);
      expect(res.body, grade).toMatchObject({
        code: 'VALIDATION_FAILED',
        fields: { grade: expect.any(String) as string },
      });
    }
  });
});

describe('GET /admin/members', () => {
  it('페이지 · 통계 · 회원 한 줄을 API 문서 모양으로 돌려준다', async () => {
    const res = await get('/admin/members');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      page: 1,
      size: 20,
      total: 1,
      stats: {
        students: 842,
        appJoined: 731,
        unlinked: 18,
        pendingVerification: 46,
        teachers: 6,
        schoolNoGroup: 3,
      },
      items: [
        {
          userId: 1051,
          name: '최민준',
          email: 'minjun.choi@sdh.hs.kr',
          provider: 'google',
          accountType: 'student',
          schoolAccount: true,
          studentNo: '2214',
          class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
          role: 'student',
          teacherClasses: [],
          assignmentSource: 'google_sync',
          status: 'pending_verification',
          creditBalance: 6400,
          joinedAt: '2026-10-20T00:15:00.000Z',
        },
      ],
    });
    expect(members.findMembers).toHaveBeenCalledWith(
      {
        classIds: null,
        classId: undefined,
        grade: undefined,
        q: undefined,
        status: undefined,
        accountType: undefined,
      },
      { limit: 20, offset: 0 },
    );
  });

  it('선생님은 담당 반 · role teacher, 명부에 없으면 visitor · unlinked', async () => {
    members.findMembers.mockResolvedValue([
      memberRecord({
        userId: 1120,
        name: '김민정',
        memberId: 702,
        memberType: 'teacher',
        classId: null,
        studentNo: null,
        grade: null,
        classNo: null,
        source: 'manual',
        verifiedAt: '2026-10-21T00:00:00.000Z',
      }),
      memberRecord({
        userId: 1200,
        name: '방문객',
        memberId: null,
        memberName: null,
        memberType: null,
        classId: null,
        studentNo: null,
        grade: null,
        classNo: null,
        source: null,
        googleHostedDomain: null,
        verifiedAt: null,
      }),
    ]);
    members.findTeacherClasses.mockResolvedValue([
      { schoolMemberId: 702, classId: 8, grade: 2, classNo: 3, homeroom: true },
    ]);
    members.countMembers.mockResolvedValue(2);

    const res = await get('/admin/members');

    const [teacher, visitor] = bodyOf<AdminMemberPage>(res).items;

    expect(teacher).toMatchObject({
      role: 'teacher',
      accountType: 'teacher',
      assignmentSource: 'manual',
      status: 'verified',
      class: null,
    });
    expect(teacher.teacherClasses).toEqual([
      { id: 8, grade: 2, classNo: 3, name: '2학년 3반', homeroom: true },
    ]);

    expect(visitor).toMatchObject({
      role: 'student',
      accountType: 'visitor',
      assignmentSource: 'none',
      status: 'unlinked',
      class: null,
      schoolAccount: false,
    });
  });

  it('캐셔로 지정된 회원은 role cashier', async () => {
    members.findCashierUserIds.mockResolvedValue([1051]);

    const res = await get('/admin/members');

    expect(bodyOf<AdminMemberPage>(res).items[0].role).toBe('cashier');
    expect(members.findCashierUserIds).toHaveBeenCalledWith([1051]);
  });

  it('page · size · classId · grade · q · status · accountType 을 SQL 조건으로 넘긴다', async () => {
    const res = await get(
      '/admin/members?page=2&size=10&classId=8&grade=2&q=2214&status=unlinked&accountType=visitor',
    );

    expect(res.status).toBe(200);
    expect(members.findMembers).toHaveBeenCalledWith(
      {
        classIds: null,
        classId: 8,
        grade: 2,
        q: '2214',
        status: 'unlinked',
        accountType: 'visitor',
      },
      { limit: 10, offset: 10 },
    );
    // stats 는 학년 · 반 · 검색 필터와 무관하게 담당 범위 전체를 세요.
    expect(members.findMemberStats).toHaveBeenCalledWith({ classIds: null });
  });

  it('쿼리가 틀리면 400 VALIDATION_FAILED (fields 에 칸별 이유)', async () => {
    const cases: [string, Record<string, string>][] = [
      ['page=0', { page: expect.any(String) as string }],
      ['size=101', { size: expect.any(String) as string }],
      ['classId=abc', { classId: expect.any(String) as string }],
      ['grade=0', { grade: expect.any(String) as string }],
      ['grade=4', { grade: expect.any(String) as string }],
      ['grade=abc', { grade: expect.any(String) as string }],
      ['status=done', { status: expect.any(String) as string }],
      ['accountType=guest', { accountType: expect.any(String) as string }],
      [`q=${'가'.repeat(51)}`, { q: expect.any(String) as string }],
    ];

    for (const [query, fields] of cases) {
      const res = await get(`/admin/members?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body, query).toMatchObject({ code: 'VALIDATION_FAILED', fields });
    }
    expect(members.findMembers).not.toHaveBeenCalled();
  });
});

describe('GET /admin/members/export', () => {
  it('BOM · 한국어 헤더 · 회원 한 줄을 CSV 로 내려준다', async () => {
    members.findMembersForExport.mockResolvedValue([memberRecord({ name: '최,민준' })]);

    const res = await get('/admin/members/export');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="${membersCsvFileName()}"`,
    );
    expect(res.text.startsWith('\uFEFF')).toBe(true);
    expect(res.text).toContain(
      '\uFEFF회원 ID,이름,이메일,계정 종류,학번,반,역할,배정 출처,상태,크레딧,가입일\r\n',
    );
    expect(res.text).toContain(
      '1051,"최,민준",minjun.choi@sdh.hs.kr,student,2214,2학년 3반,student,google_sync,pending_verification,6400,2026-10-20T00:15:00.000Z',
    );
    expect(members.findMembersForExport).toHaveBeenCalledWith({
      classIds: null,
      classId: undefined,
      grade: undefined,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });
  });

  it('회원이 없으면 헤더만 있는 CSV', async () => {
    members.findMembersForExport.mockResolvedValue([]);

    const res = await get('/admin/members/export');

    expect(res.status).toBe(200);
    expect(res.text).toBe(
      '\uFEFF회원 ID,이름,이메일,계정 종류,학번,반,역할,배정 출처,상태,크레딧,가입일\r\n',
    );
  });

  it('grade 필터를 CSV 조건으로 넘긴다', async () => {
    const res = await get('/admin/members/export?grade=3&classId=8');

    expect(res.status).toBe(200);
    expect(members.findMembersForExport).toHaveBeenCalledWith({
      classIds: null,
      classId: 8,
      grade: 3,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });
  });

  it('수식 시작 문자로 시작하는 값은 글자로 내려준다 (CSV 인젝션)', async () => {
    members.findMembersForExport.mockResolvedValue([
      memberRecord({ userId: 1, name: '=1+1' }),
      memberRecord({ userId: 2, name: '+82 10-1234-5678' }),
      memberRecord({ userId: 3, name: '-cmd|calc' }),
      memberRecord({ userId: 4, name: '@SUM(A1:A2)' }),
      memberRecord({ userId: 5, name: '\t탭이름' }),
      memberRecord({ userId: 6, name: '\r줄바꿈이름' }),
      memberRecord({ userId: 7, name: ' 최민준' }),
      memberRecord({ userId: 8, name: '=SUM(A1,A2)' }),
    ]);

    const res = await get('/admin/members/export');

    expect(res.status).toBe(200);
    expect(res.text).toContain("1,'=1+1,");
    expect(res.text).toContain("2,'+82 10-1234-5678,");
    expect(res.text).toContain("3,'-cmd|calc,");
    expect(res.text).toContain("4,'@SUM(A1:A2),");
    // 쉼표까지 있으면 큰따옴표로 감싸고, 그 안에서 ' 로 수식을 막어요.
    expect(res.text).toContain(`8,"'=SUM(A1,A2)",`);
    expect(res.text).toContain("5,'\t탭이름,");
    expect(res.text).toContain(`6,"'\r줄바꿈이름",`);
    // 보통 이름은 앞에 아무것도 붙이지 않아요.
    expect(res.text).toContain('7, 최민준,');
  });

  it('파일 이름은 한국 날짜를 쓴다', () => {
    // 2026-12-14 15:30 UTC = 2026-12-15 00:30 (한국)
    expect(membersCsvFileName(new Date('2026-12-14T15:30:00.000Z'))).toBe('members-2026-12-15.csv');
    expect(membersCsvFileName(new Date('2026-12-14T14:30:00.000Z'))).toBe('members-2026-12-14.csv');
  });
});

describe('POST /admin/members/verify', () => {
  it('확인 전 회원만 확인 처리하고 관리 기록을 같은 트랜잭션에 남긴다', async () => {
    members.findVerifyCandidates.mockResolvedValue([
      { userId: 1051, verifiedAt: null, memberId: 701, classId: 8 },
      { userId: 1052, verifiedAt: '2026-10-21T00:00:00.000Z', memberId: 702, classId: 8 },
    ]);

    const res = await post('/admin/members/verify', { userIds: [1051, 1052, 1051] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ verified: 1, alreadyVerified: 1 });
    // 같은 id 를 두 번 보내도 한 번만 조회해요.
    expect(members.findVerifyCandidates).toHaveBeenCalledWith(expect.anything(), [1051, 1052]);
    expect(members.markVerified).toHaveBeenCalledWith(expect.anything(), [1051], 7);
    expect(auditLogs.insertAuditLog).toHaveBeenCalledTimes(1);
    expect(auditLogs.insertAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        actor: { type: 'admin_account', adminId: 7, role: 'admin' },
        action: 'member.verify',
        target: { type: 'users', id: 1051 },
      }),
    );
  });

  it('이미 확인된 회원만 있으면 아무것도 바꾸지 않는다', async () => {
    members.findVerifyCandidates.mockResolvedValue([
      { userId: 1052, verifiedAt: '2026-10-21T00:00:00.000Z', memberId: 702, classId: 8 },
    ]);

    const res = await post('/admin/members/verify', { userIds: [1052] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ verified: 0, alreadyVerified: 1 });
    expect(members.markVerified).toHaveBeenCalledWith(expect.anything(), [], 7);
    expect(auditLogs.insertAuditLog).not.toHaveBeenCalled();
  });

  it('명부 미연결 · 없는 회원이 섞이면 400 으로 전부 취소한다', async () => {
    members.findVerifyCandidates.mockResolvedValue([
      { userId: 1051, verifiedAt: null, memberId: 701, classId: 8 },
      { userId: 1200, verifiedAt: null, memberId: null, classId: null },
    ]);

    const res = await post('/admin/members/verify', { userIds: [1051, 1200] });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { userIds: expect.any(String) as string },
    });
    expect(bodyOf<{ message: string }>(res).message).toContain('1200');
    // 확인 상태 · 관리 기록 모두 그대로예요.
    expect(members.markVerified).not.toHaveBeenCalled();
    expect(auditLogs.insertAuditLog).not.toHaveBeenCalled();

    // 없는(탈퇴한) 회원도 같은 400 이에요.
    members.findVerifyCandidates.mockResolvedValue([
      { userId: 1051, verifiedAt: null, memberId: 701, classId: 8 },
    ]);
    const missing = await post('/admin/members/verify', { userIds: [1051, 9999] });

    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(bodyOf<{ message: string }>(missing).message).toContain('9999');
    expect(members.markVerified).not.toHaveBeenCalled();
    expect(auditLogs.insertAuditLog).not.toHaveBeenCalled();
  });

  it('100 · 101 · 200명은 받고 201명은 400', async () => {
    members.findVerifyCandidates.mockImplementation((_connection: unknown, ids: number[]) =>
      Promise.resolve(
        ids.map((id) => ({ userId: id, verifiedAt: null, memberId: id, classId: 8 })),
      ),
    );

    for (const count of [100, 101, 200]) {
      const userIds = Array.from({ length: count }, (_, index) => index + 1);
      const res = await post('/admin/members/verify', { userIds });

      expect(res.status, String(count)).toBe(200);
      expect(res.body, String(count)).toEqual({ verified: count, alreadyVerified: 0 });
      expect(members.markVerified, String(count)).toHaveBeenCalledWith(
        expect.anything(),
        userIds,
        7,
      );
    }

    const tooMany = await post('/admin/members/verify', {
      userIds: Array.from({ length: 201 }, (_, index) => index + 1),
    });

    expect(tooMany.status).toBe(400);
    expect(tooMany.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { userIds: expect.any(String) as string },
    });
  });

  it('본문이 틀리면 400 VALIDATION_FAILED', async () => {
    const cases: [unknown, Record<string, string>][] = [
      [{}, { userIds: expect.any(String) as string }],
      [{ userIds: [] }, { userIds: expect.any(String) as string }],
      [{ userIds: [0] }, { 'userIds.0': expect.any(String) as string }],
      [{ userIds: ['1'] }, { 'userIds.0': expect.any(String) as string }],
      [
        { userIds: Array.from({ length: 201 }, (_, index) => index + 1) },
        { userIds: expect.any(String) as string },
      ],
    ];

    for (const [body, fields] of cases) {
      const res = await post('/admin/members/verify', body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', fields });
    }
    expect(members.findVerifyCandidates).not.toHaveBeenCalled();
  });
});

describe('담당 범위 (반장)', () => {
  const leaderScope: AdminScope = {
    role: 'class_leader',
    all: false,
    boothIds: [23],
    classIds: [8],
    canReviewPayments: false,
    canReviewCharges: false,
  };

  beforeEach(() => {
    users.findById.mockResolvedValue({
      id: 1042,
      authProvider: 'google',
      authSubject: 'google-1042',
      email: 'leader@example.com',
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
    });
    schoolMembers.findById.mockResolvedValue({
      id: 500,
      email: 'leader@example.com',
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
    });
    appScopes.findBoothsByClassIds.mockResolvedValue([{ boothId: 23, classId: 8 }]);
  });

  it('자기 반으로 범위를 좁혀 목록을 읽는다', async () => {
    const page = await adminMemberService.listMembers(leaderScope, {
      page: 1,
      size: 20,
      classId: undefined,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });

    expect(page.total).toBe(1);
    expect(members.findMembers).toHaveBeenCalledWith(expect.objectContaining({ classIds: [8] }), {
      limit: 20,
      offset: 0,
    });
    expect(members.findMemberStats).toHaveBeenCalledWith({ classIds: [8] });
  });

  it('담당하지 않는 반을 콕 집어 물으면 403 FORBIDDEN', async () => {
    await expect(
      adminMemberService.listMembers(leaderScope, {
        page: 1,
        size: 20,
        classId: 9,
        q: undefined,
        status: undefined,
        accountType: undefined,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(members.findMembers).not.toHaveBeenCalled();

    await expect(
      adminMemberService.exportMembersCsv(leaderScope, {
        classId: 9,
        q: undefined,
        status: undefined,
        accountType: undefined,
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('반장은 자기 반 회원 목록 · CSV · 확인을 할 수 있다', async () => {
    accounts.findById.mockResolvedValue(
      adminAccount({ role: 'class_leader', scopeAll: false, userId: 1042 }),
    );

    const list = await get('/admin/members');
    expect(list.status).toBe(200);
    expect(members.findMembers).toHaveBeenCalledWith(expect.objectContaining({ classIds: [8] }), {
      limit: 20,
      offset: 0,
    });
    expect(members.findMemberStats).toHaveBeenCalledWith({ classIds: [8] });

    const csv = await get('/admin/members/export');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(members.findMembersForExport).toHaveBeenCalledWith(
      expect.objectContaining({ classIds: [8] }),
    );

    members.findVerifyCandidates.mockResolvedValue([
      { userId: 1051, verifiedAt: null, memberId: 701, classId: 8 },
    ]);
    const verify = await post('/admin/members/verify', { userIds: [1051] });

    expect(verify.status).toBe(200);
    expect(verify.body).toEqual({ verified: 1, alreadyVerified: 0 });
    expect(members.markVerified).toHaveBeenCalledWith(expect.anything(), [1051], 7);
    expect(auditLogs.insertAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        actor: { type: 'admin_account', adminId: 7, role: 'class_leader' },
        action: 'member.verify',
        target: { type: 'users', id: 1051 },
      }),
    );
  });

  it('다른 반을 콕 집거나 다른 반 회원을 섞으면 403 이고 아무것도 바꾸지 않는다', async () => {
    accounts.findById.mockResolvedValue(
      adminAccount({ role: 'class_leader', scopeAll: false, userId: 1042 }),
    );

    for (const path of ['/admin/members?classId=9', '/admin/members/export?classId=9']) {
      const res = await get(path);
      expect(res.status, path).toBe(403);
      expect(res.body, path).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(members.findMembers).not.toHaveBeenCalled();
    expect(members.findMembersForExport).not.toHaveBeenCalled();

    members.findVerifyCandidates.mockResolvedValue([
      { userId: 1051, verifiedAt: null, memberId: 701, classId: 8 },
      { userId: 1060, verifiedAt: null, memberId: 760, classId: 9 },
    ]);
    const res = await post('/admin/members/verify', { userIds: [1051, 1060] });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(bodyOf<{ message: string }>(res).message).toContain('1060');
    expect(members.markVerified).not.toHaveBeenCalled();
    expect(auditLogs.insertAuditLog).not.toHaveBeenCalled();
  });
});
