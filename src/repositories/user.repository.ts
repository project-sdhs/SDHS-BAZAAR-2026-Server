import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { AuthProvider, User } from '../models/user.model.js';

interface UserRow extends RowDataPacket {
  id: number;
  auth_provider: AuthProvider;
  auth_subject: string;
  email: string | null;
  google_hosted_domain: string | null;
  name: string | null;
  school_member_id: number | null;
  verified_at: Date | null;
  verified_by_user_id: number | null;
  verified_by_admin_id: number | null;
  deposit_code: string | null;
  credit_balance: string | number;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

function toUser(row: UserRow): User {
  const creditBalance = Number(row.credit_balance);

  if (!Number.isSafeInteger(creditBalance)) {
    throw new Error('credit_balance 값이 JavaScript 안전 정수 범위를 초과했습니다.');
  }

  return {
    id: row.id,
    authProvider: row.auth_provider,
    authSubject: row.auth_subject,
    email: row.email,
    googleHostedDomain: row.google_hosted_domain,
    name: row.name,
    schoolMemberId: row.school_member_id,
    verifiedAt: row.verified_at?.toISOString() ?? null,
    verifiedByUserId: row.verified_by_user_id,
    verifiedByAdminId: row.verified_by_admin_id,
    depositCode: row.deposit_code,
    creditBalance,
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

/** 새 회원으로 만들 값 (SRV-18 첫 로그인) */
export interface NewUser {
  authProvider: AuthProvider;
  authSubject: string;
  email: string | null;
  googleHostedDomain: string | null;
  name: string | null;
  schoolMemberId: number | null;
}

export async function findAll(): Promise<User[]> {
  const [rows] = await getPool().execute<UserRow[]>(
    `SELECT *
     FROM users
     WHERE deleted_at IS NULL
     ORDER BY id`,
  );

  return rows.map(toUser);
}

/**
 * id 로 회원 조회. 탈퇴한 회원은 null.
 * connection 을 넘기면 그 트랜잭션에서 실행해요.
 */
export async function findById(id: number, connection?: PoolConnection): Promise<User | null> {
  const executor = connection ?? getPool();

  const [rows] = await executor.execute<UserRow[]>(
    `SELECT *
     FROM users
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [id],
  );

  return rows.length > 0 ? toUser(rows[0]) : null;
}

/**
 * provider · subject 로 살아 있는 회원을 찾아요. (탈퇴한 회원은 null)
 *
 * ERD 규칙 39: 탈퇴한 계정도 "없는 회원"이라, 같은 OAuth 로 다시 오면 새 계정을 만들어요.
 *
 * connection 을 넘기면 같은 트랜잭션에서 실행하고 그 행을 잠가요. (FOR UPDATE)
 */
export async function findByAuth(
  provider: AuthProvider,
  subject: string,
  connection?: PoolConnection,
): Promise<User | null> {
  const executor = connection ?? getPool();

  const [rows] = await executor.execute<UserRow[]>(
    `SELECT *
     FROM users
     WHERE auth_provider = ?
       AND auth_subject = ?
       AND deleted_at IS NULL
     LIMIT 1
     ${connection ? 'FOR UPDATE' : ''}`,
    [provider, subject],
  );

  return rows.length > 0 ? toUser(rows[0]) : null;
}

/**
 * 학교 명부(school_members)에 이미 붙어 있는 살아 있는 회원을 찾아요.
 * 명부 한 줄에 회원이 둘 붙지 않게 로그인에서 확인할 때 써요. (ERD 규칙 37)
 *
 * connection 을 넘기면 같은 트랜잭션에서 실행해요.
 */
export async function findBySchoolMemberId(
  schoolMemberId: number,
  connection?: PoolConnection,
): Promise<User | null> {
  const executor = connection ?? getPool();

  const [rows] = await executor.execute<UserRow[]>(
    `SELECT *
     FROM users
     WHERE school_member_id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [schoolMemberId],
  );

  return rows.length > 0 ? toUser(rows[0]) : null;
}

/** 새 회원을 만들고 id 를 돌려줘요. last_login_at 은 지금 시각으로 넣어요. */
export async function insert(values: NewUser, connection?: PoolConnection): Promise<number> {
  const executor = connection ?? getPool();

  const [result] = await executor.execute<ResultSetHeader>(
    `INSERT INTO users
       (auth_provider, auth_subject, email, google_hosted_domain,
        name, school_member_id, verified_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?, IF(? IS NULL, NULL, CURRENT_TIMESTAMP(3)), CURRENT_TIMESTAMP(3))`,
    [
      values.authProvider,
      values.authSubject,
      values.email,
      values.googleHostedDomain,
      values.name,
      values.schoolMemberId,
      // 명부에 연결한 회원만 "확인된 계정"이라 verified_at 을 지금 시각으로 넣어요.
      values.schoolMemberId,
    ],
  );

  return result.insertId;
}

/** 로그인한 시각을 남겨요. */
export async function updateLastLogin(id: number, connection?: PoolConnection): Promise<void> {
  const executor = connection ?? getPool();

  await executor.execute(
    `UPDATE users
     SET last_login_at = CURRENT_TIMESTAMP(3)
     WHERE id = ? AND deleted_at IS NULL`,
    [id],
  );
}

/**
 * 학교 명부(school_members)에 연결해요.
 * 이미 다른 명부에 연결된 회원은 바꾸지 않아요. (관리자가 바꾼 연결을 로그인으로 덮어쓰지 않게)
 */
export async function linkSchoolMember(
  id: number,
  schoolMemberId: number,
  connection?: PoolConnection,
): Promise<void> {
  const executor = connection ?? getPool();

  await executor.execute(
    `UPDATE users
     SET school_member_id = ?, verified_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?
       AND school_member_id IS NULL
       AND deleted_at IS NULL`,
    [schoolMemberId, id],
  );
}

interface DeletedAtRow extends RowDataPacket {
  deleted_at: Date;
}

/**
 * id 로 회원 행을 잠그고 읽어요. 탈퇴한 회원도 돌려줘요. (SRV-19 계정 삭제)
 *
 * connection 을 넘기면 그 트랜잭션에서 실행하고 그 행을 잠가요. (FOR UPDATE)
 * → 같은 계정으로 탈퇴 요청이 동시에 와도 한 번만 처리되고, 두 번째는 탈퇴한 행을 보고 409 로 끝나요.
 */
export async function findByIdIncludingDeletedForUpdate(
  id: number,
  connection: PoolConnection,
): Promise<User | null> {
  const [rows] = await connection.execute<UserRow[]>(
    `SELECT *
     FROM users
     WHERE id = ?
     LIMIT 1
     FOR UPDATE`,
    [id],
  );

  return rows.length > 0 ? toUser(rows[0]) : null;
}

/**
 * 회원을 탈퇴 처리하고 개인 정보를 지워요. (DB-04 탈퇴 익명화)
 *
 * 남은 크레딧(credit_balance)은 대사 규칙(queries/01)대로 지우지 않아요.
 * "몰수된 크레딧은 원장 항목 없이 credit_balance 에 그대로 남아요" — 잔액을 0 으로 만들면
 * 원장 합계와 어긋나 대사 검사가 실패해요.
 *
 * 돌려주는 값은 탈퇴 시각(ISO 8601). 이미 탈퇴한 회원이면 null 이에요.
 */
export async function anonymizeAndDelete(
  id: number,
  connection: PoolConnection,
): Promise<string | null> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE users
     SET deleted_at = CURRENT_TIMESTAMP(3),
         name = NULL,
         email = NULL,
         google_hosted_domain = NULL,
         school_member_id = NULL,
         verified_at = NULL,
         verified_by_user_id = NULL,
         verified_by_admin_id = NULL,
         deposit_code = NULL,
         last_login_at = NULL
     WHERE id = ?
       AND deleted_at IS NULL`,
    [id],
  );

  if (result.affectedRows === 0) {
    return null;
  }

  const [rows] = await connection.execute<DeletedAtRow[]>(
    `SELECT deleted_at
     FROM users
     WHERE id = ?
     LIMIT 1`,
    [id],
  );

  return rows.length > 0 ? rows[0].deleted_at.toISOString() : null;
}
