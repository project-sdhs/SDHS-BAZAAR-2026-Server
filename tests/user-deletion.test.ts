import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppScope } from '../src/models/app-scope.model.js';
import type { AppUser } from '../src/models/app-user.model.js';
import type { AuditLogInput } from '../src/models/audit-log.model.js';
import type { User } from '../src/models/user.model.js';
import { deleteMe, getMe } from '../src/services/users.service.js';
import { ConflictError } from '../src/utils/http-error.js';

// DB 없이 계정 삭제 규칙을 확인하려고 저장소 · 트랜잭션 · 범위 계산을 가짜로 바꿔요.
const fakeUsers = vi.hoisted(() => ({
  findByIdIncludingDeletedForUpdate: vi.fn(),
  anonymizeAndDelete: vi.fn(),
}));
const fakeTokens = vi.hoisted(() => ({ revokeActiveByUserId: vi.fn() }));
const fakePushTokens = vi.hoisted(() => ({ deleteByUserId: vi.fn() }));
const fakeCharges = vi.hoisted(() => ({ findOpenByUserId: vi.fn() }));
const fakeAdminAccounts = vi.hoisted(() => ({ disableClassLeaderByUserId: vi.fn() }));
const fakeMembers = vi.hoisted(() => ({ clearClassLeader: vi.fn() }));
const fakeCashiers = vi.hoisted(() => ({ deleteByUserId: vi.fn() }));
const fakeAuditLogs = vi.hoisted(() => ({ insertAuditLog: vi.fn() }));
const fakeScope = vi.hoisted(() => ({ computeAppScope: vi.fn() }));
const fakeAppUser = vi.hoisted(() => ({ buildAppUser: vi.fn() }));
const fakeTransaction = vi.hoisted(() => ({ withTransaction: vi.fn() }));

vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/refresh-token.repository.js', () => fakeTokens);
vi.mock('../src/repositories/push-token.repository.js', () => fakePushTokens);
vi.mock('../src/repositories/charge-request.repository.js', () => fakeCharges);
vi.mock('../src/repositories/admin-account.repository.js', () => fakeAdminAccounts);
vi.mock('../src/repositories/school-member.repository.js', () => fakeMembers);
vi.mock('../src/repositories/booth-cashier.repository.js', () => fakeCashiers);
vi.mock('../src/repositories/audit-log.repository.js', () => fakeAuditLogs);
vi.mock('../src/services/app-scope.service.js', () => fakeScope);
vi.mock('../src/services/app-user.service.js', () => fakeAppUser);
vi.mock('../src/db/transaction.js', () => fakeTransaction);

const connection = { marker: 'connection' };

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
    creditBalance: 3000,
    lastLoginAt: '2026-10-23T00:00:00.000Z',
    createdAt: '2026-10-20T01:30:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function scope(overrides: Partial<AppScope> = {}): AppScope {
  return {
    role: 'student',
    accountType: 'student',
    schoolMemberId: 7,
    classId: 8,
    teacherClassIds: [],
    operatingBooths: [],
    ...overrides,
  };
}

/** 409(ConflictError)로 끝나는지 확인하고 그 에러를 돌려줘요. (성공하면 테스트가 실패해요) */
async function expectConflict(promise: Promise<unknown>): Promise<ConflictError> {
  const error: unknown = await promise.then(
    () => new Error('409 가 나야 하는데 성공했어요.'),
    (reason: unknown) => reason,
  );

  expect(error).toBeInstanceOf(ConflictError);
  return error as ConflictError;
}

function appUser(overrides: Partial<AppUser> = {}): AppUser {
  return {
    id: 1042,
    name: '이재원',
    email: 'jaewon@sdh.hs.kr',
    provider: 'google',
    accountType: 'student',
    schoolAccount: true,
    studentNo: '2205',
    depositCode: '2205',
    class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
    role: 'student',
    teacherClasses: [],
    assigned: true,
    verified: true,
    verifiedAt: '2026-10-20T01:30:00.000Z',
    operatingBooths: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();

  fakeTransaction.withTransaction.mockImplementation(
    (fn: (connection: unknown) => Promise<unknown>) => fn(connection),
  );
  fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(user());
  fakeUsers.anonymizeAndDelete.mockResolvedValue('2026-10-24T06:10:00.000Z');
  fakeCharges.findOpenByUserId.mockResolvedValue(null);
  fakeAdminAccounts.disableClassLeaderByUserId.mockResolvedValue(undefined);
  fakeMembers.clearClassLeader.mockResolvedValue(undefined);
  fakeCashiers.deleteByUserId.mockResolvedValue(undefined);
  fakeScope.computeAppScope.mockResolvedValue(scope());
  fakeAppUser.buildAppUser.mockResolvedValue(appUser());
});

describe('getMe', () => {
  it('로그인 응답과 같은 모양의 회원 정보를 만든다', async () => {
    const result = await getMe(user());

    expect(result).toEqual(appUser());
    expect(fakeAppUser.buildAppUser).toHaveBeenCalledWith(expect.objectContaining({ id: 1042 }));
  });
});

describe('deleteMe', () => {
  it('탈퇴 처리하고, 남은 로그인 수단을 끊고, 관리 기록을 같은 트랜잭션에 남긴다', async () => {
    fakeScope.computeAppScope.mockResolvedValue(scope({ role: 'student' }));

    const result = await deleteMe({
      user: user(),
      reason: '졸업',
      requestId: 'req-1',
    });

    expect(result).toEqual({
      deletedAt: '2026-10-24T06:10:00.000Z',
      forfeitedCredit: 3000,
    });

    // 잠근 회원 행으로 확인하고, 개인 정보를 지우고, 크레딧은 그대로 둬요.
    expect(fakeUsers.findByIdIncludingDeletedForUpdate).toHaveBeenCalledWith(1042, connection);
    expect(fakeUsers.anonymizeAndDelete).toHaveBeenCalledWith(1042, connection);

    // 남은 Refresh 토큰 · 푸시 기기 등록을 정리해요.
    expect(fakeTokens.revokeActiveByUserId).toHaveBeenCalledWith(
      1042,
      'account_deleted',
      connection,
    );
    expect(fakePushTokens.deleteByUserId).toHaveBeenCalledWith(1042, connection);

    // 관리 기록: 누가(user) · 무엇을(user.delete) · 전후 값 · 사유 · 요청 ID
    expect(fakeAuditLogs.insertAuditLog).toHaveBeenCalledWith(
      connection,
      expect.objectContaining({
        actor: { type: 'user', userId: 1042, role: 'student' },
        action: 'user.delete',
        target: { type: 'users', id: 1042 },
        before: {
          name: '이재원',
          email: 'jaewon@sdh.hs.kr',
          depositCode: '2205',
          schoolMemberId: 7,
          verifiedAt: '2026-10-20T01:30:00.000Z',
          creditBalance: 3000,
        },
        after: {
          deletedAt: '2026-10-24T06:10:00.000Z',
          forfeitedCredit: 3000,
          anonymized: true,
        },
        reason: '졸업',
        requestId: 'req-1',
      }),
    );
  });

  it('남은 크레딧이 없으면 forfeitedCredit 은 0 이다', async () => {
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(user({ creditBalance: 0 }));

    const result = await deleteMe({ user: user() });

    expect(result.forfeitedCredit).toBe(0);

    const [, input] = fakeAuditLogs.insertAuditLog.mock.calls[0] as [unknown, AuditLogInput];
    expect(input.after).toMatchObject({ forfeitedCredit: 0 });
  });

  it('이미 탈퇴한 계정이면 409 CONFLICT 이고 아무것도 지우지 않는다', async () => {
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(
      user({ deletedAt: '2026-10-24T06:10:00.000Z' }),
    );

    await expect(deleteMe({ user: user() })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(fakeUsers.anonymizeAndDelete).not.toHaveBeenCalled();
    expect(fakeAuditLogs.insertAuditLog).not.toHaveBeenCalled();
  });

  it('잠근 회원 행이 없으면 409 CONFLICT', async () => {
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(null);

    await expect(deleteMe({ user: user() })).rejects.toBeInstanceOf(ConflictError);
    expect(fakeUsers.anonymizeAndDelete).not.toHaveBeenCalled();
  });

  it('처리 중인 충전 요청이 있으면 409 CONFLICT', async () => {
    fakeCharges.findOpenByUserId.mockResolvedValue({ id: 512, status: 'pending' });

    const error = await expectConflict(deleteMe({ user: user() }));
    expect(error.message).toContain('충전 요청');

    expect(fakeUsers.anonymizeAndDelete).not.toHaveBeenCalled();
    expect(fakeTokens.revokeActiveByUserId).not.toHaveBeenCalled();
  });

  it('반장 · 캐셔 · 백오피스 권한은 막지 않고 같은 트랜잭션에서 끈다 (ERD 규칙 43)', async () => {
    fakeScope.computeAppScope.mockResolvedValue(
      scope({
        role: 'class_leader',
        operatingBooths: [{ boothId: 23, role: 'class_leader' }],
      }),
    );

    const result = await deleteMe({ user: user() });

    expect(result.forfeitedCredit).toBe(3000);

    // 부스 · 백오피스 때문에 409 를 내지 않고, 권한을 끈 뒤 탈퇴해요.
    expect(fakeMembers.clearClassLeader).toHaveBeenCalledWith(7, connection);
    expect(fakeAdminAccounts.disableClassLeaderByUserId).toHaveBeenCalledWith(1042, connection);
    expect(fakeCashiers.deleteByUserId).toHaveBeenCalledWith(1042, connection);
    expect(fakeUsers.anonymizeAndDelete).toHaveBeenCalledWith(1042, connection);
  });

  it('명부에 연결되지 않은 회원이면 구성원 반장 표시는 건드리지 않는다', async () => {
    fakeUsers.findByIdIncludingDeletedForUpdate.mockResolvedValue(user({ schoolMemberId: null }));

    await deleteMe({ user: user() });

    expect(fakeMembers.clearClassLeader).not.toHaveBeenCalled();
    expect(fakeCashiers.deleteByUserId).toHaveBeenCalledWith(1042, connection);
  });

  it('탈퇴 처리 중 행이 사라졌으면(경합) 409 CONFLICT 이고 로그인 수단을 끊지 않는다', async () => {
    fakeUsers.anonymizeAndDelete.mockResolvedValue(null);

    await expect(deleteMe({ user: user() })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });

    expect(fakeTokens.revokeActiveByUserId).not.toHaveBeenCalled();
    expect(fakePushTokens.deleteByUserId).not.toHaveBeenCalled();
    expect(fakeAuditLogs.insertAuditLog).not.toHaveBeenCalled();
  });
});
