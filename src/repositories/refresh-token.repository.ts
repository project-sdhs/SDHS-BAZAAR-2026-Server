import type { PoolConnection } from 'mysql2/promise';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type {
  RefreshToken,
  RefreshTokenPlatform,
  RefreshTokenRevokedReason,
} from '../models/refresh-token.model.js';

interface RefreshTokenRow extends RowDataPacket {
  id: number;
  user_id: number;
  token_hash: string;
  platform: RefreshTokenPlatform | null;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: RefreshTokenRevokedReason | null;
  replaced_by_id: number | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

function toRefreshToken(row: RefreshTokenRow): RefreshToken {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    platform: row.platform,
    expiresAt: row.expires_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString() ?? null,
    revokedReason: row.revoked_reason,
    replacedById: row.replaced_by_id,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

// ID로 토큰 기록 조회
export async function findById(id: number): Promise<RefreshToken | null> {
  const [rows] = await getPool().execute<RefreshTokenRow[]>(
    `SELECT *
     FROM refresh_tokens
     WHERE id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [id],
  );

  return rows.length > 0 ? toRefreshToken(rows[0]) : null;
}

// SHA-256 해시로 토큰 기록 조회
// connection 을 넘기면 그 트랜잭션에서 실행하고 그 행을 잠가요. (FOR UPDATE → 같은 토큰으로 동시에 갱신해도 한 번만 성공)
export async function findByTokenHash(
  tokenHash: string,
  connection?: PoolConnection,
): Promise<RefreshToken | null> {
  const executor = connection ?? getPool();

  const [rows] = await executor.execute<RefreshTokenRow[]>(
    `SELECT *
     FROM refresh_tokens
     WHERE token_hash = ?
       AND deleted_at IS NULL
     LIMIT 1
     ${connection ? 'FOR UPDATE' : ''}`,
    [tokenHash],
  );

  return rows.length > 0 ? toRefreshToken(rows[0]) : null;
}

// 특정 사용자의 토큰 기록 조회
export async function findByUserId(userId: number): Promise<RefreshToken[]> {
  const [rows] = await getPool().execute<RefreshTokenRow[]>(
    `SELECT *
     FROM refresh_tokens
     WHERE user_id = ?
       AND deleted_at IS NULL
     ORDER BY created_at DESC`,
    [userId],
  );

  return rows.map(toRefreshToken);
}

/** 새 Refresh 토큰 기록을 만들고 id 를 돌려줘요. (토큰 원문은 저장하지 않고 SHA-256 해시만 저장) */
export async function insert(
  values: {
    userId: number;
    tokenHash: string;
    platform: RefreshTokenPlatform | null;
    /** 지금부터 몇 초 뒤에 만료되는지 (DB 시계 기준으로 계산해요) */
    ttlSeconds: number;
  },
  connection?: PoolConnection,
): Promise<number> {
  const executor = connection ?? getPool();

  const [result] = await executor.execute<ResultSetHeader>(
    `INSERT INTO refresh_tokens (user_id, token_hash, platform, expires_at)
     VALUES (?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND))`,
    [values.userId, values.tokenHash, values.platform, values.ttlSeconds],
  );

  return result.insertId;
}

/**
 * 토큰 하나를 폐기해요. 이미 폐기된 토큰은 그대로 둬요. (처음 폐기한 이유를 남기기 위해)
 * replacedById 는 "이 토큰 대신 새로 발급한 토큰"이에요. (갱신할 때)
 */
export async function revokeById(
  id: number,
  reason: RefreshTokenRevokedReason,
  {
    connection,
    replacedById = null,
  }: { connection?: PoolConnection; replacedById?: number | null } = {},
): Promise<void> {
  const executor = connection ?? getPool();

  await executor.execute(
    `UPDATE refresh_tokens
     SET revoked_at = CURRENT_TIMESTAMP(3),
         revoked_reason = ?,
         replaced_by_id = ?
     WHERE id = ?
       AND revoked_at IS NULL
       AND deleted_at IS NULL`,
    [reason, replacedById, id],
  );
}

/**
 * 회원의 살아 있는 Refresh 토큰을 모두 폐기해요.
 * 토큰 재사용(탈취 의심)을 발견했을 때 그 회원의 모든 기기 로그인을 끊을 때 써요.
 */
export async function revokeActiveByUserId(
  userId: number,
  reason: RefreshTokenRevokedReason,
  connection?: PoolConnection,
): Promise<void> {
  const executor = connection ?? getPool();

  await executor.execute(
    `UPDATE refresh_tokens
     SET revoked_at = CURRENT_TIMESTAMP(3),
         revoked_reason = ?
     WHERE user_id = ?
       AND revoked_at IS NULL
       AND deleted_at IS NULL`,
    [reason, userId],
  );
}
