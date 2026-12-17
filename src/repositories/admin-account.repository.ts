import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { AdminAccount, AdminRole } from '../models/admin-account.model.js';

interface AdminAccountRow extends RowDataPacket {
  id: number;
  email: string;
  name: string | null;
  role: AdminRole;
  scope_all: number;
  can_review_payments: number;
  can_review_charges: number;
  user_id: number | null;
  disabled_at: Date | null;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

function toAdminAccount(row: AdminAccountRow): AdminAccount {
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
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

// 사용 중인 관리자 계정 전체 조회
export async function findAll(): Promise<AdminAccount[]> {
  const [rows] = await getPool().execute<AdminAccountRow[]>(
    `SELECT *
     FROM admin_accounts
     WHERE deleted_at IS NULL
     ORDER BY id`,
  );

  return rows.map(toAdminAccount);
}

// ID로 관리자 계정 조회
export async function findById(id: number): Promise<AdminAccount | null> {
  const [rows] = await getPool().execute<AdminAccountRow[]>(
    `SELECT *
     FROM admin_accounts
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [id],
  );

  return rows.length > 0 ? toAdminAccount(rows[0]) : null;
}

// 이메일로 관리자 계정 조회
export async function findByEmail(email: string): Promise<AdminAccount | null> {
  const [rows] = await getPool().execute<AdminAccountRow[]>(
    `SELECT *
     FROM admin_accounts
     WHERE email = ?
       AND deleted_at IS NULL
     ORDER BY disabled_at IS NULL DESC, id DESC
     LIMIT 1`,
    [email.toLowerCase()],
  );

  return rows.length > 0 ? toAdminAccount(rows[0]) : null;
}

/** 백오피스 로그인한 시각을 남겨요. (SRV-33 · 로그인 기록은 Redis 세션과 따로 DB 에 남겨요) */
export async function updateLastLogin(id: number): Promise<void> {
  await getPool().execute(
    `UPDATE admin_accounts
     SET last_login_at = CURRENT_TIMESTAMP(3)
     WHERE id = ? AND deleted_at IS NULL`,
    [id],
  );
}

/**
 * 이 앱 회원과 연결된 반장 웹 계정을 꺼요. (SRV-19 계정 삭제)
 *
 * 반장의 웹 계정은 앱 회원(users)과 연결돼 있어요. (DB-07) 앱 계정을 지우면 웹 로그인이
 * 가리킬 회원이 없어지므로 탈퇴와 같은 트랜잭션에서 disabled_at 을 채워요. (행을 지우지 않음)
 * 선생님 계정은 앱 계정 삭제로 끄지 않아요. (끄는 건 class_leader 계정만)
 *
 * connection 을 넘기면 그 트랜잭션에서 실행해요.
 */
export async function disableClassLeaderByUserId(
  userId: number,
  connection?: PoolConnection,
): Promise<void> {
  const executor = connection ?? getPool();

  await executor.execute(
    `UPDATE admin_accounts
     SET disabled_at = CURRENT_TIMESTAMP(3)
     WHERE user_id = ?
       AND role = 'class_leader'
       AND disabled_at IS NULL
       AND deleted_at IS NULL`,
    [userId],
  );
}
