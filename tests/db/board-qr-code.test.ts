import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { getBoardMe } from '../../src/services/board.service.js';

/**
 * SRV-32: 주문 QR 코드 발급 — ERD 규칙 28 (실제 MySQL 8)
 *
 * 새 QR 코드는 **이전 발급 이력 전체(비활성 · 지운 이력 포함)** 와 대조하고, 겹치면 다시 뽑아요.
 * 난수를 고정해 실제로 겹치는 상황을 만들어 확인해요. (모델의 `randomQrCode` 만 바꿔 끼워요)
 */

const fakeQr = vi.hoisted(() => ({ codes: [] as string[] }));

vi.mock('../../src/models/board.model.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/models/board.model.js')>();

  return {
    ...actual,
    // 테스트가 넣어 둔 코드를 차례로 돌려주고, 다 쓰면 진짜 난수를 써요.
    randomQrCode: () => fakeQr.codes.shift() ?? actual.randomQrCode(),
  };
});

/** 운영 시간(10:00~15:00) 안의 시각 — 한국 시간 12:00 */
const NOON = new Date('2026-12-07T03:00:00.000Z');
const REQUEST_ORIGIN = 'https://bazaar.sdh.hs.kr';

interface IdRow extends RowDataPacket {
  id: number;
}

const createdBooths: number[] = [];
let classId: number;
let sequence = 0;

async function createBooth(name: string): Promise<number> {
  sequence += 1;
  const [result] = await getPool().execute<ResultSetHeader>(
    `INSERT INTO booths
       (class_id, name, category, manual_status, hidden, open_time, close_time, booth_code, menu_count)
     VALUES (?, ?, '간식', 'open', TRUE, '10:00:00', '15:00:00', ?, 1)`,
    [classId, name, String(100000 + ((Date.now() + sequence) % 900000)).slice(0, 6)],
  );
  createdBooths.push(result.insertId);

  await getPool().execute(
    `INSERT INTO menus (booth_id, name, price, on_sale, sort_order)
     VALUES (?, '타코야끼 8알', 3000, TRUE, 1)`,
    [result.insertId],
  );

  return result.insertId;
}

/** 부스에 QR 코드 이력을 하나 넣어요. `deactivated` · `deleted` 로 비활성 · 지운 이력을 만들어요. */
async function insertQrHistory(
  boothId: number,
  code: string,
  options: { deactivated?: boolean; deleted?: boolean } = {},
) {
  await getPool().execute(
    `INSERT INTO booth_qr_codes (booth_id, code, deactivated_at, deleted_at)
     VALUES (?, ?, ${options.deactivated ? 'CURRENT_TIMESTAMP(3)' : 'NULL'},
             ${options.deleted ? 'CURRENT_TIMESTAMP(3)' : 'NULL'})`,
    [boothId, code],
  );
}

async function qrCodesOf(boothId: number): Promise<string[]> {
  const [rows] = await getPool().execute<(RowDataPacket & { code: string })[]>(
    'SELECT code FROM booth_qr_codes WHERE booth_id = ? ORDER BY id',
    [boothId],
  );

  return rows.map((row) => row.code);
}

async function activeCodeOf(boothId: number): Promise<string | null> {
  const [rows] = await getPool().execute<(RowDataPacket & { code: string })[]>(
    `SELECT code
     FROM booth_qr_codes
     WHERE booth_id = ? AND deactivated_at IS NULL AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [boothId],
  );

  return rows[0]?.code ?? null;
}

describe('메뉴판 주문 QR 코드 발급 — 이력 대조 · 재추첨 (실제 DB)', () => {
  beforeAll(async () => {
    const [classes] = await getPool().query<IdRow[]>('SELECT id FROM classes ORDER BY id LIMIT 1');
    classId = classes[0].id;
  });

  afterAll(async () => {
    const pool = getPool();

    for (const boothId of createdBooths) {
      await pool.execute('DELETE FROM booth_qr_codes WHERE booth_id = ?', [boothId]);
      await pool.execute('DELETE FROM menus WHERE booth_id = ?', [boothId]);
      await pool.execute('DELETE FROM booths WHERE id = ?', [boothId]);
    }

    await closePool();
  });

  it('다른 부스의 비활성 이력과 겹치면 다시 뽑아 겹치지 않는 코드만 저장한다', async () => {
    const historyBooth = await createBooth('QR 이력 부스');
    const boardBooth = await createBooth('메뉴판 부스');

    const takenCode = 'QRCOLLIDE1';
    // 예전에 인쇄했던(지금은 무효화된) QR 코드예요. 비활성 이력도 대조 대상이에요.
    await insertQrHistory(historyBooth, takenCode, { deactivated: true });

    // 첫 번째로 뽑은 코드는 이미 이력에 있고, 두 번째는 쓰지 않은 코드예요.
    fakeQr.codes = [takenCode, 'QFRESH0001'];

    const me = await getBoardMe(boardBooth, { now: NOON, requestOrigin: REQUEST_ORIGIN });

    // 겹친 코드가 아니라 새로 뽑은 코드로 주문 QR 값을 만들어요.
    expect(me.orderQrValue).toBe(`${REQUEST_ORIGIN}/q/QFRESH0001?src=board`);
    expect(await activeCodeOf(boardBooth)).toBe('QFRESH0001');
    // 다른 부스의 이력은 그대로예요. (같은 코드가 두 부스에 저장되지 않아요)
    expect(await qrCodesOf(historyBooth)).toEqual([takenCode]);
  });

  it('지운 이력과 겹치는 코드도 다시 뽑는다', async () => {
    const boardBooth = await createBooth('메뉴판 부스 2');
    const historyBooth = await createBooth('QR 이력 부스 2');

    const deletedCode = 'QRDELETED1';
    await insertQrHistory(historyBooth, deletedCode, { deactivated: true, deleted: true });

    fakeQr.codes = [deletedCode, 'QFRESH0002'];

    const me = await getBoardMe(boardBooth, { now: NOON, requestOrigin: REQUEST_ORIGIN });

    expect(me.orderQrValue).toBe(`${REQUEST_ORIGIN}/q/QFRESH0002?src=board`);
    expect(await activeCodeOf(boardBooth)).toBe('QFRESH0002');
  });

  it('뽑은 코드가 모두 이력과 겹치면 500 QR_CODE_GENERATION_FAILED 이고 아무것도 저장하지 않는다', async () => {
    const boardBooth = await createBooth('메뉴판 부스 3');
    const historyBooth = await createBooth('QR 이력 부스 3');

    const takenCode = 'QRCOLLIDE2';
    await insertQrHistory(historyBooth, takenCode, { deactivated: true });
    // 다시 뽑아 보는 횟수만큼 모두 같은 코드가 나오는 상황이에요.
    fakeQr.codes = [takenCode, takenCode, takenCode, takenCode, takenCode];

    await expect(
      getBoardMe(boardBooth, { now: NOON, requestOrigin: REQUEST_ORIGIN }),
    ).rejects.toMatchObject({ status: 500, code: 'QR_CODE_GENERATION_FAILED' });

    expect(await qrCodesOf(boardBooth)).toEqual([]);
    expect(await qrCodesOf(historyBooth)).toEqual([takenCode]);
  });

  it('겹치지 않는 코드면 한 번에 저장하고, 두 번째 조회는 새로 발급하지 않는다', async () => {
    const boardBooth = await createBooth('메뉴판 부스 4');

    fakeQr.codes = ['QFRESH0004'];

    const first = await getBoardMe(boardBooth, { now: NOON, requestOrigin: REQUEST_ORIGIN });
    expect(first.orderQrValue).toBe(`${REQUEST_ORIGIN}/q/QFRESH0004?src=board`);

    // 난수를 더 넣어 두지 않아도(진짜 난수로 넘어가도) 이미 활성 QR 이 있어 새로 뽑지 않아요.
    fakeQr.codes = [];
    const again = await getBoardMe(boardBooth, { now: NOON, requestOrigin: REQUEST_ORIGIN });

    expect(again.orderQrValue).toBe(first.orderQrValue);
    expect(await qrCodesOf(boardBooth)).toEqual(['QFRESH0004']);
  });
});
