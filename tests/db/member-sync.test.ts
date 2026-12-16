import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connection } from 'mysql2/promise';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createMigrationConnection, MIGRATIONS_DIR, runMigrations } from '../../src/db/migrator.js';
import { getPool, closePool } from '../../src/db/pool.js';
import { findById } from '../../src/repositories/admin-account.repository.js';
import type { AdminAccount } from '../../src/models/admin-account.model.js';
import { syncMembers, latestSync } from '../../src/services/member-sync.service.js';

// 명부 전체를 대조하는 작업이므로 독립 스키마에서 실제 마이그레이션을 실행한다.
const schema = 'srv37_' + process.pid + '_' + Date.now() + '_test';
let control: Connection;
let admin: AdminAccount;
let keyDir: string;
const email = 'member@sdh.hs.kr';
const groupEmail = 'teachers@sdh.hs.kr';
let includeMember = true;
let onLookup: (() => Promise<void>) | undefined;
beforeAll(async () => {
  control = await createMigrationConnection();
  await control.query('CREATE DATABASE ' + schema);
  vi.stubEnv('DB_NAME', schema);
  const db = await createMigrationConnection();
  try {
    await runMigrations(db, MIGRATIONS_DIR);
  } finally {
    await db.end();
  }
  const pool = getPool();
  const [insert] = await pool.execute<ResultSetHeader>(
    "INSERT INTO admin_accounts(email,name,role,scope_all) VALUES ('admin@example.test','관리자','admin',1)",
  );
  admin = (await findById(insert.insertId))!;
  await pool.execute("INSERT INTO google_groups(group_email,group_type) VALUES (?,'teacher')", [
    groupEmail,
  ]);
  keyDir = await mkdtemp(join(tmpdir(), 'directory-fixture-'));
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();
  const keyPath = join(keyDir, 'test.json');
  await writeFile(keyPath, JSON.stringify({ client_email: 'test@example.test', private_key: key }));
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', keyPath);
  vi.stubEnv('GOOGLE_DIRECTORY_ADMIN_EMAIL', 'admin@example.test');
  vi.stubGlobal('fetch', async (url: URL | string) => {
    if (String(url).includes('oauth2.googleapis.com'))
      return Response.json({ access_token: 'test' });
    if (onLookup) await onLookup();
    return Response.json({
      kind: 'admin#directory#members',
      members: [
        { email: 'nested@sdh.hs.kr', type: 'GROUP' },
        ...(includeMember ? [{ email, type: 'USER', status: 'ACTIVE' }] : []),
      ],
    });
  });
}, 60000);
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await closePool();
  if (control) {
    try {
      await control.query('DROP DATABASE IF EXISTS ' + schema);
    } finally {
      await control.end();
    }
  }
  if (keyDir) await rm(join(keyDir, 'test.json'), { force: true });
  if (keyDir) await rm(keyDir, { recursive: true });
});
async function rows<T extends RowDataPacket = RowDataPacket>(
  sql: string,
  params: (string | number)[] = [],
) {
  return (await getPool().execute<T[]>(sql, params))[0];
}
it('그룹에서 빠졌다 돌아온 이메일은 같은 명부 ID로 복구한다', async () => {
  await syncMembers(admin);
  const [before] = await rows<RowDataPacket & { id: number }>(
    'SELECT id FROM school_members WHERE email=?',
    [email],
  );
  includeMember = false;
  try {
    await syncMembers(admin);
  } finally {
    includeMember = true;
  }
  expect(
    (await rows('SELECT deleted_at FROM school_members WHERE id=?', [before.id]))[0].deleted_at,
  ).toBeTruthy();
  await syncMembers(admin);
  expect(await rows('SELECT id,deleted_at FROM school_members WHERE email=?', [email])).toEqual([
    { id: before.id, deleted_at: null },
  ]);
});
it('이미 다른 활성 사용자에게 연결된 명부는 충돌로 기록한다', async () => {
  await syncMembers(admin);
  const [member] = await rows<RowDataPacket & { id: number }>(
    'SELECT id FROM school_members WHERE email=?',
    [email],
  );
  await getPool().execute(
    "INSERT INTO users(auth_provider,auth_subject,school_member_id) VALUES ('kakao','owner',?)",
    [member.id],
  );
  await getPool().execute(
    "INSERT INTO users(auth_provider,auth_subject,email,google_hosted_domain) VALUES ('google','candidate',?,'sdh.hs.kr')",
    [email],
  );
  try {
    const run = await syncMembers(admin);
    expect(run.conflicts).toEqual([expect.objectContaining({ kind: 'user_link_conflict', email })]);
    expect(
      await rows('SELECT auth_subject FROM users WHERE school_member_id=?', [member.id]),
    ).toEqual([{ auth_subject: 'owner' }]);
  } finally {
    await getPool().execute("DELETE FROM users WHERE auth_subject IN ('owner','candidate')");
  }
});
it('최근 running은 유지하고 10분을 넘긴 실행만 만료시킨다', async () => {
  const [recent] = await getPool().execute<ResultSetHeader>(
    'INSERT INTO google_group_sync_runs(started_by_admin_id) VALUES (?)',
    [admin.id],
  );
  await expect(syncMembers(admin)).rejects.toMatchObject({ status: 409 });
  expect(
    (await rows('SELECT status FROM google_group_sync_runs WHERE id=?', [recent.insertId]))[0]
      .status,
  ).toBe('running');
  await getPool().execute(
    'UPDATE google_group_sync_runs SET created_at=NOW()-INTERVAL 11 MINUTE WHERE id=?',
    [recent.insertId],
  );
  await syncMembers(admin);
  expect(
    (await rows('SELECT status FROM google_group_sync_runs WHERE id=?', [recent.insertId]))[0]
      .status,
  ).toBe('failed');
});
it('외부 조회 중 마감된 실행은 명부 삭제와 감사 로그를 커밋하지 않는다', async () => {
  await syncMembers(admin);
  const logs = await rows('SELECT COUNT(*) AS n FROM audit_logs');
  onLookup = async () => {
    await getPool().execute(
      "UPDATE google_group_sync_runs SET status='failed',finished_at=NOW(3) WHERE status='running'",
    );
  };
  includeMember = false;
  try {
    await expect(syncMembers(admin)).rejects.toMatchObject({ status: 409 });
  } finally {
    onLookup = undefined;
    includeMember = true;
  }
  expect(await rows('SELECT deleted_at FROM school_members WHERE email=?', [email])).toEqual([
    { deleted_at: null },
  ]);
  expect(await rows('SELECT COUNT(*) AS n FROM audit_logs')).toEqual(logs);
  expect((await latestSync())?.status).toBe('failed');
});
it('그룹별 구성원·매칭 수와 건너뛴 중첩 그룹 수를 다시 읽는다', async () => {
  await getPool().execute(
    "INSERT INTO users(auth_provider,auth_subject,email,google_hosted_domain) VALUES ('google','matched',?,'sdh.hs.kr')",
    [email],
  );
  const run = await syncMembers(admin);
  expect(run.counts.usersLinked).toBe(1);
  expect(await latestSync()).toMatchObject({
    perGroup: [{ groupEmail, members: 1, matchedUsers: 1 }],
    skippedNestedGroups: 1,
  });
});
