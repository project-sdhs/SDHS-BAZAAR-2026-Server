import type { PoolConnection } from 'mysql2/promise';

import { logger } from '../config/logger.js';
import { deleteAllAdminSessions } from '../db/admin-session.js';
import { withTransaction } from '../db/transaction.js';
import type { AdminAccount, AdminRole } from '../models/admin-account.model.js';
import { toAdminScopePayload, type AdminScopePayload } from '../models/admin-scope.model.js';
import type {
  AdminAccountList,
  AdminAccountSummary,
  CreateAdminAccountBody,
  UpdateAdminAccountBody,
} from '../models/admin-account-admin.model.js';
import * as adminAccountRepository from '../repositories/admin-account-admin.repository.js';
import * as auditLogRepository from '../repositories/audit-log.repository.js';
import { lockSingleton } from '../repositories/bazaar-settings.repository.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/http-error.js';
import { computeAdminScope } from './admin-scope.service.js';

/**
 * SRV-43: 관리자 계정 관리 (목록 · 추가 · 수정 · 삭제)
 *
 * 지켜야 하는 것 (ERD `admin_accounts` 주석 · 서버 규칙 45)
 * - 이메일은 로그인 키예요. 살아 있는 계정끼리 겹치면 409 CONFLICT 예요.
 * - 관리자(role = 'admin') · 선생님(role = 'teacher')은 담당 범위가 항상 전체이고
 *   결제 · 입금 검토 권한도 항상 있어요. (SRV-10) API 문서대로 `false` 가 와도 400 으로 막지 않고
 *   역할에 맞게 `true` 로 정규화해 저장 · 응답해요. (입력 거절과 실제 권한 유지는 별개예요)
 * - 반장(class_leader) 계정은 **이 API 에서 만들거나 역할을 바꾸지 않아요.**
 *   반장 계정은 반장 지정(SRV-38) 트랜잭션에서만 만들어요. (ERD 규칙 31 · 45, WEB-32)
 * - 앱 회원 연결(userId)은 역할과 상관없이 **사용자당 살아 있는 계정 하나**예요. (ERD 규칙 45)
 *   그래서 회원 생존 · 중복 검사는 설정 행을 잠근 뒤 같은 트랜잭션에서 해요. (서버 규칙 2)
 * - 마지막 관리자는 지울 수도, 관리자에서 내릴 수도 없어요. (409 CONFLICT)
 * - 자기 계정은 지울 수 없어요. (409 CONFLICT — 스스로 잠기지 않게)
 * - 쓰기는 설정 행을 먼저 잠그고 같은 트랜잭션에서 확인 · 저장 · 관리 기록을 해요. (서버 규칙 1 · 2 · 14)
 * - 관리 기록의 before 에는 **바꾸기 전에 읽은** 담당 부스 목록을 남겨요. (ERD 규칙 9 — 변경 전 값을 복구할 수 있게)
 * - 응답의 `scope` 는 `GET /admin/me` 와 같은 **실제 계산한 권한**이에요. (저장된 지정값이 아니에요)
 * - 계정을 지우면 담당 범위 매핑도 함께 soft delete 하고, 그 계정의 백오피스 세션도 지워요.
 *   세션 정리가 실패해도 이미 커밋한 삭제 결과(204)는 바꾸지 않아요.
 */

/** 관리자 계정을 바꾸는 사람 (백오피스 세션의 계정) */
type Operator = Pick<AdminAccount, 'id' | 'email' | 'name' | 'role'>;

export interface AdminAccountInput {
  /** 세션으로 확인한 관리자 계정 (res.locals.admin.account) */
  operator: Operator;
  /** 요청 ID (req.id) — 관리 기록과 서버 로그를 연결해요 */
  requestId?: string | undefined;
}

/**
 * 응답의 `scope`. `GET /admin/me` 와 같은 계산(`computeAdminScope`)을 써요.
 *
 * 관리자 · 선생님은 범위가 항상 전체라 `all: true` · `boothIds: []` 이고, 반장은 반장 플래그에서
 * 계산한 담당 반 · 부스가 나와요. 그래서 목록 · 추가 · 수정 응답의 `scope` 가 그 계정의 실제 권한이에요.
 */
async function scopeOf(row: adminAccountRepository.AdminAccountRow): Promise<AdminScopePayload> {
  return toAdminScopePayload(await computeAdminScope(row));
}

/** 응답의 계정 한 건 (API 문서 `Admin`) — `scope` 는 실제 계산한 권한이에요. */
async function toSummary(
  row: adminAccountRepository.AdminAccountRow,
): Promise<AdminAccountSummary> {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    scope: await scopeOf(row),
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
  };
}

/**
 * 관리 기록에 남기는 계정 모양.
 *
 * 응답의 `scope` 는 실제 권한이지만, 관리 기록은 **그때 저장된 담당 부스 매핑**을 담아요.
 * 담당 범위를 A → B 로 바꾼 기록의 before 에 A 가 남아야 되돌릴 수 있기 때문이에요. (ERD 규칙 9)
 */
function toAuditSnapshot(
  row: adminAccountRepository.AdminAccountRow,
  storedBoothIds: readonly number[],
): AdminAccountSummary {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    scope: {
      all: row.scopeAll,
      boothIds: [...storedBoothIds],
      canReviewPayments: row.canReviewPayments,
      canReviewCharges: row.canReviewCharges,
    },
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
  };
}

/** GET /admin/admins — 살아 있는 계정 전체 (id 순) */
export async function listAdminAccounts(): Promise<AdminAccountList> {
  const rows = await adminAccountRepository.findAllAdmins();

  return { items: await Promise.all(rows.map((row) => toSummary(row))) };
}

/** 담당 부스 id 가 모두 살아 있는 부스인지 확인해요. 아니면 400 VALIDATION_FAILED */
async function requireAliveBooths(boothIds: readonly number[]): Promise<void> {
  if (boothIds.length === 0) {
    return;
  }

  const found = await adminAccountRepository.countAliveBooths(boothIds);

  if (found !== boothIds.length) {
    throw new BadRequestError({
      fields: { 'scope.boothIds': '없거나 삭제된 부스가 있어요.' },
      message: '담당 부스를 다시 확인해 주세요.',
    });
  }
}

/**
 * 이 API 가 다루는 역할인지 확인해요. (관리자 · 선생님만 — 반장은 SRV-38 반장 지정)
 *
 * 본문(zod)에서 먼저 막지만, 서비스만 직접 부르는 곳이 있어 한 번 더 확인해요.
 */
function requireManagedRole(role: AdminRole): void {
  if (role !== 'admin' && role !== 'teacher') {
    throw new BadRequestError({
      fields: { role: 'role 은 admin · teacher 중 하나예요. 반장 계정은 반장 지정에서 만들어요.' },
      message: '반장 계정은 반장 지정(SRV-38)에서 다뤄 주세요.',
    });
  }
}

/**
 * 앱 회원 연결을 확인해요. (살아 있는 회원 · 사용자당 살아 있는 계정 하나 — ERD 규칙 45)
 *
 * 역할과 상관없이 모든 non-null `userId` 에 적용하고, **반드시 설정 행을 잠근 뒤 같은 트랜잭션에서**
 * 불러요. 그래야 동시에 두 요청이 와도 한 계정만 생겨요.
 */
async function requireLinkableUser(
  connection: PoolConnection,
  userId: number,
  excludeId: number | null,
): Promise<void> {
  if ((await adminAccountRepository.countAliveUsers(connection, [userId])) !== 1) {
    throw new BadRequestError({
      fields: { userId: '없거나 탈퇴한 회원이에요.' },
      message: '연결할 앱 회원을 다시 확인해 주세요.',
    });
  }

  if ((await adminAccountRepository.findAdminIdByUserId(connection, userId, excludeId)) !== null) {
    throw new ConflictError({
      message: '이미 이 회원과 연결된 백오피스 계정이 있어요.',
    });
  }
}

/**
 * POST /admin/admins — 계정 추가
 *
 * 201 로 만든 계정을 돌려줘요. 이메일이 겹치면 409, 본문이 틀리면 400 이에요.
 * 반장(class_leader) 계정은 만들지 않아요. (반장 지정 SRV-38)
 */
export async function createAdminAccount(
  body: CreateAdminAccountBody,
  input: AdminAccountInput,
): Promise<AdminAccountSummary> {
  const scope = body.scope ?? {};

  requireManagedRole(body.role);
  await requireAliveBooths(scope.boothIds ?? []);

  return withTransaction(async (connection) => {
    // 관리자 쓰기는 설정 행을 먼저 잠가요. (서버 규칙 2)
    await lockSingleton(connection);

    // 앱 회원 연결 검사도 같은 트랜잭션 · 잠금 뒤에 해요. (ERD 규칙 45)
    if (body.userId != null) {
      await requireLinkableUser(connection, body.userId, null);
    }

    if ((await adminAccountRepository.findAdminIdByEmail(body.email)) !== null) {
      throw new ConflictError({ message: '이미 쓰고 있는 이메일이에요.' });
    }

    const id = await adminAccountRepository.insertAdmin(connection, {
      email: body.email,
      name: body.name ?? null,
      role: body.role,
      // 관리자 · 선생님은 범위 · 검토 권한이 항상 전체예요. (SRV-10)
      scopeAll: true,
      canReviewPayments: true,
      canReviewCharges: true,
      userId: body.userId ?? null,
    });

    if (scope.boothIds !== undefined) {
      await adminAccountRepository.replaceAdminBooths(connection, id, scope.boothIds);
    }

    const row = await adminAccountRepository.findAdminById(id, connection);
    if (row === null) {
      throw new Error('방금 만든 관리자 계정을 찾지 못했습니다.');
    }

    const created = await toSummary(row);
    const storedBoothIds = await adminAccountRepository.findAliveBoothIds(connection, id);

    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.operator.id, role: input.operator.role },
      action: 'admin_account.create',
      target: { type: 'admin_accounts', id },
      after: toAuditSnapshot(row, storedBoothIds),
      requestId: input.requestId,
    });

    return created;
  });
}

/**
 * 기존 반장 계정에서 이 API 가 바꾸면 안 되는 값을 막아요. (ERD 규칙 31 · 45, WEB-32)
 *
 * 반장은 `user_id` 가 필수이고 담당 범위는 반장 플래그에서 계산해요(저장 부스 매핑을 쓰지 않아요).
 * 그래서 회원 연결(`userId`) · 담당 부스(`scope.boothIds`)는 반장 지정(SRV-38) 트랜잭션만 바꿔요.
 * `role` 을 생략해도 이 경로로 연결이나 범위를 바꿀 수 없어요. 이름만 고치는 정상 수정은
 * 연결 · 권한을 그대로 두고 통과해요.
 */
function requireClassLeaderUntouched(
  before: adminAccountRepository.AdminAccountRow,
  changes: UpdateAdminAccountBody,
): void {
  const fields: Record<string, string> = {};

  if (changes.role !== undefined) {
    fields.role = '반장 계정의 역할은 반장 지정에서 바꿔요.';
  }
  if (changes.userId !== undefined && changes.userId !== before.userId) {
    fields.userId = '반장 계정의 회원 연결은 반장 지정에서 바꿔요.';
  }

  const boothIds = changes.scope?.boothIds;
  if (boothIds !== undefined && boothIds.length > 0) {
    fields['scope.boothIds'] = '반장 계정의 담당 부스는 반장 플래그에서 계산해요.';
  }

  if (Object.keys(fields).length > 0) {
    throw new BadRequestError({
      fields,
      message: '반장 계정은 반장 지정(SRV-38)에서 다뤄 주세요.',
    });
  }
}

/**
 * PATCH /admin/admins/{id} — 계정 수정 (보낸 값만)
 *
 * 마지막 관리자를 관리자에서 내리면 409 CONFLICT, 반장 역할로 바꾸려 하면 400 이에요.
 */
export async function updateAdminAccount(
  id: number,
  body: UpdateAdminAccountBody,
  input: AdminAccountInput,
): Promise<AdminAccountSummary> {
  const changes = body;
  const scope = changes.scope ?? {};

  if (changes.role !== undefined) {
    requireManagedRole(changes.role);
  }
  await requireAliveBooths(scope.boothIds ?? []);

  return withTransaction(async (connection) => {
    await lockSingleton(connection);
    const adminIds = await adminAccountRepository.lockAdminRoleRows(connection);
    const before = await adminAccountRepository.findAdminById(id, connection);

    if (before === null) {
      throw new NotFoundError({ message: '관리자 계정을 찾을 수 없어요.' });
    }

    // 바꾸기 전의 담당 부스를 먼저 읽어 둬요. (관리 기록 before — ERD 규칙 9)
    const beforeBoothIds = await adminAccountRepository.findAliveBoothIds(connection, id);

    const role = changes.role ?? before.role;

    // 기존 반장 계정의 역할 · 회원 연결 · 담당 범위는 반장 지정(SRV-38) 흐름이 관리해요.
    // 역할을 생략해도 다른 경로로 연결이나 범위를 바꿀 수 없게, 보낸 값이 바뀌는지로 막아요.
    // (역할 자체를 class_leader 로 보내는 것은 본문 검사에서 400 으로 막아요)
    if (before.role === 'class_leader') {
      requireClassLeaderUntouched(before, changes);
    }

    // 마지막 관리자는 관리자에서 내릴 수 없어요.
    if (before.role === 'admin' && role !== 'admin' && adminIds.length <= 1) {
      throw new ConflictError({ message: '마지막 관리자는 관리자 역할을 바꿀 수 없어요.' });
    }

    if (changes.email !== undefined && changes.email !== before.email) {
      if ((await adminAccountRepository.findAdminIdByEmail(changes.email, id)) !== null) {
        throw new ConflictError({ message: '이미 쓰고 있는 이메일이에요.' });
      }
    }

    const userId = changes.userId === undefined ? before.userId : changes.userId;

    // 앱 회원 연결 검사는 역할과 상관없이 설정 행 잠금 뒤 같은 트랜잭션에서 해요. (ERD 규칙 45)
    if (userId != null && changes.userId !== undefined) {
      await requireLinkableUser(connection, userId, id);
    }

    await adminAccountRepository.updateAdmin(connection, id, {
      ...(changes.email === undefined ? {} : { email: changes.email }),
      ...(changes.name === undefined ? {} : { name: changes.name }),
      ...(changes.role === undefined ? {} : { role }),
      // 관리자 · 선생님은 범위 · 검토 권한이 항상 전체예요. (SRV-10)
      ...(role === 'class_leader'
        ? {}
        : { scopeAll: true, canReviewPayments: true, canReviewCharges: true }),
      ...(changes.userId === undefined ? {} : { userId: changes.userId }),
    });

    if (scope.boothIds !== undefined) {
      await adminAccountRepository.replaceAdminBooths(connection, id, scope.boothIds);
    }

    const row = await adminAccountRepository.findAdminById(id, connection);
    if (row === null) {
      throw new Error('방금 고친 관리자 계정을 찾지 못했습니다.');
    }

    const afterBoothIds = await adminAccountRepository.findAliveBoothIds(connection, id);
    const after = await toSummary(row);

    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.operator.id, role: input.operator.role },
      action: 'admin_account.update',
      target: { type: 'admin_accounts', id },
      // before 는 바꾸기 전에 읽은 매핑, after 는 바꾼 뒤 매핑이에요. (ERD 규칙 9)
      before: toAuditSnapshot(before, beforeBoothIds),
      after: toAuditSnapshot(row, afterBoothIds),
      requestId: input.requestId,
    });

    return after;
  });
}

/**
 * 커밋이 끝난 삭제 뒤 그 계정의 백오피스 세션을 지워요.
 *
 * 삭제는 이미 커밋됐으니 세션 정리가 실패해도 204 를 그대로 돌려줘요. (재시도하면 그때는 계정이
 * 없어서 결과가 달라져요) 지운 계정은 기존 인증 미들웨어가 DB 에서 다시 확인해 막아 주고,
 * 세션 정리 실패는 서버 로그에 남기고 한 번 더 시도해요.
 */
async function clearAdminSessionsAfterDelete(
  adminId: number,
  requestId: string | undefined,
): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await deleteAllAdminSessions(adminId);
      return;
    } catch (error) {
      logger.error(
        { err: error, adminId, requestId, attempt },
        attempt === 1
          ? '관리자 계정 삭제 뒤 세션 정리에 실패해 다시 시도해요'
          : '관리자 계정 삭제 뒤 세션 정리에 실패했어요 (삭제는 이미 완료)',
      );
    }
  }
}

/**
 * DELETE /admin/admins/{id} — 계정 삭제 (soft delete)
 *
 * 204 로 본문 없이 끝나요. 마지막 관리자 · 자기 계정은 409 CONFLICT 예요.
 */
export async function deleteAdminAccount(id: number, input: AdminAccountInput): Promise<void> {
  await withTransaction(async (connection) => {
    await lockSingleton(connection);
    const adminIds = await adminAccountRepository.lockAdminRoleRows(connection);
    const before = await adminAccountRepository.findAdminById(id, connection);

    if (before === null) {
      throw new NotFoundError({ message: '관리자 계정을 찾을 수 없어요.' });
    }

    if (before.id === input.operator.id) {
      throw new ConflictError({ message: '자기 계정은 삭제할 수 없어요.' });
    }

    if (before.role === 'admin' && adminIds.length <= 1) {
      throw new ConflictError({ message: '마지막 관리자는 삭제할 수 없어요.' });
    }

    // 지우기 전의 담당 부스를 먼저 읽어 둬요. (관리 기록 before — ERD 규칙 9)
    const beforeBoothIds = await adminAccountRepository.findAliveBoothIds(connection, id);

    await adminAccountRepository.softDeleteAdmin(connection, id);
    await adminAccountRepository.clearAdminScopeMappings(connection, id);

    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.operator.id, role: input.operator.role },
      action: 'admin_account.delete',
      target: { type: 'admin_accounts', id },
      before: toAuditSnapshot(before, beforeBoothIds),
      requestId: input.requestId,
    });
  });

  // 커밋이 끝난 뒤 그 계정의 백오피스 세션을 지워요. (지운 계정으로 계속 쓰지 못하게)
  // 세션 정리 실패는 이미 완료된 삭제(204)를 500 으로 바꾸지 않아요.
  await clearAdminSessionsAfterDelete(id, input.requestId);
}
