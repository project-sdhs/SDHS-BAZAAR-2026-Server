import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import { withTransaction } from '../db/transaction.js';
import type { AuditAction, AuditActor } from '../models/audit-log.model.js';
import type { BoothMenu } from '../models/booth-detail.model.js';
import { getSeoulDate } from '../services/bazaar-operation.service.js';
import { computeBoothStatus } from '../services/booth-operation.service.js';
import { NotFoundError } from '../utils/http-error.js';
import { insertAuditLog } from './audit-log.repository.js';
import { findBoothOperation } from './booth-operation.repository.js';

export interface Operator {
  actor: AuditActor;
  userId: number | null;
  requestId?: string;
}

export async function requireBooth(id: number, connection?: PoolConnection) {
  const booth = await findBoothOperation(id, connection);
  if (!booth) throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
  return booth;
}

interface OpsRow extends RowDataPacket {
  hidden: number;
  paused_by_user_id: number | null;
  paused_by_name: string | null;
  payment_count: number | string;
  amount: number | string;
  refund_count: number | string;
  refund_amount: number | string;
}

export async function readOps(boothId: number, connection?: PoolConnection) {
  const now = new Date();
  const booth = await requireBooth(boothId, connection);
  const [rows] = await (connection ?? getPool()).execute<OpsRow[]>(
    `SELECT b.hidden, b.paused_by_user_id, u.name AS paused_by_name,
            COUNT(CASE WHEN p.status = 'completed' THEN 1 END) AS payment_count,
            COALESCE(SUM(CASE WHEN p.status = 'completed' THEN p.total_amount END), 0) AS amount,
            COUNT(CASE WHEN p.status = 'refunded' THEN 1 END) AS refund_count,
            COALESCE(SUM(CASE WHEN p.status = 'refunded' THEN p.total_amount END), 0) AS refund_amount
     FROM booths b
     LEFT JOIN users u ON u.id = b.paused_by_user_id AND u.deleted_at IS NULL
     LEFT JOIN payments p ON p.booth_id = b.id AND p.business_date = ? AND p.deleted_at IS NULL
     WHERE b.id = ? AND b.deleted_at IS NULL
     GROUP BY b.id, b.hidden, b.paused_by_user_id, u.name`,
    [getSeoulDate(now), boothId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
  return {
    boothId,
    status: computeBoothStatus(booth, now),
    hidden: row.hidden === 1,
    orderingPaused: booth.orderingPaused,
    pausedAt: booth.pausedAt,
    pausedBy:
      row.paused_by_user_id === null
        ? null
        : { userId: row.paused_by_user_id, name: row.paused_by_name },
    today: {
      paymentCount: Number(row.payment_count),
      amount: Number(row.amount),
      refundCount: Number(row.refund_count),
      refundAmount: Number(row.refund_amount),
    },
  };
}

export function changeOrdering(boothId: number, paused: boolean, operator: Operator) {
  return withTransaction(async (connection) => {
    const before = await requireBooth(boothId, connection);
    const changed = before.orderingPaused !== paused;
    if (changed) {
      await connection.execute(
        `UPDATE booths SET ordering_paused = ?, paused_at = ?, paused_by_user_id = ? WHERE id = ?`,
        [paused, paused ? new Date() : null, paused ? operator.userId : null, boothId],
      );
      await insertAuditLog(connection, {
        ...operator,
        action: paused ? 'booth.ordering_pause' : 'booth.ordering_resume',
        target: { type: 'booths', id: boothId },
        boothId,
        before: { orderingPaused: before.orderingPaused },
        after: { orderingPaused: paused },
      });
    }
    return { changed, ops: await readOps(boothId, connection) };
  });
}

interface MenuRow extends RowDataPacket {
  id: number;
  name: string;
  description: string | null;
  price: number | string;
  on_sale: number;
  sort_order: number;
  image_url: string | null;
}

export async function requireMenu(
  boothId: number,
  menuId: number,
  connection?: PoolConnection,
): Promise<BoothMenu> {
  const [rows] = await (connection ?? getPool()).execute<MenuRow[]>(
    `SELECT id, name, description, price, on_sale, sort_order, image_url
     FROM menus WHERE id = ? AND booth_id = ? AND deleted_at IS NULL
     ${connection ? 'FOR UPDATE' : ''}`,
    [menuId, boothId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError({ message: '메뉴를 찾을 수 없어요.' });
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    price: Number(row.price),
    onSale: row.on_sale === 1,
    sortOrder: row.sort_order,
    imageUrl: row.image_url,
  };
}

type MenuFields = Omit<BoothMenu, 'id' | 'imageUrl'>;
type NewMenu = Omit<MenuFields, 'sortOrder'> & { sortOrder?: number | undefined };

async function updateMenuStats(connection: PoolConnection, boothId: number): Promise<void> {
  await connection.execute(
    `UPDATE booths b
     JOIN (SELECT MIN(price) AS min_price, COUNT(*) AS menu_count FROM menus
           WHERE booth_id = ? AND on_sale = TRUE AND deleted_at IS NULL) stats
     SET b.min_price = stats.min_price, b.menu_count = stats.menu_count
     WHERE b.id = ?`,
    [boothId, boothId],
  );
}

export function createMenu(boothId: number, fields: NewMenu, operator: Operator) {
  return withTransaction(async (connection) => {
    await requireBooth(boothId, connection);
    // 부스 행을 먼저 잠가 동시 추가에서도 기본 표시 순서를 일관되게 할당해요.
    const [orders] = await connection.execute<(RowDataPacket & { next_order: number })[]>(
      'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM menus WHERE booth_id = ? AND deleted_at IS NULL',
      [boothId],
    );
    const sortOrder = fields.sortOrder ?? Number(orders[0].next_order);
    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO menus (booth_id, name, description, price, on_sale, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [boothId, fields.name, fields.description, fields.price, fields.onSale, sortOrder],
    );
    const menu = await requireMenu(boothId, result.insertId, connection);
    await updateMenuStats(connection, boothId);
    await insertAuditLog(connection, {
      ...operator,
      action: 'menu.create',
      target: { type: 'menus', id: menu.id },
      boothId,
      after: menu,
    });
    return menu;
  });
}

export function updateMenu(
  boothId: number,
  menuId: number,
  fields: Partial<{ [K in keyof Omit<BoothMenu, 'id'>]: BoothMenu[K] | undefined }>,
  operator: Operator,
  action: Extract<AuditAction, 'menu.update' | 'menu.sale_update' | 'menu.image_update'>,
) {
  return withTransaction(async (connection) => {
    await requireBooth(boothId, connection);
    const before = await requireMenu(boothId, menuId, connection);
    const menu = {
      id: menuId,
      name: fields.name ?? before.name,
      description: fields.description === undefined ? before.description : fields.description,
      price: fields.price ?? before.price,
      onSale: fields.onSale ?? before.onSale,
      sortOrder: fields.sortOrder ?? before.sortOrder,
      imageUrl: fields.imageUrl === undefined ? before.imageUrl : fields.imageUrl,
    };
    await connection.execute(
      `UPDATE menus SET name = ?, description = ?, price = ?, on_sale = ?, sort_order = ?, image_url = ?
       WHERE id = ? AND booth_id = ?`,
      [
        menu.name,
        menu.description,
        menu.price,
        menu.onSale,
        menu.sortOrder,
        menu.imageUrl,
        menuId,
        boothId,
      ],
    );
    if (before.price !== menu.price || before.onSale !== menu.onSale) {
      await updateMenuStats(connection, boothId);
    }
    await insertAuditLog(connection, {
      ...operator,
      action,
      target: { type: 'menus', id: menuId },
      boothId,
      before,
      after: menu,
    });
    return menu;
  });
}

interface PaymentRow extends RowDataPacket {
  id: number;
  payment_no: number;
  total_amount: number | string;
  paid_at: Date;
  buyer_name: string | null;
  menu_name: string | null;
  quantity: number | null;
}

interface PaymentItem {
  id: number;
  no: number;
  items: { name: string; quantity: number }[];
  itemsSummary: string;
  total: number;
  paidAt: string;
  buyerMasked: string | null;
}

function maskBuyer(name: string | null): string | null {
  if (!name) return null;
  const chars = Array.from(name);
  if (chars.length === 1) return '*';
  if (chars.length === 2) return `${chars[0]}*`;
  return `${chars[0]}${'*'.repeat(chars.length - 2)}${chars.at(-1)}`;
}

export async function readPayments(boothId: number): Promise<PaymentItem[]> {
  await requireBooth(boothId);
  const [rows] = await getPool().execute<PaymentRow[]>(
    `SELECT p.id, p.payment_no, p.total_amount, p.paid_at, u.name AS buyer_name,
            i.menu_name, i.quantity
     FROM payments p
     LEFT JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL
     LEFT JOIN payment_items i ON i.payment_id = p.id AND i.deleted_at IS NULL
     WHERE p.booth_id = ? AND p.business_date = ? AND p.status = 'completed' AND p.deleted_at IS NULL
     ORDER BY p.payment_no DESC, p.id DESC, i.line_no, i.id`,
    [boothId, getSeoulDate(new Date())],
  );
  const payments = new Map<number, PaymentItem>();
  for (const row of rows) {
    let payment = payments.get(row.id);
    if (!payment) {
      payment = {
        id: row.id,
        no: row.payment_no,
        items: [],
        itemsSummary: '',
        total: Number(row.total_amount),
        paidAt: row.paid_at.toISOString(),
        buyerMasked: maskBuyer(row.buyer_name),
      };
      payments.set(row.id, payment);
    }
    if (row.menu_name !== null && row.quantity !== null) {
      payment.items.push({ name: row.menu_name, quantity: row.quantity });
    }
  }
  return [...payments.values()].map((payment) => ({
    ...payment,
    itemsSummary: payment.items
      .map(({ name, quantity }) => (quantity === 1 ? name : `${name} × ${quantity}`))
      .join(' · '),
  }));
}
