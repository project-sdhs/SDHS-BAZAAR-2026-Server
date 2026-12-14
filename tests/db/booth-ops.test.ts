import { randomUUID } from 'node:crypto';

import type { ResultSetHeader } from 'mysql2';
import { afterAll, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import {
  changeOrdering,
  createMenu,
  readOps,
  readPayments,
  requireMenu,
  updateMenu,
} from '../../src/repositories/booth-ops.repository.js';
import { getSeoulDate } from '../../src/services/bazaar-operation.service.js';

afterAll(closePool);

it('updates menu statistics and returns masked payment snapshots and booth operation state', async () => {
  const pool = getPool();
  const [user] = await pool.execute<ResultSetHeader>(
    "INSERT INTO users (auth_provider, auth_subject, name) VALUES ('google', ?, '이서원')",
    [randomUUID()],
  );
  const userId = user.insertId;
  const operator = { userId, actor: { type: 'user', userId, role: 'class_leader' } } as const;
  let boothId: number | undefined;
  let paymentId: number | undefined;
  try {
    const [booth] = await pool.execute<ResultSetHeader>(
      `INSERT INTO booths (name, type, hidden, open_time, close_time, booth_code)
       VALUES ('운영 API 테스트', 'special', FALSE, '00:00:00', '23:59:59', '903030')`,
    );
    boothId = booth.insertId;
    const menu = await createMenu(
      boothId,
      { name: '타코야끼', description: null, price: 2000, onSale: true },
      operator,
    );
    expect(menu).toMatchObject({ sortOrder: 1, imageUrl: null });
    const soldOut = await updateMenu(
      boothId,
      menu.id,
      { onSale: false },
      operator,
      'menu.sale_update',
    );
    expect(soldOut.onSale).toBe(false);
    const [stats] = await pool.query('SELECT min_price, menu_count FROM booths WHERE id = ?', [
      boothId,
    ]);
    expect(stats).toEqual([{ min_price: null, menu_count: 0 }]);
    await expect(requireMenu(boothId + 1, menu.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const [payment] = await pool.execute<ResultSetHeader>(
      `INSERT INTO payments
         (user_id, booth_id, payment_no, total_amount, business_date, idempotency_key, request_hash)
       VALUES (?, ?, 1, 4000, ?, ?, ?)`,
      [userId, boothId, getSeoulDate(new Date()), randomUUID(), 'a'.repeat(64)],
    );
    paymentId = payment.insertId;
    await pool.execute(
      `INSERT INTO payment_items (payment_id, menu_id, line_no, menu_name, unit_price, quantity, amount)
       VALUES (?, ?, 1, '결제 당시 메뉴', 2000, 2, 4000)`,
      [paymentId, menu.id],
    );
    expect(await readPayments(boothId)).toMatchObject([
      {
        id: paymentId,
        no: 1,
        total: 4000,
        itemsSummary: '결제 당시 메뉴 × 2',
        buyerMasked: '이*원',
      },
    ]);
    expect((await readOps(boothId)).today).toEqual({
      paymentCount: 1,
      amount: 4000,
      refundCount: 0,
      refundAmount: 0,
    });

    const paused = await changeOrdering(boothId, true, operator);
    expect(paused).toMatchObject({
      changed: true,
      ops: { orderingPaused: true, pausedBy: { userId, name: '이서원' } },
    });
    expect((await changeOrdering(boothId, true, operator)).changed).toBe(false);
    expect((await changeOrdering(boothId, false, operator)).ops).toMatchObject({
      orderingPaused: false,
      pausedAt: null,
      pausedBy: null,
    });
  } finally {
    if (paymentId !== undefined) {
      await pool.execute('DELETE FROM payment_items WHERE payment_id = ?', [paymentId]);
      await pool.execute('DELETE FROM payments WHERE id = ?', [paymentId]);
    }
    if (boothId !== undefined) {
      await pool.execute('DELETE FROM audit_logs WHERE booth_id = ?', [boothId]);
      await pool.execute('DELETE FROM menus WHERE booth_id = ?', [boothId]);
      await pool.execute('DELETE FROM booths WHERE id = ?', [boothId]);
    }
    await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
  }
});
