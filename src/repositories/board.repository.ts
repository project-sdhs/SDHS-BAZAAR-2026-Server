import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { BoothSummary } from '../models/booth-detail.model.js';
import { SELECT_BOOTH, toBoothSummary, type BoothDetailRow } from './booth-detail.repository.js';

/**
 * SRV-32: 메뉴판 저장소.
 *
 * - 연결(POST /boards/connect)은 부스 코드로 부스를 찾아요. 지우지 않은 부스면 숨김(`hidden`)이어도
 *   찾아요. 직원이 부스를 열기 전에 메뉴판을 먼저 설치 · 연결할 수 있어야 하기 때문이에요.
 *   (앱에 보이는 부스 목록 · 상세는 숨김 부스를 빼요. SRV-23)
 * - 부스 요약은 목록 · 상세와 같은 SQL(`SELECT_BOOTH`)과 같은 변환(`toBoothSummary`)을 써요.
 * - 주문 QR 은 아직 무효화되지 않은(`deactivated_at IS NULL`) 가장 최근 QR 코드예요.
 *   QR 값(웹 주소 + `src=board`)은 서비스가 코드로 만들어요. (board.service)
 * - 인기 메뉴는 오늘(Asia/Seoul 기준 `payments.business_date`) 완료 결제에서 판매 수량을 더해
 *   메뉴 id 만 내려줘요. (API 문서 `BoardMe.popularMenuIds`)
 */

interface IdRow extends RowDataPacket {
  id: number;
}

interface QrCodeRow extends RowDataPacket {
  code: string;
}

interface PopularMenuIdRow extends RowDataPacket {
  menu_id: number;
}

/** 메뉴판에 넣은 부스 코드로 부스 id 를 찾아요. 없거나 지운 부스면 null 이에요. */
export async function findBoothIdByCode(boothCode: string): Promise<number | null> {
  const [rows] = await getPool().execute<IdRow[]>(
    'SELECT id FROM booths WHERE booth_code = ? AND deleted_at IS NULL LIMIT 1',
    [boothCode],
  );

  return rows[0]?.id ?? null;
}

/** 메뉴판에 보여 줄 부스 요약. 없거나 지운 부스면 null 이에요. (`now` 는 운영 상태 계산 시각) */
export async function findBoothSummary(
  boothId: number,
  now: Date = new Date(),
): Promise<BoothSummary | null> {
  const [rows] = await getPool().execute<BoothDetailRow[]>(
    `${SELECT_BOOTH}
     WHERE b.id = ?
       AND b.deleted_at IS NULL
     LIMIT 1`,
    [boothId],
  );

  const row = rows[0];

  return row ? toBoothSummary(row, now) : null;
}

/** 지금 쓰는 주문 QR 코드(`booth_qr_codes.code`). 활성 QR 이 없으면 null 이에요. */
export async function findActiveQrCode(boothId: number): Promise<string | null> {
  const [rows] = await getPool().execute<QrCodeRow[]>(
    `SELECT code
     FROM booth_qr_codes
     WHERE booth_id = ?
       AND deactivated_at IS NULL
       AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [boothId],
  );

  return rows[0]?.code ?? null;
}

/**
 * 메뉴판 조회 중에 부스 행을 잠가요. (활성 QR 이 없을 때 그 자리에서 하나만 발급하게 — ERD 규칙 28)
 * 없거나 지운 부스면 false 예요.
 */
export async function lockBoothForQr(
  connection: PoolConnection,
  boothId: number,
): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id FROM booths WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE`,
    [boothId],
  );

  return rows.length > 0;
}

/**
 * 이 코드가 부스 QR 발급 이력에 이미 있는지 봐요. **비활성 · 지운 이력까지 모두** 대조해요.
 *
 * ERD 규칙 28 — 새 QR 코드는 이전에 발급한 QR 어느 것과도 겹치면 안 돼요. 결제 QR 조회
 * (`findQrCode`)가 코드로 행을 고르기 때문에, 겹치면 예전에 인쇄한 QR 이 다른 부스를 가리킬 수 있어요.
 * 부스와 상관없이 전체 이력을 봐요. (반드시 호출자가 연 트랜잭션의 connection 으로 불러요)
 */
export async function existsQrCodeInHistory(
  connection: PoolConnection,
  code: string,
): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM booth_qr_codes
     WHERE code = ?
     LIMIT 1`,
    [code],
  );

  return rows.length > 0;
}

/**
 * 부스의 활성 QR 을 발급해요. (활성 QR 이 하나도 없는 부스의 메뉴판 조회 때만 써요)
 *
 * 부르기 전에 발급 이력과 겹치지 않는 코드인지 확인해야 해요. (`existsQrCodeInHistory` — ERD 규칙 28)
 * `issued_by_admin_id` 는 NULL 이에요. 관리자가 발급한 QR 이 아니라 서버가 준비한 QR 이기 때문이에요.
 * (QR 재발급 · 인쇄는 SRV-34 `POST /admin/booths/{id}/qr`)
 */
export async function insertActiveQrCode(
  connection: PoolConnection,
  boothId: number,
  code: string,
): Promise<void> {
  await connection.execute(
    `INSERT INTO booth_qr_codes (booth_id, code)
     VALUES (?, ?)`,
    [boothId, code],
  );
}

/**
 * 오늘 그 부스에서 가장 많이 팔린 메뉴 id (판매 수량 내림차순, 같으면 메뉴 id 오름차순).
 * 오늘 결제가 없으면 빈 배열이에요.
 */
export async function findPopularMenuIds(
  boothId: number,
  businessDate: string,
  limit: number,
): Promise<number[]> {
  const [rows] = await getPool().execute<PopularMenuIdRow[]>(
    `SELECT
       pi.menu_id
     FROM payment_items pi
     JOIN payments p
       ON p.id = pi.payment_id
      AND p.status = 'completed'
      AND p.deleted_at IS NULL
     JOIN menus m
       ON m.id = pi.menu_id
      AND m.deleted_at IS NULL
     WHERE p.booth_id = ?
       AND p.business_date = ?
     GROUP BY pi.menu_id
     ORDER BY SUM(pi.quantity) DESC, pi.menu_id ASC
     LIMIT ?`,
    [boothId, businessDate, limit],
  );

  return rows.map((row) => row.menu_id);
}
