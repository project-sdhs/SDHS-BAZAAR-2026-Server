import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterEach, describe, expect, it } from 'vitest';

import { getPool } from '../../src/db/pool.js';
import * as adminAccountRepository from '../../src/repositories/admin-account.repository.js';

/**
 * SRV-33: 백오피스 로그인이 쓰는 관리자 계정 조회 · 로그인 시각 기록 (DB)
 *
 * - findByEmail: 대소문자를 가리지 않고 찾고, 삭제된(deleted_at) 계정은 돌려주지 않아요.
 * - updateLastLogin: 로그인 시각만 채우고, 삭제된 계정은 건드리지 않아요.
 */

interface LastLoginRow extends RowDataPacket {
  last_login_at: Date | null;
}

const createdIds: number[] = [];

/** 관리자 계정 한 줄을 만들고 id 를 돌려줘요. (테스트마다 끝나면 지워요) */
async function insertAdmin(
  email: string,
  { disabled = false, deleted = false }: { disabled?: boolean; deleted?: boolean } = {},
): Promise<number> {
  const [result] = await getPool().execute<ResultSetHeader>(
    `INSERT INTO admin_accounts
      (email, name, role, scope_all, can_review_payments, can_review_charges, disabled_at, deleted_at)
     VALUES (?, ?, 'admin', 1, 1, 1,
       ${disabled ? 'CURRENT_TIMESTAMP(3)' : 'NULL'},
       ${deleted ? 'CURRENT_TIMESTAMP(3)' : 'NULL'})`,
    [email, '테스트 관리자'],
  );

  createdIds.push(result.insertId);
  return result.insertId;
}

async function lastLoginOf(id: number): Promise<Date | null> {
  const [rows] = await getPool().execute<LastLoginRow[]>(
    `SELECT last_login_at FROM admin_accounts WHERE id = ?`,
    [id],
  );

  return rows[0]?.last_login_at ?? null;
}

afterEach(async () => {
  if (createdIds.length === 0) {
    return;
  }

  await getPool().query(`DELETE FROM admin_accounts WHERE id IN (${createdIds.join(',')})`);
  createdIds.length = 0;
});

describe('adminAccountRepository.findByEmail', () => {
  it('이메일 대소문자가 달라도 관리자 계정을 찾는다', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const email = `admin-${unique}@example.test`;
    const id = await insertAdmin(email);

    const found = await adminAccountRepository.findByEmail(email.toUpperCase());

    expect(found).not.toBeNull();
    expect(found?.id).toBe(id);
    expect(found?.email).toBe(email);
    expect(found?.role).toBe('admin');
    expect(found?.scopeAll).toBe(true);
  });

  it('없는 이메일이면 null', async () => {
    expect(await adminAccountRepository.findByEmail('nobody@example.test')).toBeNull();
  });

  it('삭제된 관리자 계정은 돌려주지 않는다', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const email = `deleted-${unique}@example.test`;
    await insertAdmin(email, { deleted: true });

    expect(await adminAccountRepository.findByEmail(email)).toBeNull();
  });

  it('사용 중지된 계정은 돌려준다 (로그인 단계에서 403 으로 막아요)', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const email = `disabled-${unique}@example.test`;
    const id = await insertAdmin(email, { disabled: true });

    const found = await adminAccountRepository.findByEmail(email);

    expect(found?.id).toBe(id);
    expect(found?.disabledAt).not.toBeNull();
  });
});

describe('adminAccountRepository.updateLastLogin', () => {
  it('로그인 시각을 채운다', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const id = await insertAdmin(`login-${unique}@example.test`);

    expect(await lastLoginOf(id)).toBeNull();

    await adminAccountRepository.updateLastLogin(id);

    const lastLoginAt = await lastLoginOf(id);
    expect(lastLoginAt).not.toBeNull();
    // DB 는 UTC(마이크로초) 로 넣어요. 방금 넣은 값이라 현재 시각과 1분 안쪽이에요.
    expect(Math.abs(lastLoginAt!.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('삭제된 관리자 계정의 로그인 시각은 바꾸지 않는다', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const id = await insertAdmin(`gone-${unique}@example.test`, { deleted: true });

    await adminAccountRepository.updateLastLogin(id);

    expect(await lastLoginOf(id)).toBeNull();
  });
});
