import { SignJWT } from 'jose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { AppScope } from '../src/models/app-scope.model.js';
import type { User } from '../src/models/user.model.js';
import type { ClassMemberRecord } from '../src/repositories/class-member.repository.js';

// CI 에는 MySQL 이 없어서 저장소 · 역할 계산 · 공개 설정 · 트랜잭션을 가짜로 바꿔요.
const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeClasses = vi.hoisted(() => ({ findById: vi.fn(), findAll: vi.fn() }));
const fakeMembers = vi.hoisted(() => ({
  findMembersByClassId: vi.fn(),
  lockUser: vi.fn(),
  findMember: vi.fn(),
  lockClassBoothIds: vi.fn(),
  countActiveCashiers: vi.fn(),
  findActiveCashierId: vi.fn(),
  insertCashier: vi.fn(),
  deleteCashier: vi.fn(),
  markVerified: vi.fn(),
}));
const fakeAudit = vi.hoisted(() => ({ insertAuditLog: vi.fn(), findByTarget: vi.fn() }));
const fakePublicSettings = vi.hoisted(() => ({ getPublicSettings: vi.fn() }));
const fakeScope = vi.hoisted(() => ({ computeAppScope: vi.fn() }));
const connection = vi.hoisted(() => ({ marker: 'tx' }));

vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/class.repository.js', () => fakeClasses);
vi.mock('../src/repositories/class-member.repository.js', () => fakeMembers);
vi.mock('../src/repositories/audit-log.repository.js', () => fakeAudit);
vi.mock('../src/services/public-settings.service.js', () => fakePublicSettings);
vi.mock('../src/db/transaction.js', () => ({
  withTransaction: (fn: (c: unknown) => Promise<unknown>) => fn(connection),
}));
// 역할 계산(DB)만 가짜로 바꾸고, canManageClass 같은 판단 함수는 진짜를 써요.
vi.mock('../src/services/app-scope.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/app-scope.service.js')>()),
  computeAppScope: fakeScope.computeAppScope,
}));

const app = createApp();
const SECRET = 'test-secret-0123456789-abcdefghijklmnop';
const anyString = expect.any(String) as string;

const LEADER_ID = 1042;
const TEACHER_ID = 2001;
const STUDENT_ID = 1051;

function user(id: number): User {
  return {
    id,
    authProvider: 'google',
    authSubject: `google-${id}`,
    email: `${id}@sdh.hs.kr`,
    googleHostedDomain: 'sdh.hs.kr',
    name: '테스트',
    schoolMemberId: id,
    verifiedAt: null,
    verifiedByUserId: null,
    verifiedByAdminId: null,
    depositCode: null,
    creditBalance: 0,
    lastLoginAt: null,
    createdAt: '2026-10-20T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
    deletedAt: null,
  };
}

/** 로그인한 사람별 역할 범위 */
const SCOPES: Record<number, AppScope> = {
  [LEADER_ID]: {
    role: 'class_leader',
    accountType: 'student',
    schoolMemberId: LEADER_ID,
    classId: 8,
    teacherClassIds: [],
    operatingBooths: [{ boothId: 23, role: 'class_leader' }],
  },
  [TEACHER_ID]: {
    role: 'teacher',
    accountType: 'teacher',
    schoolMemberId: TEACHER_ID,
    classId: null,
    teacherClassIds: [8],
    operatingBooths: [],
  },
  [STUDENT_ID]: {
    role: 'student',
    accountType: 'student',
    schoolMemberId: STUDENT_ID,
    classId: 8,
    teacherClassIds: [],
    operatingBooths: [],
  },
};

function record(overrides: Partial<ClassMemberRecord> = {}): ClassMemberRecord {
  return {
    userId: STUDENT_ID,
    name: '최민준',
    studentNo: '2214',
    isClassLeader: false,
    isCashier: false,
    verifiedAt: null,
    ...overrides,
  };
}

function token(sub: number): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(sub))
    .setIssuedAt()
    .setExpirationTime('30m')
    .sign(new TextEncoder().encode(SECRET));
}

async function as(id: number) {
  return { Authorization: `Bearer ${await token(id)}` };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);

  fakeUsers.findById.mockImplementation((id: number) => Promise.resolve(user(id)));
  fakeScope.computeAppScope.mockImplementation((u: User) => Promise.resolve(SCOPES[u.id]));
  fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: true });
  fakeClasses.findById.mockResolvedValue({ id: 8, grade: 2, classNo: 3 });
  fakeMembers.lockClassBoothIds.mockResolvedValue([23]);
  fakeMembers.lockUser.mockResolvedValue(true);
  fakeMembers.findMember.mockResolvedValue(record());
  fakeMembers.findActiveCashierId.mockResolvedValue(null);
  fakeMembers.countActiveCashiers.mockResolvedValue(2);
  fakeMembers.insertCashier.mockResolvedValue(77);
  fakeAudit.insertAuditLog.mockResolvedValue(1);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /classes/{id}/members', () => {
  it('반 정보 · 요약 · 인원(반장 > 캐셔 > 학생)을 API 문서 모양으로 돌려준다', async () => {
    fakeMembers.findMembersByClassId.mockResolvedValue([
      record({
        userId: LEADER_ID,
        name: '이재원',
        studentNo: '2205',
        isClassLeader: true,
        isCashier: true,
        verifiedAt: '2026-10-20T01:30:00.000Z',
      }),
      record({
        userId: 1045,
        name: '박도현',
        studentNo: '2208',
        isCashier: true,
        verifiedAt: '2026-10-20T01:32:00.000Z',
      }),
      record(),
    ]);

    const res = await request(app)
      .get('/classes/8/members')
      .set(await as(LEADER_ID));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
      summary: { total: 3, verified: 2, cashiers: 1 },
      members: [
        {
          userId: LEADER_ID,
          name: '이재원',
          studentNo: '2205',
          role: 'class_leader',
          verified: true,
          verifiedAt: '2026-10-20T01:30:00.000Z',
        },
        {
          userId: 1045,
          name: '박도현',
          studentNo: '2208',
          role: 'cashier',
          verified: true,
          verifiedAt: '2026-10-20T01:32:00.000Z',
        },
        {
          userId: STUDENT_ID,
          name: '최민준',
          studentNo: '2214',
          role: 'student',
          verified: false,
          verifiedAt: null,
        },
      ],
    });
    expect(fakeMembers.findMembersByClassId).toHaveBeenCalledWith(8);
  });

  it('담당 선생님도 볼 수 있고, 다른 반 · 일반 학생은 403 FORBIDDEN', async () => {
    fakeMembers.findMembersByClassId.mockResolvedValue([]);

    const teacher = await request(app)
      .get('/classes/8/members')
      .set(await as(TEACHER_ID));
    const otherClass = await request(app)
      .get('/classes/9/members')
      .set(await as(LEADER_ID));
    const student = await request(app)
      .get('/classes/8/members')
      .set(await as(STUDENT_ID));

    expect(teacher.status).toBe(200);
    expect(otherClass.status).toBe(403);
    expect(otherClass.body).toMatchObject({ code: 'FORBIDDEN', requestId: anyString });
    expect(student.status).toBe(403);
  });

  it('토큰이 없으면 401, 앱이 공개되지 않았으면 503 APP_NOT_OPEN, id 가 틀리면 400', async () => {
    const noToken = await request(app).get('/classes/8/members');
    expect(noToken.status).toBe(401);

    fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: false });
    const closed = await request(app)
      .get('/classes/8/members')
      .set(await as(LEADER_ID));
    expect(closed.status).toBe(503);
    expect(closed.body).toMatchObject({ code: 'APP_NOT_OPEN' });

    fakePublicSettings.getPublicSettings.mockResolvedValue({ appOpen: true });
    const badId = await request(app)
      .get('/classes/abc/members')
      .set(await as(LEADER_ID));
    expect(badId.status).toBe(400);
    expect(badId.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: { id: anyString } });
  });

  it('없는 반이면 404 NOT_FOUND', async () => {
    fakeClasses.findById.mockResolvedValue(null);

    const res = await request(app)
      .get('/classes/8/members')
      .set(await as(TEACHER_ID));
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('POST /classes/{id}/members/{userId}/role', () => {
  const path = `/classes/8/members/${STUDENT_ID}/role`;

  it('반장이 캐셔로 지정하면 이 반 부스에 넣고 관리 기록을 남긴다', async () => {
    const res = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'cashier' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      userId: STUDENT_ID,
      name: '최민준',
      studentNo: '2214',
      role: 'cashier',
      verified: false,
      verifiedAt: null,
    });
    expect(fakeMembers.lockUser).toHaveBeenCalledWith(STUDENT_ID, connection);
    expect(fakeMembers.lockClassBoothIds).toHaveBeenCalledWith(8, connection);
    // 결제와 같은 잠금 순서: 사용자 → 부스 (ERD 규칙 2 · 33)
    expect(fakeMembers.lockUser.mock.invocationCallOrder[0]).toBeLessThan(
      fakeMembers.lockClassBoothIds.mock.invocationCallOrder[0],
    );
    expect(fakeMembers.insertCashier).toHaveBeenCalledWith(23, STUDENT_ID, LEADER_ID, connection);
    expect(fakeAudit.insertAuditLog).toHaveBeenCalledWith(connection, {
      actor: { type: 'user', userId: LEADER_ID, role: 'class_leader' },
      action: 'booth.cashier_update',
      target: { type: 'booth_cashiers', id: 77 },
      boothId: 23,
      before: { userId: STUDENT_ID, role: 'student' },
      after: { userId: STUDENT_ID, role: 'cashier' },
      requestId: anyString,
    });
  });

  it('해제(student)하면 지정을 지우고 관리 기록을 남긴다', async () => {
    fakeMembers.findMember.mockResolvedValue(record({ isCashier: true }));
    fakeMembers.findActiveCashierId.mockResolvedValue(55);

    const res = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'student' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ role: 'student' });
    expect(fakeMembers.deleteCashier).toHaveBeenCalledWith(55, connection);
    expect(fakeAudit.insertAuditLog).toHaveBeenCalledWith(
      connection,
      expect.objectContaining({
        target: { type: 'booth_cashiers', id: 55 },
        before: { userId: STUDENT_ID, role: 'cashier' },
        after: { userId: STUDENT_ID, role: 'student' },
      }),
    );
  });

  it('이미 그 상태면 바꾸지 않고 기록도 남기지 않는다 (다시 보내도 같은 결과)', async () => {
    fakeMembers.findActiveCashierId.mockResolvedValue(55);
    const again = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'cashier' });

    fakeMembers.findActiveCashierId.mockResolvedValue(null);
    const notCashier = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'student' });

    expect(again.status).toBe(200);
    expect(notCashier.status).toBe(200);
    expect(fakeMembers.insertCashier).not.toHaveBeenCalled();
    expect(fakeMembers.deleteCashier).not.toHaveBeenCalled();
    expect(fakeAudit.insertAuditLog).not.toHaveBeenCalled();
  });

  it(`부스당 10명이 차면 409 CONFLICT`, async () => {
    fakeMembers.countActiveCashiers.mockResolvedValue(10);

    const res = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'cashier' });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('10명') as string,
    });
    expect(fakeMembers.insertCashier).not.toHaveBeenCalled();
  });

  it('대상이 반장이면 cashier · student 둘 다 403 FORBIDDEN, 아무것도 바꾸지 않는다', async () => {
    fakeMembers.findMember.mockResolvedValue(
      record({ userId: LEADER_ID, isClassLeader: true, isCashier: true }),
    );
    // 본인(반장)을 대상으로 보내도 마찬가지예요.
    const leaderPath = `/classes/8/members/${LEADER_ID}/role`;

    const toCashier = await request(app)
      .post(leaderPath)
      .set(await as(LEADER_ID))
      .send({ role: 'cashier' });
    const toStudent = await request(app)
      .post(leaderPath)
      .set(await as(LEADER_ID))
      .send({ role: 'student' });

    expect(toCashier.status).toBe(403);
    expect(toCashier.body).toMatchObject({ code: 'FORBIDDEN', requestId: anyString });
    expect(toStudent.status).toBe(403);
    expect(toStudent.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(fakeMembers.lockClassBoothIds).not.toHaveBeenCalled();
    expect(fakeMembers.insertCashier).not.toHaveBeenCalled();
    expect(fakeMembers.deleteCashier).not.toHaveBeenCalled();
    expect(fakeAudit.insertAuditLog).not.toHaveBeenCalled();
  });

  it('부스 없는 반은 409, 이 반 학생이 아니거나 없는 회원이면 404', async () => {
    fakeMembers.lockClassBoothIds.mockResolvedValue([]);
    const noBooth = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'cashier' });

    fakeMembers.lockClassBoothIds.mockResolvedValue([23]);
    fakeMembers.findMember.mockResolvedValue(null);
    const notMember = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'cashier' });

    fakeMembers.lockUser.mockResolvedValue(false);
    const noUser = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'student' });

    expect(noBooth.status).toBe(409);
    expect(notMember.status).toBe(404);
    expect(noUser.status).toBe(404);
    expect(fakeMembers.insertCashier).not.toHaveBeenCalled();
    expect(fakeMembers.deleteCashier).not.toHaveBeenCalled();
  });

  it('캐셔 지정은 반장만: 담당 선생님 · 학생은 403', async () => {
    const teacher = await request(app)
      .post(path)
      .set(await as(TEACHER_ID))
      .send({ role: 'cashier' });
    const student = await request(app)
      .post(path)
      .set(await as(STUDENT_ID))
      .send({ role: 'cashier' });

    expect(teacher.status).toBe(403);
    expect(teacher.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(student.status).toBe(403);
    expect(fakeMembers.insertCashier).not.toHaveBeenCalled();
  });

  it('role 이 틀리거나 userId 가 틀리면 400 VALIDATION_FAILED', async () => {
    const badRole = await request(app)
      .post(path)
      .set(await as(LEADER_ID))
      .send({ role: 'class_leader' });
    const badUser = await request(app)
      .post('/classes/8/members/0/role')
      .set(await as(LEADER_ID))
      .send({ role: 'cashier' });

    expect(badRole.status).toBe(400);
    expect(badRole.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: { role: anyString } });
    expect(badUser.status).toBe(400);
    expect(badUser.body).toMatchObject({ fields: { userId: anyString } });
  });
});

describe('POST /classes/{id}/members/{userId}/verify', () => {
  const path = `/classes/8/members/${STUDENT_ID}/verify`;

  it('반장 · 담당 선생님이 확인하면 verified 가 되고 관리 기록을 남긴다', async () => {
    fakeMembers.findMember
      .mockResolvedValueOnce(record())
      .mockResolvedValueOnce(record({ verifiedAt: '2026-10-23T00:40:00.000Z' }));

    const res = await request(app)
      .post(path)
      .set(await as(TEACHER_ID));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      userId: STUDENT_ID,
      name: '최민준',
      studentNo: '2214',
      role: 'student',
      verified: true,
      verifiedAt: '2026-10-23T00:40:00.000Z',
    });
    expect(fakeMembers.lockUser).toHaveBeenCalledWith(STUDENT_ID, connection);
    expect(fakeMembers.markVerified).toHaveBeenCalledWith(STUDENT_ID, TEACHER_ID, connection);
    expect(fakeAudit.insertAuditLog).toHaveBeenCalledWith(connection, {
      actor: { type: 'user', userId: TEACHER_ID, role: 'teacher' },
      action: 'member.verify',
      target: { type: 'users', id: STUDENT_ID },
      before: { verifiedAt: null },
      after: { verifiedAt: '2026-10-23T00:40:00.000Z', verifiedByUserId: TEACHER_ID },
      requestId: anyString,
    });
  });

  it('이미 확인된 학생은 그대로 돌려주고 기록을 남기지 않는다', async () => {
    fakeMembers.findMember.mockResolvedValue(record({ verifiedAt: '2026-10-20T00:00:00.000Z' }));

    const res = await request(app)
      .post(path)
      .set(await as(LEADER_ID));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ verified: true });
    expect(fakeMembers.markVerified).not.toHaveBeenCalled();
    expect(fakeAudit.insertAuditLog).not.toHaveBeenCalled();
  });

  it('이 반 학생이 아니면 404, 일반 학생은 403', async () => {
    fakeMembers.findMember.mockResolvedValue(null);
    const notMember = await request(app)
      .post(path)
      .set(await as(LEADER_ID));
    const student = await request(app)
      .post(path)
      .set(await as(STUDENT_ID));

    expect(notMember.status).toBe(404);
    expect(student.status).toBe(403);
  });
});
