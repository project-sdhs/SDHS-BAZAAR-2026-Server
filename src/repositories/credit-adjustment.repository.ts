import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

/**
 * 크레딧 조정 저장소 (SRV-39)
 *
 * 원장 한 줄을 넣는 일은 SRV-44 공통 함수(`credit.service.ts` 의 `recordAdjustmentInTransaction`)가 해요.
 * 여기에는 그 응답에 필요한 값 중 원장에서만 읽을 수 있는 것(조정 시각)만 두어요.
 * 모든 함수가 호출자의 트랜잭션 connection 을 받는 이유는, 원장 기록과 같은 트랜잭션에서 읽어야
 * 응답의 `adjustedAt` 이 실제로 커밋된 행의 시각이 되기 때문이에요.
 */

interface LedgerEntryRow extends RowDataPacket {
  created_at: Date;
}

/**
 * 원장 항목이 만들어진 시각 (조정 응답의 adjustedAt).
 * 같은 트랜잭션에서 방금 넣은 행을 읽으므로, 없으면 데이터가 이상한 거예요 → null 을 돌려주고 호출자가 실패시켜요.
 */
export async function findLedgerEntryCreatedAt(
  connection: PoolConnection,
  entryId: number,
): Promise<Date | null> {
  const [rows] = await connection.execute<LedgerEntryRow[]>(
    `SELECT created_at
     FROM credit_ledger_entries
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [entryId],
  );

  return rows[0]?.created_at ?? null;
}
