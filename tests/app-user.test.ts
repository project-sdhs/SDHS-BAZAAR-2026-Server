import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppScope } from '../src/models/app-scope.model.js';
import type { SchoolClass } from '../src/models/class.model.js';
import type { SchoolMember } from '../src/models/school-member.model.js';
import type { User } from '../src/models/user.model.js';
import { buildAppUser } from '../src/services/app-user.service.js';

// DB 없이 로그인 응답(user) 모양을 확인하려고 저장소 · 범위 계산을 가짜로 바꿔요.
const fakeScope = vi.hoisted(() => ({ computeAppScope: vi.fn() }));
const fakeMembers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeClasses = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeClassTeachers = vi.hoisted(() => ({ findTeacherClasses: vi.fn() }));
const fakeAppScopeRepository = vi.hoisted(() => ({ findBoothNamesByIds: vi.fn() }));

vi.mock('../src/services/app-scope.service.js', () => fakeScope);
vi.mock('../src/repositories/school-member.repository.js', () => fakeMembers);
vi.mock('../src/repositories/class.repository.js', () => fakeClasses);
vi.mock('../src/repositories/class-teacher.repository.js', () => fakeClassTeachers);
vi.mock('../src/repositories/app-scope.repository.js', () => fakeAppScopeRepository);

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
    creditBalance: 0,
    lastLoginAt: '2026-10-23T00:00:00.000Z',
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

function schoolClass(overrides: Partial<SchoolClass> = {}): SchoolClass {
  return {
    id: 8,
    grade: 2,
    classNo: 3,
    createdAt: '2026-03-02T00:00:00.000Z',
    updatedAt: '2026-03-02T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function scope(overrides: Partial<AppScope> = {}): AppScope {
  return {
    role: 'class_leader',
    accountType: 'student',
    schoolMemberId: 7,
    classId: 8,
    teacherClassIds: [],
    operatingBooths: [{ boothId: 23, role: 'class_leader' }],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();

  fakeScope.computeAppScope.mockResolvedValue(scope());
  fakeMembers.findById.mockResolvedValue(member());
  fakeClasses.findById.mockResolvedValue(schoolClass());
  fakeClassTeachers.findTeacherClasses.mockResolvedValue([]);
  fakeAppScopeRepository.findBoothNamesByIds.mockResolvedValue([
    { boothId: 23, name: '2-3 타코야끼' },
  ]);
});

describe('buildAppUser', () => {
  it('학생 반장이면 반 · 학번 · 운영 부스까지 GET /users/me 모양으로 만든다', async () => {
    const result = await buildAppUser(user());

    expect(result).toEqual({
      id: 1042,
      name: '이재원',
      email: 'jaewon@sdh.hs.kr',
      provider: 'google',
      accountType: 'student',
      schoolAccount: true,
      studentNo: '2205',
      depositCode: '2205',
      class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
      role: 'class_leader',
      teacherClasses: [],
      assigned: true,
      verified: true,
      verifiedAt: '2026-10-20T01:30:00.000Z',
      operatingBooths: [{ boothId: 23, name: '2-3 타코야끼', role: 'class_leader' }],
    });

    // 명부에 연결된 학생은 학번이 곧 입금 코드예요. (users.deposit_code 는 비어 있음)
    expect(result.depositCode).toBe('2205');

    // 역할 · 범위는 SRV-08 계산을 그대로 써요.
    expect(fakeScope.computeAppScope).toHaveBeenCalledWith(expect.objectContaining({ id: 1042 }));
    expect(fakeAppScopeRepository.findBoothNamesByIds).toHaveBeenCalledWith([23]);
    // 학생은 담당 반 목록을 조회하지 않아요.
    expect(fakeClassTeachers.findTeacherClasses).not.toHaveBeenCalled();
  });

  it('선생님이면 반(class) 대신 담당 반 목록에 담임 여부를 붙여 준다', async () => {
    fakeScope.computeAppScope.mockResolvedValue(
      scope({
        role: 'teacher',
        accountType: 'teacher',
        classId: null,
        teacherClassIds: [8, 9],
        operatingBooths: [],
      }),
    );
    fakeMembers.findById.mockResolvedValue(
      member({ memberType: 'teacher', classId: null, studentNo: null, isClassLeader: false }),
    );
    fakeClassTeachers.findTeacherClasses.mockResolvedValue([
      { classId: 8, grade: 2, classNo: 3, homeroom: true },
      { classId: 9, grade: 2, classNo: 4, homeroom: false },
    ]);
    fakeAppScopeRepository.findBoothNamesByIds.mockResolvedValue([]);

    const result = await buildAppUser(user());

    expect(result).toMatchObject({
      accountType: 'teacher',
      role: 'teacher',
      class: null,
      studentNo: null,
      assigned: true,
      teacherClasses: [
        { id: 8, grade: 2, classNo: 3, name: '2학년 3반', homeroom: true },
        { id: 9, grade: 2, classNo: 4, name: '2학년 4반', homeroom: false },
      ],
      operatingBooths: [],
    });
    expect(fakeClasses.findById).not.toHaveBeenCalled();
    expect(fakeClassTeachers.findTeacherClasses).toHaveBeenCalledWith(7);
  });

  it('명부에 없는 방문객이면 반 · 학번이 없고 assigned · verified 가 false 다', async () => {
    fakeScope.computeAppScope.mockResolvedValue(
      scope({
        role: 'student',
        accountType: 'visitor',
        schoolMemberId: null,
        classId: null,
        operatingBooths: [],
      }),
    );
    fakeAppScopeRepository.findBoothNamesByIds.mockResolvedValue([]);

    const result = await buildAppUser(
      user({
        schoolMemberId: null,
        depositCode: 'V3071',
        verifiedAt: null,
      }),
    );

    expect(result).toMatchObject({
      accountType: 'visitor',
      // 학교 이메일로 로그인했으면 명부에 없어도 학교 계정이에요.
      schoolAccount: true,
      studentNo: null,
      depositCode: 'V3071',
      class: null,
      role: 'student',
      teacherClasses: [],
      assigned: false,
      verified: false,
      verifiedAt: null,
      operatingBooths: [],
    });
    expect(fakeMembers.findById).not.toHaveBeenCalled();
    expect(fakeClasses.findById).not.toHaveBeenCalled();
    expect(fakeAppScopeRepository.findBoothNamesByIds).not.toHaveBeenCalled();
  });

  it('학교가 아닌 이메일로 로그인했으면 schoolAccount 가 false 다', async () => {
    fakeScope.computeAppScope.mockResolvedValue(
      scope({
        role: 'student',
        accountType: 'visitor',
        schoolMemberId: null,
        classId: null,
        operatingBooths: [],
      }),
    );

    const result = await buildAppUser(
      user({
        email: 'someone@example.com',
        googleHostedDomain: null,
        schoolMemberId: null,
        verifiedAt: null,
      }),
    );

    expect(result.schoolAccount).toBe(false);
  });

  it('카카오 계정은 학교 이메일이어도 schoolAccount 가 false 다', async () => {
    fakeScope.computeAppScope.mockResolvedValue(
      scope({
        role: 'student',
        accountType: 'visitor',
        schoolMemberId: null,
        classId: null,
        operatingBooths: [],
      }),
    );

    const result = await buildAppUser(
      user({
        authProvider: 'kakao',
        email: 'gildong@sdh.hs.kr',
        googleHostedDomain: null,
        schoolMemberId: null,
        verifiedAt: null,
      }),
    );

    expect(result.schoolAccount).toBe(false);
  });

  it('선생님은 학번이 없어서 입금 코드가 users.deposit_code(V 코드) 그대로다', async () => {
    fakeScope.computeAppScope.mockResolvedValue(
      scope({
        role: 'teacher',
        accountType: 'teacher',
        classId: null,
        teacherClassIds: [],
        operatingBooths: [],
      }),
    );
    fakeMembers.findById.mockResolvedValue(
      member({ memberType: 'teacher', classId: null, studentNo: null, isClassLeader: false }),
    );
    fakeAppScopeRepository.findBoothNamesByIds.mockResolvedValue([]);

    const result = await buildAppUser(user({ depositCode: 'V3071' }));

    expect(result).toMatchObject({ depositCode: 'V3071', studentNo: null });
  });

  it('명부 연결이 삭제돼 구성원을 못 찾으면 assigned 가 false 다', async () => {
    fakeMembers.findById.mockResolvedValue(null);
    fakeScope.computeAppScope.mockResolvedValue(
      scope({
        role: 'student',
        accountType: 'visitor',
        classId: null,
        operatingBooths: [],
      }),
    );

    const result = await buildAppUser(user());

    expect(result).toMatchObject({ assigned: false, studentNo: null, class: null });
  });

  it('부스가 그사이 삭제돼 이름이 없으면 operatingBooths 에서 뺀다', async () => {
    fakeAppScopeRepository.findBoothNamesByIds.mockResolvedValue([]);

    const result = await buildAppUser(user());

    expect(result.operatingBooths).toEqual([]);
  });
});
