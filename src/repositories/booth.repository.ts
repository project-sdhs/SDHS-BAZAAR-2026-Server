import { getPool } from '../db/pool.js';
import type { BoothSummary } from '../models/booth-detail.model.js';
import type { BoothListQuery } from '../models/booth.model.js';
import { getSeoulDate } from '../services/bazaar-operation.service.js';

import { SELECT_BOOTH, toBoothSummary, type BoothDetailRow } from './booth-detail.repository.js';

function searchCondition(query: string): { sql: string; params: string[] } {
  const escaped = query.replace(/[!%_]/g, '!$&');
  const pattern = `%${escaped}%`;
  const withoutWhitespace = (value: string) => `REGEXP_REPLACE(${value}, '[[:space:]]+', '')`;
  const like = `LIKE ${withoutWhitespace('?')} ESCAPE '!'`;

  return {
    sql: `(
      ${withoutWhitespace('b.name')} ${like}
      OR ${withoutWhitespace('b.category')} ${like}
      OR ${withoutWhitespace("CONCAT(c.grade, '학년 ', c.class_no, '반')")} ${like}
      OR EXISTS (
        SELECT 1
        FROM menus m
        WHERE m.booth_id = b.id
          AND m.deleted_at IS NULL
          AND m.on_sale = TRUE
          AND ${withoutWhitespace('m.name')} ${like}
      )
    )`,
    params: [pattern, pattern, pattern, pattern],
  };
}

export async function findAll(query: BoothListQuery, now = new Date()): Promise<BoothSummary[]> {
  const conditions = ['b.deleted_at IS NULL', 'b.hidden = FALSE'];
  const params: (number | string)[] = [];

  if (query.grade !== undefined) {
    conditions.push('c.grade = ?');
    params.push(query.grade);
  }

  if (query.special !== undefined) {
    conditions.push('b.type = ?');
    params.push(query.special ? 'special' : 'normal');
  }

  if (query.q) {
    const search = searchCondition(query.q);
    conditions.push(search.sql);
    params.push(...search.params);
  }

  let popularityJoin = '';
  if (query.sort === 'popular') {
    popularityJoin = `
      LEFT JOIN (
        SELECT booth_id, COUNT(*) AS payment_count
        FROM payments
        WHERE business_date = ?
          AND status = 'completed'
          AND deleted_at IS NULL
        GROUP BY booth_id
      ) popularity ON popularity.booth_id = b.id
    `;
    params.unshift(getSeoulDate(now));
  }

  const orderBy =
    query.sort === 'popular'
      ? 'COALESCE(popularity.payment_count, 0) DESC, c.grade IS NULL, c.grade, c.class_no, b.name, b.id'
      : 'c.grade IS NULL, c.grade, c.class_no, b.featured_order IS NULL, b.featured_order, b.name, b.id';

  const [rows] = await getPool().execute<BoothDetailRow[]>(
    `${SELECT_BOOTH}
     ${popularityJoin}
     WHERE ${conditions.join(' AND ')}
     ORDER BY ${orderBy}`,
    params,
  );

  const items = rows.map((row) => toBoothSummary(row, now));
  return query.status === undefined ? items : items.filter((item) => item.status === query.status);
}

export async function findFeatured(now = new Date()): Promise<BoothSummary[]> {
  const [rows] = await getPool().execute<BoothDetailRow[]>(
    `${SELECT_BOOTH}
     WHERE b.deleted_at IS NULL
       AND b.hidden = FALSE
       AND b.type = 'special'
     ORDER BY b.featured_order IS NULL, b.featured_order, b.id`,
  );

  return rows.map((row) => toBoothSummary(row, now));
}
