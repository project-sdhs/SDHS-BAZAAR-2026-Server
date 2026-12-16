import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { AdminRole } from '../models/admin-account.model.js';

/**
 * SRV-43: 관리자 계정 저장소 (목록 · 추가 · 수정 · 삭제).
 *
 * - 로그인(SRV-33)이 쓰는 `admin-account.repository.ts` 는 그대로 두고, 계정 관리에 필요한
 *   조회 · 쓰기만 여기에 모았어요.
 * - 담당 범위 매핑(`admin_account_booths` · `admin_account_classes`)은 **집합을 통째로 교체**해요.
 *   빠진 행은 soft delete 하고 새 행만 INSERT 해요. (ERD 주석 · 서버 규칙 45)
 * - 이메일 중복 · 마지막 관리자 확인은 "설정 행을 먼저 잠그고" 같은 트랜잭션에서 봐요. (서버 규칙 2)
 */

export interface AdminAccountRow {
  id: number;
  email: string;
  name: string | null;
  role: AdminRole;
  scopeAll: boolean;
  canReviewPayments: boolean;
  canReviewCharges: boolean;
  userId: number | null;
  disabledAt: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

interface AdminAccountDbRow extends RowDataPacket {
  id: number;
  email: string;
  name: string | null;
  role: AdminRole;
  scope_all: number;
  can_review_payments: number;
  can_review_charges: number;
  user_id: number | null;
  disabled_at: Date | null;
  created_at: Date;
  last_login_at: Date | null;
}

interface BoothMapperRow extends RowDataPacket {
  admin_id: number;
  booth_id: number;
}

interface IdRow extends RowDataPacket {
  id: number;
}

function toAdminAccountRow(row: AdminAccountDbRow): AdminAccountRow {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    scopeAll: row.scope_all === 1,
    canReviewPayments: row.can_review_payments === 1,
    canReviewCharges: row.can_review_charges === 1,
    userId: row.user_id,
    disabledAt: row.disabled_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
  };
}

const SELECT_ADMIN = `SELECT id, email, name, role, scope_all, can_review_payments, can_review_charges,
                             user_id, disabled_at, created_at, last_login_at
                      FROM admin_accounts`;

/** 살아 있는 관리자 계정 전체 (id 순). 로그인 기록 시각까지 함께 읽어요. */
export async function findAllAdmins(): Promise<AdminAccountRow[]> {
  const [rows] = await getPool().query<AdminAccountDbRow[]>(
    `${SELECT_ADMIN}
     WHERE deleted_at IS NULL
     ORDER BY id`,
  );

  return rows.map(toAdminAccountRow);
}

/** 관리자별 담당 부스 id (살아 있는 매핑만). 계정이 없으면 빈 배열이에요. */
export async function findBoothIdsByAdminIds(
  adminIds: readonly number[],
): Promise<Map<number, number[]>> {
  const result = new Map<number, number[]>();

  if (adminIds.length === 0) {
    return result;
  }

  const [rows] = await getPool().query<BoothMapperRow[]>(
    `SELECT admin_id, booth_id
     FROM admin_account_booths
     WHERE deleted_at IS NULL
     ORDER BY admin_id, booth_id`,
  );

  for (const row of rows) {
    const current = result.get(row.admin_id) ?? [];
    current.push(row.booth_id);
    result.set(row.admin_id, current);
  }

  return result;
}

/** 살아 있는 관리자 계정 한 건. 없거나 삭제됐으면 null 이에요. */
export async function findAdminById(
  id: number,
  connection?: PoolConnection,
): Promise<AdminAccountRow | null> {
  const executor = connection ?? getPool();
  const [rows] = await executor.query<AdminAccountDbRow[]>(
    `${SELECT_ADMIN}
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1
     ${connection ? 'FOR UPDATE' : ''}`,
    [id],
  );

  return rows[0] ? toAdminAccountRow(rows[0]) : null;
}

/** 이 이메일을 쓰는 살아 있는 계정. `excludeId` 는 빼고 봐요. (PATCH 자기 자신) */
export async function findAdminIdByEmail(
  email: string,
  excludeId: number | null = null,
): Promise<number | null> {
  const [rows] = await getPool().execute<IdRow[]>(
    `SELECT id
     FROM admin_accounts
     WHERE email = ?
       AND deleted_at IS NULL
       ${excludeId === null ? '' : 'AND id <> ?'}
     LIMIT 1`,
    excludeId === null ? [email] : [email, excludeId],
  );

  return rows[0]?.id ?? null;
}

/** 이 앱 회원과 연결된 살아 있는 백오피스 계정. (사용자당 하나 — 서버 규칙 45) */
export async function findAdminIdByUserId(
  userId: number,
  excludeId: number | null = null,
): Promise<number | null> {
  const [rows] = await getPool().execute<IdRow[]>(
    `SELECT id
     FROM admin_accounts
     WHERE user_id = ?
       AND deleted_at IS NULL
       ${excludeId === null ? '' : 'AND id <> ?'}
     LIMIT 1`,
    excludeId === null ? [userId] : [userId, excludeId],
  );

  return rows[0]?.id ?? null;
}

/** 살아 있는 앱 회원 id 인지. (반장 계정 연결 확인) */
export async function countAliveUsers(userIds: readonly number[]): Promise<number> {
  if (userIds.length === 0) {
    return 0;
  }

  const [rows] = await getPool().query<RowDataPacket[]>(
    `SELECT id FROM users
     WHERE deleted_at IS NULL
       AND id IN (${userIds.map(() => '?').join(', ')})`,
    [...userIds],
  );

  return rows.length;
}

/** 살아 있는 부스 id 인지. (담당 부스 확인) */
export async function countAliveBooths(boothIds: readonly number[]): Promise<number> {
  if (boothIds.length === 0) {
    return 0;
  }

  const [rows] = await getPool().query<RowDataPacket[]>(
    `SELECT id FROM booths
     WHERE deleted_at IS NULL
       AND id IN (${boothIds.map(() => '?').join(', ')})`,
    [...boothIds],
  );

  return rows.length;
}

/**
 * 관리자(role = 'admin') 행을 모두 잠그고 id 를 돌려줘요.
 * 마지막 관리자 보호(check)를 같은 트랜잭션에서 하기 위해서예요. (ERD 주석 · 서버 규칙 45)
 */
export async function lockAdminRoleRows(connection: PoolConnection): Promise<number[]> {
  const [rows] = await connection.query<IdRow[]>(
    `SELECT id
     FROM admin_accounts
     WHERE role = 'admin'
       AND deleted_at IS NULL
     FOR UPDATE`,
  );

  return rows.map((row) => row.id);
}

/** 관리자 계정을 넣어요. (scope_all · 검토 권한은 서비스가 역할에 맞춰 정해요) */
export interface NewAdminAccount {
  email: string;
  name: string | null;
  role: AdminRole;
  scopeAll: boolean;
  canReviewPayments: boolean;
  canReviewCharges: boolean;
  userId: number | null;
}

export async function insertAdmin(
  connection: PoolConnection,
  admin: NewAdminAccount,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO admin_accounts
       (email, name, role, scope_all, can_review_payments, can_review_charges, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      admin.email,
      admin.name,
      admin.role,
      admin.scopeAll,
      admin.canReviewPayments,
      admin.canReviewCharges,
      admin.userId,
    ],
  );

  return result.insertId;
}

/** 계정의 바꿀 칼럼만 UPDATE 해요. */
export interface AdminAccountChanges {
  email?: string;
  name?: string | null;
  role?: AdminRole;
  scopeAll?: boolean;
  canReviewPayments?: boolean;
  canReviewCharges?: boolean;
  userId?: number | null;
}

export async function updateAdmin(
  connection: PoolConnection,
  id: number,
  changes: AdminAccountChanges,
): Promise<void> {
  const columns = Object.keys(changes) as (keyof AdminAccountChanges)[];

  if (columns.length === 0) {
    return;
  }

  const columnNames: Record<keyof AdminAccountChanges, string> = {
    email: 'email',
    name: 'name',
    role: 'role',
    scopeAll: 'scope_all',
    canReviewPayments: 'can_review_payments',
    canReviewCharges: 'can_review_charges',
    userId: 'user_id',
  };

  await connection.execute<ResultSetHeader>(
    `UPDATE admin_accounts
     SET ${columns.map((column) => `${columnNames[column]} = ?`).join(', ')}
     WHERE id = ?`,
    [...columns.map((column) => changes[column] as string | number | null), id],
  );
}

/** 계정을 soft delete 해요. (같은 트랜잭션에서 담당 범위 매핑도 지워요) */
export async function softDeleteAdmin(connection: PoolConnection, id: number): Promise<void> {
  await connection.execute<ResultSetHeader>(
    `UPDATE admin_accounts
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE id = ? AND deleted_at IS NULL`,
    [id],
  );
}

/** 지금 살아 있는 담당 부스 id (id 순). */
export async function findAliveBoothIds(
  connection: PoolConnection,
  adminId: number,
): Promise<number[]> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT booth_id AS id
     FROM admin_account_booths
     WHERE admin_id = ?
       AND deleted_at IS NULL
     ORDER BY booth_id`,
    [adminId],
  );

  return rows.map((row) => row.id);
}

/**
 * 담당 부스 집합을 통째로 교체해요. (빠진 부스는 soft delete, 새 부스만 INSERT)
 *
 * 반장(class_leader) 계정에는 쓰지 않아요. 범위는 앱 반장 지정에서 계산돼요. (서버 규칙 45)
 */
export async function replaceAdminBooths(
  connection: PoolConnection,
  adminId: number,
  boothIds: readonly number[],
): Promise<void> {
  const current = await findAliveBoothIds(connection, adminId);
  const next = new Set(boothIds);
  const removed = current.filter((boothId) => !next.has(boothId));
  const added = boothIds.filter((boothId) => !current.includes(boothId));

  if (removed.length > 0) {
    await connection.execute<ResultSetHeader>(
      `UPDATE admin_account_booths
       SET deleted_at = CURRENT_TIMESTAMP(3)
       WHERE admin_id = ?
         AND deleted_at IS NULL
         AND booth_id IN (${removed.map(() => '?').join(', ')})`,
      [adminId, ...removed],
    );
  }

  for (const boothId of added) {
    await connection.execute<ResultSetHeader>(
      `INSERT INTO admin_account_booths (admin_id, booth_id)
       VALUES (?, ?)`,
      [adminId, boothId],
    );
  }
}

/** 계정을 지울 때 담당 범위 매핑을 모두 soft delete 해요. */
export async function clearAdminScopeMappings(
  connection: PoolConnection,
  adminId: number,
): Promise<void> {
  await connection.execute<ResultSetHeader>(
    `UPDATE admin_account_booths
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE admin_id = ? AND deleted_at IS NULL`,
    [adminId],
  );
  await connection.execute<ResultSetHeader>(
    `UPDATE admin_account_classes
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE admin_id = ? AND deleted_at IS NULL`,
    [adminId],
  );
}
