import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

/**
 * 바자회 설정 1행을 잠그는 함수만 있어요. (SRV-18 첫 로그인 동시성 방어)
 *
 * ERD 규칙 39: 같은 소셜 계정으로 첫 로그인이 동시에 와도 회원이 하나만 생기게,
 * "없는 회원"을 잠글 수 없는 대신 설정 1행을 잠그고 다시 찾아본 뒤 INSERT 해요.
 *
 * 이 함수는 반드시 호출자가 연 트랜잭션(connection) 안에서 불러야 해요.
 * 잠금은 트랜잭션이 커밋 · 롤백될 때 풀려요.
 */

const SETTINGS_SINGLETON_MISSING =
  'bazaar_settings 행이 없어요. 마이그레이션(037)이 만든 설정 1행이 있어야 해요.';

/** 살아 있는 설정 1행을 FOR UPDATE 로 잠가요. 설정 행이 없으면 서버 설정 문제라 에러를 던져요. */
export async function lockSingleton(connection: PoolConnection): Promise<void> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1
     FOR UPDATE`,
  );

  if (rows.length === 0) {
    throw new Error(SETTINGS_SINGLETON_MISSING);
  }
}
