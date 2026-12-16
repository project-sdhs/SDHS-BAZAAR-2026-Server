import { withTransaction } from '../db/transaction.js';
import { deleteAllAdminSessions } from '../db/admin-session.js';
import type { AdminAccount, AdminRole } from '../models/admin-account.model.js';
import type { AdminScopePayload } from '../models/admin-scope.model.js';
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

/**
 * SRV-43: 관리자 계정 관리 (목록 · 추가 · 수정 · 삭제)
 *
 * 지켜야 하는 것 (ERD `admin_accounts` 주석 · 서버 규칙 45)
 * - 이메일은 로그인 키예요. 살아 있는 계정끼리 겹치면 409 CONFLICT 예요.
 * - 관리자(role = 'admin')는 담당 범위가 항상 전체이고 결제 · 입금 검토 권한도 항상 있어요.
 * - 반장(class_leader) 계정은 앱 회원(userId)이 필수예요. 담당 범위는 저장하지 않고
 *   그 회원의 반장 지정에서 계산해요. 그래서 담당 부스를 지정하면 400 이에요.
 * - 마지막 관리자는 지울 수도, 관리자에서 내릴 수도 없어요. (409 CONFLICT)
 * - 자기 계정은 지울 수 없어요. (409 CONFLICT — 스스로 잠기지 않게)
 * - 쓰기는 설정 행을 먼저 잠그고 같은 트랜잭션에서 확인 · 저장 · 관리 기록을 해요. (서버 규칙 1 · 2 · 14)
 * - 계정을 지우면 담당 범위 매핑도 함께 soft delete 하고, 그 계정의 백오피스 세션도 지워요.
 */

/** 관리자 계정을 바꾸는 사람 (백오피스 세션의 계정) */
type Operator = Pick<AdminAccount, 'id' | 'email' | 'name' | 'role'>;

export interface AdminAccountInput {
  /** 세션으로 확인한 관리자 계정 (res.locals.admin.account) */
  operator: Operator;
  /** 요청 ID (req.id) — 관리 기록과 서버 로그를 연결해요 */
  requestId?: string | undefined;
}

/** 관리자(admin) 계정은 범위 · 검토 권한이 항상 전체 · 허용이에요. (서버 규칙 45) */
function scopeOf(
  role: AdminRole,
  row: adminAccountRepository.AdminAccountRow,
  boothIds: number[],
): AdminScopePayload {
  const isAdmin = role === 'admin';

  return {
    all: isAdmin || row.scopeAll,
    // 반장 계정은 담당 부스를 저장하지 않아요. (앱 반장 지정에서 계산)
    boothIds: role === 'class_leader' ? [] : boothIds,
    canReviewPayments: isAdmin || row.canReviewPayments,
    canReviewCharges: isAdmin || row.canReviewCharges,
  };
}

function toSummary(
  row: adminAccountRepository.AdminAccountRow,
  boothIds: number[],
): AdminAccountSummary {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    scope: scopeOf(row.role, row, boothIds),
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
  };
}

/** GET /admin/admins — 살아 있는 계정 전체 (id 순) */
export async function listAdminAccounts(): Promise<AdminAccountList> {
  const rows = await adminAccountRepository.findAllAdmins();
  const boothIdsByAdmin = await adminAccountRepository.findBoothIdsByAdminIds(
    rows.map((row) => row.id),
  );

  return { items: rows.map((row) => toSummary(row, boothIdsByAdmin.get(row.id) ?? [])) };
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

/** 반장 계정의 앱 회원 연결을 확인해요. (살아 있는 회원 · 사용자당 계정 하나) */
async function requireLeaderUser(userId: number, excludeId: number | null): Promise<void> {
  if ((await adminAccountRepository.countAliveUsers([userId])) !== 1) {
    throw new BadRequestError({
      fields: { userId: '없거나 탈퇴한 회원이에요.' },
      message: '연결할 앱 회원을 다시 확인해 주세요.',
    });
  }

  if ((await adminAccountRepository.findAdminIdByUserId(userId, excludeId)) !== null) {
    throw new ConflictError({
      message: '이미 이 회원과 연결된 백오피스 계정이 있어요.',
    });
  }
}

/**
 * POST /admin/admins — 계정 추가
 *
 * 201 로 만든 계정을 돌려줘요. 이메일이 겹치면 409, 본문이 틀리면 400 이에요.
 */
export async function createAdminAccount(
  body: CreateAdminAccountBody,
  input: AdminAccountInput,
): Promise<AdminAccountSummary> {
  const role = body.role;
  const scope = body.scope ?? {};

  // 반장 계정은 앱 회원이 필수예요. (스키마에서도 막지만, 서비스만 쓰는 곳을 위해 한 번 더)
  if (role === 'class_leader' && body.userId == null) {
    throw new BadRequestError({
      fields: { userId: '반장 계정은 앱 회원(userId)을 연결해야 해요.' },
    });
  }

  // 반장 계정은 담당 범위를 저장하지 않아요. (앱 반장 지정에서 계산 — 서버 규칙 45)
  if (role === 'class_leader' && scope.boothIds !== undefined) {
    throw new BadRequestError({
      fields: { 'scope.boothIds': '반장 계정은 담당 부스를 지정하지 않아요.' },
    });
  }

  await requireAliveBooths(scope.boothIds ?? []);

  if (role === 'class_leader' && body.userId != null) {
    await requireLeaderUser(body.userId, null);
  }

  return withTransaction(async (connection) => {
    // 관리자 쓰기는 설정 행을 먼저 잠가요. (서버 규칙 2)
    await lockSingleton(connection);

    if ((await adminAccountRepository.findAdminIdByEmail(body.email)) !== null) {
      throw new ConflictError({ message: '이미 쓰고 있는 이메일이에요.' });
    }

    const id = await adminAccountRepository.insertAdmin(connection, {
      email: body.email,
      name: body.name ?? null,
      role,
      scopeAll: role === 'admin' || scope.all === true,
      canReviewPayments: role === 'admin' || scope.canReviewPayments === true,
      canReviewCharges: role === 'admin' || scope.canReviewCharges === true,
      userId: body.userId ?? null,
    });

    if (role !== 'class_leader' && scope.boothIds !== undefined) {
      await adminAccountRepository.replaceAdminBooths(connection, id, scope.boothIds);
    }

    const row = await adminAccountRepository.findAdminById(id, connection);
    if (row === null) {
      throw new Error('방금 만든 관리자 계정을 찾지 못했습니다.');
    }

    const boothIds = await adminAccountRepository.findAliveBoothIds(connection, id);
    const created = toSummary(row, boothIds);

    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.operator.id, role: input.operator.role },
      action: 'admin_account.create',
      target: { type: 'admin_accounts', id },
      after: created,
      requestId: input.requestId,
    });

    return created;
  });
}

/**
 * PATCH /admin/admins/{id} — 계정 수정 (보낸 값만)
 *
 * 마지막 관리자를 관리자에서 내리면 409 CONFLICT 예요.
 */
export async function updateAdminAccount(
  id: number,
  body: UpdateAdminAccountBody,
  input: AdminAccountInput,
): Promise<AdminAccountSummary> {
  const changes = body;

  return withTransaction(async (connection) => {
    await lockSingleton(connection);
    const adminIds = await adminAccountRepository.lockAdminRoleRows(connection);
    const before = await adminAccountRepository.findAdminById(id, connection);

    if (before === null) {
      throw new NotFoundError({ message: '관리자 계정을 찾을 수 없어요.' });
    }

    const role = changes.role ?? before.role;

    // 마지막 관리자는 관리자에서 내릴 수 없어요.
    if (before.role === 'admin' && role !== 'admin' && adminIds.length <= 1) {
      throw new ConflictError({ message: '마지막 관리자는 관리자 역할을 바꿀 수 없어요.' });
    }

    if (changes.email !== undefined && changes.email !== before.email) {
      if ((await adminAccountRepository.findAdminIdByEmail(changes.email, id)) !== null) {
        throw new ConflictError({ message: '이미 쓰고 있는 이메일이에요.' });
      }
    }

    const scope = changes.scope ?? {};

    if (role === 'class_leader' && scope.boothIds !== undefined) {
      throw new BadRequestError({
        fields: { 'scope.boothIds': '반장 계정은 담당 부스를 지정하지 않아요.' },
      });
    }

    await requireAliveBooths(scope.boothIds ?? []);

    if (changes.userId != null) {
      await requireLeaderUser(changes.userId, id);
    }

    const userId = changes.userId === undefined ? before.userId : changes.userId;

    if (role === 'class_leader' && userId == null) {
      throw new BadRequestError({
        fields: { userId: '반장 계정은 앱 회원(userId)을 연결해야 해요.' },
      });
    }

    const isAdmin = role === 'admin';

    await adminAccountRepository.updateAdmin(connection, id, {
      ...(changes.email === undefined ? {} : { email: changes.email }),
      ...(changes.name === undefined ? {} : { name: changes.name }),
      ...(changes.role === undefined ? {} : { role }),
      ...(scope.all === undefined && !isAdmin ? {} : { scopeAll: isAdmin || scope.all === true }),
      canReviewPayments: isAdmin || (scope.canReviewPayments ?? before.canReviewPayments),
      canReviewCharges: isAdmin || (scope.canReviewCharges ?? before.canReviewCharges),
      ...(changes.userId === undefined ? {} : { userId: changes.userId }),
    });

    if (scope.boothIds !== undefined) {
      await adminAccountRepository.replaceAdminBooths(connection, id, scope.boothIds);
    }

    const row = await adminAccountRepository.findAdminById(id, connection);
    if (row === null) {
      throw new Error('방금 고친 관리자 계정을 찾지 못했습니다.');
    }

    const boothIds = await adminAccountRepository.findAliveBoothIds(connection, id);
    const after = toSummary(row, boothIds);
    const beforeSummary = toSummary(before, boothIds);

    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.operator.id, role: input.operator.role },
      action: 'admin_account.update',
      target: { type: 'admin_accounts', id },
      before: beforeSummary,
      after,
      requestId: input.requestId,
    });

    return after;
  });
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

    await adminAccountRepository.softDeleteAdmin(connection, id);
    await adminAccountRepository.clearAdminScopeMappings(connection, id);

    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.operator.id, role: input.operator.role },
      action: 'admin_account.delete',
      target: { type: 'admin_accounts', id },
      before: toSummary(before, await adminAccountRepository.findAliveBoothIds(connection, id)),
      requestId: input.requestId,
    });
  });

  // 커밋이 끝난 뒤 그 계정의 백오피스 세션을 지워요. (지운 계정으로 계속 쓰지 못하게)
  await deleteAllAdminSessions(id);
}
