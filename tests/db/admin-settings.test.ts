import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { createAdminSession, deleteAllAdminSessions } from '../../src/db/admin-session.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { connectRedis, disconnectRedis } from '../../src/db/redis.js';
import { invalidatePublicSettingsCache } from '../../src/services/public-settings.service.js';

const app = createApp();

/** 응답 본문 (supertest body 는 any 라서 타입을 붙여 읽어요) */
function body<T>(res: request.Response): T {
  return res.body as T;
}

const ADMIN_WEB = 'http://localhost:5173';
const ADMIN_EMAIL = 'settings-db-test@example.com';
const OTHER_ADMIN_EMAIL = 'settings-db-leader@example.com';

/**
 * SRV-42 설정 · Google 그룹 연결 (실제 MySQL · Redis)
 *
 * 테스트는 한 트랜잭션 안에서만 바꾸고 끝나면 롤백해요. (시드 데이터를 건드리지 않아요)
 * 서비스의 withTransaction 도 같은 트랜잭션을 쓰게 getConnection 을 바꿔 끼워요.
 */
describe('SRV-42 설정 (실제 DB · HTTP)', () => {
  let connection: PoolConnection;
  let settingsId: number;
  let accountId: number;
  let adminId: number;
  let leaderAdminId: number;
  let sessionCookie: string;
  let csrfToken: string;

  beforeAll(async () => {
    await connectRedis();
  });

  beforeEach(async () => {
    // 백오피스 주소는 .env(ADMIN_WEB_ORIGINS)에서 읽어요. CI 에는 없어서 여기서 정해요.
    vi.stubEnv('ADMIN_WEB_ORIGINS', ADMIN_WEB);
    await invalidatePublicSettingsCache();
    const pool = getPool();
    connection = await pool.getConnection();
    await connection.beginTransaction();

    // 저장소 · 서비스의 모든 쿼리를 이 트랜잭션에서 실행해요.
    vi.spyOn(pool, 'execute').mockImplementation(connection.execute.bind(connection));
    const fakeConnection = {
      execute: connection.execute.bind(connection),
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
      release: () => undefined,
      destroy: () => undefined,
    } as unknown as PoolConnection;
    vi.spyOn(pool, 'getConnection').mockResolvedValue(fakeConnection);

    // 다른 테스트 · 시드가 만든 설정 · 그룹 · 반은 이 트랜잭션 안에서만 숨겨요.
    await connection.execute('UPDATE bazaar_settings SET deleted_at = CURRENT_TIMESTAMP(3)');
    await connection.execute('UPDATE google_groups SET deleted_at = CURRENT_TIMESTAMP(3)');
    await connection.execute('UPDATE classes SET deleted_at = CURRENT_TIMESTAMP(3)');
    await connection.execute(
      `UPDATE admin_accounts SET deleted_at = CURRENT_TIMESTAMP(3)
       WHERE email IN (?, ?)`,
      [ADMIN_EMAIL, OTHER_ADMIN_EMAIL],
    );

    const [account] = await connection.execute<ResultSetHeader>(
      'INSERT INTO deposit_accounts (bank_name, account_no, holder_name) VALUES (?, ?, ?)',
      ['설정테스트은행', '111-2222-3333', '설정테스트 학생회'],
    );
    accountId = account.insertId;

    const [settings] = await connection.execute<ResultSetHeader>(
      `INSERT INTO bazaar_settings
       (event_name, event_start_date, event_end_date, default_open_time, default_close_time,
        app_open, deposit_account_id, depositor_name_rule, depositor_name_rule_with_code,
        charge_min, charge_max, balance_limit, refund_window_hours, daily_payment_no_reset, block_old_qr)
       VALUES (?, ?, ?, '10:00:00', '15:00:00', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        '설정 DB 테스트 행사',
        '2027-05-20',
        '2027-05-21',
        1,
        accountId,
        '{studentNo} {name}',
        '{depositCode} {name}',
        '1000',
        null,
        null,
        24,
        1,
        1,
      ],
    );
    settingsId = settings.insertId;

    const [admin] = await connection.execute<ResultSetHeader>(
      'INSERT INTO admin_accounts (email, name, role, scope_all) VALUES (?, ?, ?, ?)',
      [ADMIN_EMAIL, '설정테스트관리자', 'admin', 1],
    );
    adminId = admin.insertId;

    const [leader] = await connection.execute<ResultSetHeader>(
      'INSERT INTO admin_accounts (email, name, role, scope_all) VALUES (?, ?, ?, ?)',
      [OTHER_ADMIN_EMAIL, '설정테스트반장', 'class_leader', 0],
    );
    leaderAdminId = leader.insertId;

    const created = await createAdminSession(adminId);
    sessionCookie = `sid=${created.sessionId}`;
    csrfToken = created.session.csrfToken;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    try {
      await invalidatePublicSettingsCache();
    } finally {
      try {
        await connection.rollback();
      } finally {
        connection.release();
      }
      await deleteAllAdminSessions(adminId);
      await deleteAllAdminSessions(leaderAdminId);
    }
  });

  afterAll(async () => {
    await disconnectRedis();
    await closePool();
  });

  function write(method: 'patch' | 'put', path: string, body: unknown): request.Test {
    return request(app)
      [method](path)
      .set('Cookie', sessionCookie)
      .set('Origin', ADMIN_WEB)
      .set('X-CSRF-Token', csrfToken)
      .send(body as object);
  }

  async function insertClass(grade: number, classNo: number): Promise<number> {
    const [result] = await connection.execute<ResultSetHeader>(
      'INSERT INTO classes (grade, class_no) VALUES (?, ?)',
      [grade, classNo],
    );
    return result.insertId;
  }

  async function insertGoogleGroup(
    groupEmail: string,
    groupType: 'class' | 'teacher',
    classId: number | null,
    displayName: string | null = null,
  ): Promise<number> {
    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO google_groups (group_email, group_type, class_id, display_name)
       VALUES (?, ?, ?, ?)`,
      [groupEmail, groupType, classId, displayName],
    );
    return result.insertId;
  }

  async function settingsRow(): Promise<RowDataPacket[]> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT * FROM bazaar_settings WHERE id = ?`,
      [settingsId],
    );
    return rows;
  }

  it('GET /admin/settings 는 실제 칼럼을 날짜 · 시간 · 불리언 모양으로 돌려준다', async () => {
    const res = await request(app).get('/admin/settings').set('Cookie', sessionCookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      eventName: '설정 DB 테스트 행사',
      eventStartDate: '2027-05-20',
      eventEndDate: '2027-05-21',
      defaultOpenTime: '10:00',
      defaultCloseTime: '15:00',
      appOpen: true,
      depositAccount: {
        id: accountId,
        bank: '설정테스트은행',
        accountNo: '111-2222-3333',
        holder: '설정테스트 학생회',
      },
      depositorNameRule: '{studentNo} {name}',
      depositorNameRuleWithCode: '{depositCode} {name}',
      chargeMin: 1000,
      chargeMax: null,
      balanceLimit: null,
      refundWindowHours: 24,
      dailyPaymentNoReset: true,
      blockOldQr: true,
      updatedAt: expect.any(String) as string,
      updatedBy: null,
    });
  });

  it('PATCH 는 값 · 수정자 · 관리 기록을 저장하고 공개 설정 캐시를 지운다', async () => {
    // 공개 설정을 한 번 읽어 10초 캐시를 채워요.
    const before = await request(app).get('/settings/public');
    expect(before.status).toBe(200);
    expect(body<{ eventName: string }>(before).eventName).toBe('설정 DB 테스트 행사');

    const res = await write('patch', '/admin/settings', {
      eventName: '2028 디지텍 바자회',
      eventStartDate: '2027-05-18',
      chargeMax: 50000,
      refundWindowHours: 12,
      blockOldQr: false,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      eventName: '2028 디지텍 바자회',
      eventStartDate: '2027-05-18',
      chargeMax: 50000,
      refundWindowHours: 12,
      blockOldQr: false,
      updatedBy: { adminId, name: '설정테스트관리자' },
    });

    const [row] = await settingsRow();
    expect(row).toMatchObject({
      event_name: '2028 디지텍 바자회',
      updated_by_admin_id: adminId,
      refund_window_hours: 12,
      block_old_qr: 0,
    });

    const [logs] = await connection.execute<RowDataPacket[]>(
      `SELECT action, actor_type, actor_admin_id, actor_role, target_type, target_id,
              before_value, after_value, request_id
       FROM audit_logs
       WHERE target_type = 'bazaar_settings' AND target_id = ?`,
      [settingsId],
    );
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: 'settings.update',
      actor_type: 'admin_account',
      actor_admin_id: adminId,
      actor_role: 'admin',
      target_type: 'bazaar_settings',
      target_id: settingsId,
      request_id: res.headers['x-request-id'],
    });
    expect(logs[0]?.before_value).toMatchObject({ eventName: '설정 DB 테스트 행사' });
    expect(logs[0]?.after_value).toMatchObject({ eventName: '2028 디지텍 바자회' });

    // 캐시를 지웠으니 공개 설정도 새 값을 읽어요.
    const after = await request(app).get('/settings/public');
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ eventName: '2028 디지텍 바자회' });
  });

  it('새 입금 계좌를 보내면 계좌를 만들고 설정이 그 계좌를 가리킨다', async () => {
    const res = await write('patch', '/admin/settings', {
      depositAccount: { bank: '국민은행', accountNo: '987-6543-21', holder: '디지텍 학생회' },
    });

    expect(res.status).toBe(200);
    const newId = body<{ depositAccount: { id: number } }>(res).depositAccount.id;
    expect(newId).not.toBe(accountId);
    expect(body<{ depositAccount: unknown }>(res).depositAccount).toMatchObject({
      bank: '국민은행',
      accountNo: '987-6543-21',
      holder: '디지텍 학생회',
    });

    const [accounts] = await connection.execute<RowDataPacket[]>(
      'SELECT id, created_by_admin_id, deleted_at FROM deposit_accounts WHERE id = ?',
      [newId],
    );
    expect(accounts[0]).toMatchObject({ created_by_admin_id: adminId, deleted_at: null });

    // 이전 계좌는 지우지 않고 이력으로 남겨요.
    const [old] = await connection.execute<RowDataPacket[]>(
      'SELECT deleted_at FROM deposit_accounts WHERE id = ?',
      [accountId],
    );
    expect(old[0]?.deleted_at).toBeNull();

    const [row] = await settingsRow();
    expect(row?.deposit_account_id).toBe(newId);
  });

  it('depositAccountId=null 이면 (앱을 닫고) 설정에서 계좌를 비운다', async () => {
    const res = await write('patch', '/admin/settings', {
      appOpen: false,
      depositAccountId: null,
    });

    expect(res.status).toBe(200);
    expect(body<{ depositAccount: unknown }>(res).depositAccount).toBeNull();
    const [row] = await settingsRow();
    expect(row?.deposit_account_id).toBeNull();
  });

  it('없는 계좌 id 는 400 이고 설정 · 관리 기록이 바뀌지 않는다', async () => {
    const res = await write('patch', '/admin/settings', { depositAccountId: 987654 });

    expect(res.status).toBe(400);
    expect((res.body as { fields: Record<string, string> }).fields.depositAccountId).toBeTruthy();

    const [row] = await settingsRow();
    expect(row?.deposit_account_id).toBe(accountId);
    const [logs] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM audit_logs WHERE target_type = 'bazaar_settings' AND target_id = ?`,
      [settingsId],
    );
    expect(logs).toHaveLength(0);
  });

  it('반장 계정은 403 NOT_ADMIN 이고 설정을 바꾸지 못한다', async () => {
    const leaderSession = await createAdminSession(leaderAdminId);

    const res = await request(app)
      .patch('/admin/settings')
      .set('Cookie', `sid=${leaderSession.sessionId}`)
      .set('Origin', ADMIN_WEB)
      .set('X-CSRF-Token', leaderSession.session.csrfToken)
      .send({ eventName: '반장이 바꿈' });

    expect(res.status).toBe(403);
    expect((res.body as { code: string }).code).toBe('NOT_ADMIN');
    const [row] = await settingsRow();
    expect(row?.event_name).toBe('설정 DB 테스트 행사');
  });

  it('GET /admin/group-mapping 은 그룹으로 연결된 명부 인원 수를 함께 돌려준다', async () => {
    const classId = await insertClass(3, 9);
    const classGroupId = await insertGoogleGroup('sdh2709@sdh.hs.kr', 'class', classId);
    const teacherGroupId = await insertGoogleGroup('teachers@sdh.hs.kr', 'teacher', null, '선생님');

    await connection.execute(
      `INSERT INTO school_members (email, name, member_type, class_id, source, google_group_id)
       VALUES (?, ?, 'student', ?, 'google_sync', ?)`,
      ['a@sdh.hs.kr', '가학생', classId, classGroupId],
    );

    const res = await request(app).get('/admin/group-mapping').set('Cookie', sessionCookie);

    expect(res.status).toBe(200);
    expect(body<{ classGroups: unknown[] }>(res).classGroups).toEqual([
      {
        class: { id: classId, grade: 3, classNo: 9, name: '3학년 9반' },
        groupEmail: 'sdh2709@sdh.hs.kr',
        lastMemberCount: 1,
      },
    ]);
    expect(body<{ teacherGroups: unknown[] }>(res).teacherGroups).toEqual([
      { groupEmail: 'teachers@sdh.hs.kr', displayName: '선생님', lastMemberCount: 0 },
    ]);

    // 선생님 그룹으로 연결된 명부 인원도 세요.
    await connection.execute(
      `INSERT INTO school_members (email, name, member_type, source, google_group_id)
       VALUES (?, ?, 'teacher', 'google_sync', ?)`,
      ['t@sdh.hs.kr', '김선생', teacherGroupId],
    );
    const again = await request(app).get('/admin/group-mapping').set('Cookie', sessionCookie);
    expect(
      body<{ teacherGroups: { lastMemberCount: number }[] }>(again).teacherGroups[0]
        ?.lastMemberCount,
    ).toBe(1);
  });

  it('PUT /admin/group-mapping 은 만들고 · 고치고 · 지우고, 바뀐 것마다 관리 기록을 남긴다', async () => {
    const classId = await insertClass(3, 9);
    const otherClassId = await insertClass(3, 10);
    const keepId = await insertGoogleGroup('sdh2709@sdh.hs.kr', 'class', classId);
    const removeId = await insertGoogleGroup('sdh2710@sdh.hs.kr', 'class', otherClassId);

    const res = await write('put', '/admin/group-mapping', {
      classGroups: [{ classId, groupEmail: 'sdh2709-new@sdh.hs.kr' }],
    });

    expect(res.status).toBe(200);
    expect(body<{ classGroups: unknown[] }>(res).classGroups).toHaveLength(1);
    expect(
      body<{ classGroups: { class: unknown; groupEmail: string }[] }>(res).classGroups[0],
    ).toMatchObject({
      class: { id: classId, grade: 3, classNo: 9, name: '3학년 9반' },
      groupEmail: 'sdh2709-new@sdh.hs.kr',
    });

    const [updated] = await connection.execute<RowDataPacket[]>(
      'SELECT group_email FROM google_groups WHERE id = ?',
      [keepId],
    );
    expect(updated[0]?.group_email).toBe('sdh2709-new@sdh.hs.kr');

    const [deleted] = await connection.execute<RowDataPacket[]>(
      'SELECT deleted_at FROM google_groups WHERE id = ?',
      [removeId],
    );
    expect(deleted[0]?.deleted_at).not.toBeNull();

    const [logs] = await connection.execute<RowDataPacket[]>(
      `SELECT action, target_id FROM audit_logs
       WHERE target_type = 'google_groups'
       ORDER BY id`,
    );
    expect(logs.map((log) => [String(log.action), Number(log.target_id)])).toEqual([
      ['google_group.update', keepId],
      ['google_group.delete', removeId],
    ]);
  });

  it('PUT 은 없는 반 · 이미 쓰는 이메일을 400 으로 막는다', async () => {
    const unknown = await write('put', '/admin/group-mapping', {
      classGroups: [{ classId: 987654, groupEmail: 'x@sdh.hs.kr' }],
    });
    expect(unknown.status).toBe(400);

    const classId = await insertClass(3, 9);
    await insertGoogleGroup('teachers@sdh.hs.kr', 'teacher', null, '선생님');

    const conflict = await write('put', '/admin/group-mapping', {
      classGroups: [{ classId, groupEmail: 'teachers@sdh.hs.kr' }],
    });
    expect(conflict.status).toBe(400);
    expect((conflict.body as { fields: Record<string, string> }).fields).toMatchObject({
      'classGroups.0.groupEmail': expect.any(String) as string,
    });
  });

  it('입금자명 규칙은 학생용에 {studentNo}, 코드용에 {depositCode} 를 각각 요구한다', async () => {
    // {name} 은 두 규칙 모두 선택이에요.
    const studentOnly = await write('patch', '/admin/settings', {
      depositorNameRule: '{studentNo}',
    });
    expect(studentOnly.status).toBe(200);
    expect(body<{ depositorNameRule: string }>(studentOnly).depositorNameRule).toBe('{studentNo}');

    const codeOnly = await write('patch', '/admin/settings', {
      depositorNameRuleWithCode: '{depositCode}',
    });
    expect(codeOnly.status).toBe(200);
    expect(body<{ depositorNameRuleWithCode: string }>(codeOnly).depositorNameRuleWithCode).toBe(
      '{depositCode}',
    );

    const nameOnly = await write('patch', '/admin/settings', { depositorNameRule: '{name}' });
    expect(nameOnly.status).toBe(400);
    expect(
      (nameOnly.body as { fields: Record<string, string> }).fields.depositorNameRule,
    ).toBeTruthy();

    // 코드용에 학생 식별자를 쓰면 400 이고 저장되지 않아요.
    const codeWithStudentNo = await write('patch', '/admin/settings', {
      depositorNameRuleWithCode: '{studentNo} {name}',
    });
    expect(codeWithStudentNo.status).toBe(400);
    expect(
      (codeWithStudentNo.body as { fields: Record<string, string> }).fields
        .depositorNameRuleWithCode,
    ).toBeTruthy();

    const [row] = await settingsRow();
    // 400 인 코드용 규칙은 저장되지 않아서 직전에 저장한 {depositCode} 그대로예요.
    expect(row?.depositor_name_rule_with_code).toBe('{depositCode}');
  });

  it('PATCH 는 최종 설정으로 운영 시간 · 한도 · 공개 계좌 조건을 확인하고 실패하면 아무것도 바꾸지 않는다', async () => {
    const [before] = await connection.execute<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM deposit_accounts WHERE deleted_at IS NULL',
    );
    const liveAccountCount = Number(before[0]?.n);

    // 1) 지금 종료 15:00 인데 시작만 16:00 으로
    const openTime = await write('patch', '/admin/settings', { defaultOpenTime: '16:00' });
    expect(openTime.status).toBe(400);
    expect(
      (openTime.body as { fields: Record<string, string> }).fields.defaultOpenTime,
    ).toBeTruthy();

    // 2) 유한한 balanceLimit < 유한한 chargeMax
    const limits = await write('patch', '/admin/settings', {
      chargeMax: 50000,
      balanceLimit: 10000,
    });
    expect(limits.status).toBe(400);
    expect((limits.body as { fields: Record<string, string> }).fields.balanceLimit).toBeTruthy();

    // 3) 앱을 공개한 상태에서 계좌만 비우기
    const cleared = await write('patch', '/admin/settings', { depositAccountId: null });
    expect(cleared.status).toBe(400);
    expect((cleared.body as { fields: Record<string, string> }).fields.depositAccount).toBeTruthy();

    // 설정 · 계좌 · 관리 기록이 그대로예요.
    const [row] = await settingsRow();
    expect(row).toMatchObject({
      default_open_time: '10:00:00',
      default_close_time: '15:00:00',
      charge_max: null,
      balance_limit: null,
      deposit_account_id: accountId,
    });
    const [accounts] = await connection.execute<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM deposit_accounts WHERE deleted_at IS NULL',
    );
    expect(Number(accounts[0]?.n)).toBe(liveAccountCount);
    const [logs] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM audit_logs WHERE target_type = 'bazaar_settings' AND target_id = ?`,
      [settingsId],
    );
    expect(logs).toHaveLength(0);

    // 조건을 맞추면 저장돼요. (시작 16:00 · 종료 18:00 · balanceLimit ≥ chargeMax)
    const ok = await write('patch', '/admin/settings', {
      defaultOpenTime: '16:00',
      defaultCloseTime: '18:00',
      chargeMax: 10000,
      balanceLimit: 10000,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ defaultOpenTime: '16:00', defaultCloseTime: '18:00' });
  });

  it('새 계좌가 아니라 살아 있는 같은 (은행, 계좌번호) 계좌가 있으면 새 행 없이 그 계좌를 고른다', async () => {
    // 예전에 쓰던 A 계좌를 만들고, 지금은 B 계좌로 바꿔 둬요.
    const [previous] = await connection.execute<ResultSetHeader>(
      'INSERT INTO deposit_accounts (bank_name, account_no, holder_name) VALUES (?, ?, ?)',
      ['신한은행', '110-222-333', '디지텍 학생회'],
    );
    const previousId = previous.insertId;
    const [replacement] = await connection.execute<ResultSetHeader>(
      'INSERT INTO deposit_accounts (bank_name, account_no, holder_name) VALUES (?, ?, ?)',
      ['국민은행', '999-888-777', '디지텍 학생회'],
    );
    await connection.execute('UPDATE bazaar_settings SET deposit_account_id = ? WHERE id = ?', [
      replacement.insertId,
      settingsId,
    ]);

    // A 계좌 정보를 다시 보내면 A 를 새로 만들지 않고 그 계좌를 골라요.
    const res = await write('patch', '/admin/settings', {
      depositAccount: { bank: '신한은행', accountNo: '110-222-333', holder: '디지텍 학생회' },
    });

    expect(res.status).toBe(200);
    expect(body<{ depositAccount: { id: number } }>(res).depositAccount.id).toBe(previousId);

    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM deposit_accounts
       WHERE bank_name = ? AND account_no = ? AND deleted_at IS NULL`,
      ['신한은행', '110-222-333'],
    );
    expect(rows).toHaveLength(1);

    const [row] = await settingsRow();
    expect(row?.deposit_account_id).toBe(previousId);
  });

  it('updatedBy.name 은 이름 없는 관리자 계정이면 이메일로 채운다', async () => {
    await connection.execute('UPDATE admin_accounts SET name = NULL WHERE id = ?', [adminId]);

    const res = await write('patch', '/admin/settings', { refundWindowHours: 6 });

    expect(res.status).toBe(200);
    expect(body<{ updatedBy: { adminId: number; name: string } }>(res).updatedBy).toEqual({
      adminId,
      name: ADMIN_EMAIL,
    });

    const get = await request(app).get('/admin/settings').set('Cookie', sessionCookie);
    expect(body<{ updatedBy: { name: string } }>(get).updatedBy.name).toBe(ADMIN_EMAIL);
  });

  it('살아 있는 설정이 없으면 500 INTERNAL 이다', async () => {
    await connection.execute('UPDATE bazaar_settings SET deleted_at = CURRENT_TIMESTAMP(3)');

    const res = await request(app).get('/admin/settings').set('Cookie', sessionCookie);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL', requestId: res.headers['x-request-id'] });
  });
});
