import type { RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type { BoardPopularMenu, BoardQr } from '../models/board.model.js';
import type { BoothSummary } from '../models/booth-detail.model.js';
import { SELECT_BOOTH, toBoothSummary, type BoothDetailRow } from './booth-detail.repository.js';

/**
 * SRV-32: 메뉴판 저장소.
 *
 * - 연결(POST /boards/connect)은 부스 코드로 부스를 찾아요. 지우지 않은 부스면 숨김(`hidden`)이어도
 *   찾아요. 직원이 부스를 열기 전에 메뉴판을 먼저 설치 · 연결할 수 있어야 하기 때문이에요.
 *   (앱에 보이는 부스 목록 · 상세는 숨김 부스를 빼요. SRV-23)
 * - 부스 요약은 목록 · 상세와 같은 SQL(`SELECT_BOOTH`)과 같은 변환(`toBoothSummary`)을 써요.
 * - 주문 QR 은 아직 무효화되지 않은(`deactivated_at IS NULL`) 가장 최근 QR 이에요.
 * - 인기 메뉴는 오늘(Asia/Seoul 기준 `payments.business_date`) 완료 결제에서 판매 수량을 더해요.
 */

interface IdRow extends RowDataPacket {
  id: number;
}

interface QrRow extends RowDataPacket {
  code: string;
}

interface PopularMenuRow extends RowDataPacket {
  id: number;
  name: string;
  price: number | string;
  image_url: string | null;
  sold_count: number | string;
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

/** 지금 쓰는 주문 QR. 발급된 QR 이 없으면 null 이에요. */
export async function findActiveQr(boothId: number): Promise<BoardQr | null> {
  const [rows] = await getPool().execute<QrRow[]>(
    `SELECT code
     FROM booth_qr_codes
     WHERE booth_id = ?
       AND deactivated_at IS NULL
       AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [boothId],
  );

  const row = rows[0];

  // QR 에 담는 값은 코드 그대로예요. 앱은 이 값으로 GET /pay/qr/{code} 를 불러요.
  return row ? { code: row.code, value: row.code } : null;
}

/**
 * 오늘 그 부스에서 많이 팔린 메뉴 (판매 수량 내림차순, 같으면 메뉴 id 오름차순).
 * 오늘 결제가 없으면 빈 배열이에요.
 */
export async function findPopularMenus(
  boothId: number,
  businessDate: string,
  limit: number,
): Promise<BoardPopularMenu[]> {
  const [rows] = await getPool().execute<PopularMenuRow[]>(
    `SELECT
       m.id,
       m.name,
       m.price,
       m.image_url,
       SUM(pi.quantity) AS sold_count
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
     GROUP BY m.id, m.name, m.price, m.image_url
     ORDER BY sold_count DESC, m.id ASC
     LIMIT ?`,
    [boothId, businessDate, limit],
  );

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    price: Number(row.price),
    imageUrl: row.image_url,
    soldCount: Number(row.sold_count),
  }));
}
