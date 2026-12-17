import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import type { AdminScope } from '../../src/models/admin-scope.model.js';
import type { CreateBoothBody } from '../../src/models/admin-booth.model.js';
import type { AdminActor } from '../../src/services/admin-booth.service.js';
import * as adminBoothService from '../../src/services/admin-booth.service.js';

/**
 * SRV-34: 부스 관리 (웹) — 실제 MySQL 8
 *
 * 부스 만들기부터 캐셔 교체 · QR 재발급 · 인쇄용 PDF 까지 한 흐름으로 확인해요.
 * - 만들기: 숨김 · 준비 중으로 시작, 부스 코드(숫자 6자리) · 인쇄 QR 함께 발급
 * - 같은 반에 부스를 둘 만들 수 없음 (409 CONFLICT)
 * - 목록은 담당 범위로 걸러요. (관리자 = 전체, 반장 = 담당 부스)
 * - 수정: `editedAt` 낙관적 잠금(409) · 운영 시간 검사(400)
 * - 캐셔: 목록 교체(해제 · 지정), 없는 회원은 400
 * - QR: 이전 QR 막기(설정 `block_old_qr`), 이력과 겹치지 않는 코드, PDF 는 A4 한 장
 */

/** 모든 부스를 담당하는 관리자 */
const ADMIN_SCOPE: AdminScope = {
  role: 'admin',
  all: true,
  boothIds: [],
  classIds: [],
  canReviewPayments: true,
  canReviewCharges: true,
};

const REQUEST_ORIGIN = 'https://bazaar.sdh.hs.kr';

/** 서비스가 던진 에러 (HttpError) 를 그대로 꺼내 확인해요. */
interface HttpFailure {
  status?: number;
  code?: string;
  message?: string;
  fields?: Record<string, string>;
  extra?: Record<string, unknown>;
}

async function failure(run: Promise<unknown>): Promise<HttpFailure> {
  try {
    await run;
  } catch (error) {
    return error as HttpFailure;
  }

  throw new Error('에러가 나지 않았어요.');
}

/** 부스 만들기 본문 (검증을 지난 값과 같은 모양 — 빠진 칸은 기본값) */
function boothBody(overrides: Partial<CreateBoothBody>): CreateBoothBody {
  return {
    name: '테스트 부스',
    category: '기타',
    type: 'normal',
    description: '',
    ...overrides,
  };
}

const createdBooths: number[] = [];
const createdUsers: number[] = [];
const createdMembers: number[] = [];
const createdClasses: number[] = [];

let adminId: number;
let actor: AdminActor;
let classId: number;
let leaderUserId: number;
let cashierUserId: number;
let cashier2UserId: number;

async function createClass(grade: number, classNo: number): Promise<number> {
  const [result] = await getPool().execute<ResultSetHeader>(
    'INSERT INTO classes (grade, class_no) VALUES (?, ?)',
    [grade, classNo],
  );
  createdClasses.push(result.insertId);
  return result.insertId;
}

async function createUser(
  name: string,
  options: { schoolMemberId?: number } = {},
): Promise<number> {
  const [result] = await getPool().execute<ResultSetHeader>(
    `INSERT INTO users (auth_provider, auth_subject, name, school_member_id)
     VALUES ('google', ?, ?, ?)`,
    [
      `admin-booth-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      name,
      options.schoolMemberId ?? null,
    ],
  );
  createdUsers.push(result.insertId);
  return result.insertId;
}

beforeAll(async () => {
  const pool = getPool();
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const [admin] = await pool.execute<ResultSetHeader>(
    `INSERT INTO admin_accounts (email, name, role, scope_all)
     VALUES (?, '부스 관리자', 'admin', TRUE)`,
    [`admin-booth-${unique}@sdh.hs.kr`],
  );
  adminId = admin.insertId;
  actor = { adminId, role: 'admin' };

  classId = await createClass(3, 9);

  // 반장 — school_members.is_class_leader 로 범위가 정해져요. (반장 화면 확인용)
  const [member] = await pool.execute<ResultSetHeader>(
    `INSERT INTO school_members (email, name, member_type, class_id, student_no, is_class_leader, source)
     VALUES (?, '부스 반장', 'student', ?, '3901', TRUE, 'manual')`,
    [`admin-booth-leader-${unique}@sdh.hs.kr`, classId],
  );
  createdMembers.push(member.insertId);
  leaderUserId = await createUser('부스 반장', { schoolMemberId: member.insertId });

  cashierUserId = await createUser('부스 캐셔');
  cashier2UserId = await createUser('부스 캐셔2');
});

afterAll(async () => {
  const pool = getPool();

  for (const boothId of createdBooths) {
    await pool.execute('DELETE FROM audit_logs WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM booth_qr_codes WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM booth_cashiers WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM booth_locations WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM menus WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM booths WHERE id = ?', [boothId]);
  }

  // 설정은 테스트가 바꿨을 수 있으니 되돌려요.
  await pool.execute(`UPDATE bazaar_settings SET block_old_qr = TRUE WHERE deleted_at IS NULL`);

  for (const userId of createdUsers) {
    await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
  }
  for (const memberId of createdMembers) {
    await pool.execute('DELETE FROM school_members WHERE id = ?', [memberId]);
  }
  await pool.execute('DELETE FROM audit_logs WHERE actor_admin_id = ?', [adminId]);
  await pool.execute('DELETE FROM admin_accounts WHERE id = ?', [adminId]);
  for (const id of createdClasses) {
    await pool.execute('DELETE FROM classes WHERE id = ?', [id]);
  }

  await closePool();
});

describe('부스 관리 (웹) 서비스 (DB)', () => {
  let boothId: number;
  let firstQrCode: string;

  it('부스를 만들면 숨김 · 준비 중으로 시작하고 부스 코드 · QR 을 함께 발급한다', async () => {
    const created = await adminBoothService.createBooth(
      boothBody({
        classId,
        name: '3-9 부스 테스트',
        category: '간식',
        description: '테스트 부스',
      }),
      actor,
      REQUEST_ORIGIN,
    );
    boothId = created.id;
    createdBooths.push(boothId);
    firstQrCode = created.activeQr?.code ?? '';

    expect(created).toMatchObject({
      id: boothId,
      name: '3-9 부스 테스트',
      category: '간식',
      type: 'normal',
      status: 'preparing',
      hidden: true,
      manualStatus: 'preparing',
      orderingPaused: false,
      location: null,
      minPrice: null,
      menuCount: 0,
      imageUrl: null,
      description: '테스트 부스',
      menus: [],
      board: null,
    });
    expect(created.class).toMatchObject({ id: classId, grade: 3, classNo: 9, name: '3학년 9반' });
    expect(created.boothCode).toMatch(/^\d{6}$/);
    // 운영 시간을 안 보냈으니 설정의 기본 운영 시간을 써요.
    expect(created.openTime).toMatch(/^\d{2}:\d{2}$/);
    expect(created.closeTime).toMatch(/^\d{2}:\d{2}$/);
    // 반장만 있고 캐셔는 아직 없어요.
    expect(created.staff).toEqual([
      {
        userId: leaderUserId,
        studentNo: '3901',
        name: '부스 반장',
        role: 'class_leader',
        className: '3학년 9반',
      },
    ]);
    expect(created.activeQr).not.toBeNull();
    expect(created.activeQr?.code).toMatch(/^[A-Z0-9]{10}$/);
    expect(created.activeQr?.printQrValue).toBe(
      `${REQUEST_ORIGIN}/q/${created.activeQr?.code}?src=print`,
    );
    expect(created.activeQr?.boardQrValue).toBe(
      `${REQUEST_ORIGIN}/q/${created.activeQr?.code}?src=board`,
    );
    expect(created.editedBy).toMatchObject({ adminId });
    expect(Number.isNaN(Date.parse(created.editedAt))).toBe(false);
  });

  it('같은 반에 부스를 또 만들면 409 CONFLICT', async () => {
    await expect(
      adminBoothService.createBooth(
        boothBody({ classId, name: '3-9 두 번째' }),
        actor,
        REQUEST_ORIGIN,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('반 부스에 classId 를 빠뜨리거나 특별 부스에 classId 를 보내면 400', async () => {
    const missingClass = await failure(
      adminBoothService.createBooth(boothBody({ name: '반 없는 부스' }), actor, REQUEST_ORIGIN),
    );
    expect(missingClass).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(missingClass.fields?.classId).toEqual(expect.any(String));

    const specialWithClass = await failure(
      adminBoothService.createBooth(
        boothBody({ classId, name: '특별 부스', type: 'special' }),
        actor,
        REQUEST_ORIGIN,
      ),
    );
    expect(specialWithClass).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(specialWithClass.fields?.classId).toEqual(expect.any(String));
  });

  it('운영 시작이 종료보다 늦으면 400', async () => {
    const invalidTimes = await failure(
      adminBoothService.createBooth(
        boothBody({
          name: '시간이 이상한 부스',
          type: 'special',
          openTime: '15:00',
          closeTime: '10:00',
        }),
        actor,
        REQUEST_ORIGIN,
      ),
    );

    expect(invalidTimes).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(invalidTimes.fields?.closeTime).toEqual(expect.any(String));
  });

  it('목록은 담당 범위로 거르고, 숨김 부스도 보여 준다', async () => {
    const all = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3-9 부스' },
      ADMIN_SCOPE,
    );
    expect(all.total).toBe(1);
    expect(all.items[0]).toMatchObject({ id: boothId, hidden: true, status: 'preparing' });

    // 반장은 담당 부스만 봐요.
    const scoped = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3-9 부스' },
      {
        ...ADMIN_SCOPE,
        role: 'class_leader',
        all: false,
        boothIds: [boothId],
        classIds: [classId],
      },
    );
    expect(scoped.items.map((item) => item.id)).toEqual([boothId]);

    const others = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3-9 부스' },
      { ...ADMIN_SCOPE, role: 'class_leader', all: false, boothIds: [], classIds: [] },
    );
    expect(others).toMatchObject({ total: 0, items: [] });

    // 숨김 필터
    const hiddenOnly = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3-9 부스', hidden: true },
      ADMIN_SCOPE,
    );
    expect(hiddenOnly.total).toBe(1);
    const publishedOnly = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3-9 부스', hidden: false },
      ADMIN_SCOPE,
    );
    expect(publishedOnly.total).toBe(0);
  });

  it('상세를 읽을 수 있고, 없는 부스는 404', async () => {
    const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    expect(detail).toMatchObject({
      id: boothId,
      hidden: true,
      menus: [],
      activeQr: { code: firstQrCode },
    });

    const notFound = await failure(adminBoothService.getBooth(999_999_999, REQUEST_ORIGIN));
    expect(notFound).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('부스 정보를 바꾸고, 오래된 editedAt 으로 저장하면 409 CONFLICT', async () => {
    const before = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);

    const updated = await adminBoothService.updateBooth(
      boothId,
      { name: '3-9 부스 (수정)', closeTime: '16:00', hidden: false },
      actor,
      REQUEST_ORIGIN,
    );
    expect(updated).toMatchObject({ name: '3-9 부스 (수정)', closeTime: '16:00', hidden: false });
    expect(updated.editedAt).not.toBe(before.editedAt);

    // 처음 읽었던 editedAt 으로 다시 저장하면 다른 사람이 먼저 저장한 것으로 봐요.
    const stale = await failure(
      adminBoothService.updateBooth(
        boothId,
        { name: '늦게 도착한 저장', editedAt: before.editedAt },
        actor,
        REQUEST_ORIGIN,
      ),
    );
    expect(stale).toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(stale.extra?.updatedAt).toEqual(expect.any(String));
    expect(stale.extra?.updatedBy).toEqual({ adminId, name: '부스 관리자' });

    // 지금 editedAt 으로는 저장돼요.
    const latest = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    const saved = await adminBoothService.updateBooth(
      boothId,
      { name: '3-9 부스 (최종)', editedAt: latest.editedAt },
      actor,
      REQUEST_ORIGIN,
    );
    expect(saved.name).toBe('3-9 부스 (최종)');
  });

  it('시작이 종료보다 늦는 수정은 400', async () => {
    const invalidTimes = await failure(
      adminBoothService.updateBooth(boothId, { openTime: '17:00' }, actor, REQUEST_ORIGIN),
    );

    expect(invalidTimes).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(invalidTimes.fields?.closeTime).toEqual(expect.any(String));
  });

  it('캐셔 목록을 통째로 바꾸고, 없는 회원은 400', async () => {
    const first = await adminBoothService.replaceCashiers(boothId, [cashierUserId], actor);
    expect(first.items.map((item) => [item.userId, item.role])).toEqual([
      [leaderUserId, 'class_leader'],
      [cashierUserId, 'cashier'],
    ]);

    const second = await adminBoothService.replaceCashiers(
      boothId,
      [cashierUserId, cashier2UserId],
      actor,
    );
    expect(second.items.map((item) => item.userId)).toEqual([
      leaderUserId,
      cashierUserId,
      cashier2UserId,
    ]);

    // 해제 — 다시 한 명만 남겨요.
    const third = await adminBoothService.replaceCashiers(boothId, [cashier2UserId], actor);
    expect(third.items.map((item) => item.userId)).toEqual([leaderUserId, cashier2UserId]);

    const unknownUser = await failure(
      adminBoothService.replaceCashiers(boothId, [cashier2UserId, 999_999_999], actor),
    );
    expect(unknownUser).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(unknownUser.fields?.userIds).toContain('999999999');

    // 상세의 staff 도 같은 목록이에요.
    const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    expect(detail.staff.map((item) => item.userId)).toEqual([leaderUserId, cashier2UserId]);
  });

  it('대표 사진을 남길 수 있다', async () => {
    const image = await adminBoothService.updateBoothImage(
      boothId,
      '/files/booths/test-cover.webp',
      actor,
    );
    expect(image).toEqual({ imageUrl: '/files/booths/test-cover.webp' });

    const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    expect(detail.imageUrl).toBe('/files/booths/test-cover.webp');
  });

  it('QR 을 다시 발급하면 이전 QR 을 막는다 (block_old_qr)', async () => {
    const issued = await adminBoothService.reissueQr(boothId, actor, REQUEST_ORIGIN);

    expect(issued.code).toMatch(/^[A-Z0-9]{10}$/);
    expect(issued.code).not.toBe(firstQrCode);
    expect(issued.previousCode).toBe(firstQrCode);
    expect(issued.previousBlocked).toBe(true);
    expect(issued.printQrValue).toBe(`${REQUEST_ORIGIN}/q/${issued.code}?src=print`);
    expect(issued.boardQrValue).toBe(`${REQUEST_ORIGIN}/q/${issued.code}?src=board`);

    const [rows] = await getPool().execute<
      (RowDataPacket & { code: string; deactivated_at: Date | null })[]
    >(`SELECT code, deactivated_at FROM booth_qr_codes WHERE booth_id = ? ORDER BY id`, [boothId]);
    expect(rows.map((row) => row.code)).toEqual([firstQrCode, issued.code]);
    expect(rows[0].deactivated_at).not.toBeNull();
    expect(rows[1].deactivated_at).toBeNull();

    // 상세의 activeQr 도 새 코드예요.
    const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    expect(detail.activeQr?.code).toBe(issued.code);
  });

  it('block_old_qr 이 꺼져 있으면 이전 QR 을 막지 않는다', async () => {
    await getPool().execute(
      'UPDATE bazaar_settings SET block_old_qr = FALSE WHERE deleted_at IS NULL',
    );
    try {
      const before = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
      const issued = await adminBoothService.reissueQr(boothId, actor, REQUEST_ORIGIN);

      expect(issued.previousBlocked).toBe(false);
      expect(issued.previousCode).toBe(before.activeQr?.code);

      const [rows] = await getPool().execute<
        (RowDataPacket & { code: string; deactivated_at: Date | null })[]
      >(
        `SELECT code, deactivated_at FROM booth_qr_codes
         WHERE booth_id = ? AND deactivated_at IS NULL
         ORDER BY id`,
        [boothId],
      );
      // 이전 활성 QR 과 새 QR 이 함께 살아 있어요.
      expect(rows.map((row) => row.code)).toEqual([before.activeQr?.code, issued.code]);
    } finally {
      await getPool().execute(
        'UPDATE bazaar_settings SET block_old_qr = TRUE WHERE deleted_at IS NULL',
      );
    }
  });

  it('인쇄용 QR PDF 를 만들고, QR 이 없는 부스는 404', async () => {
    const { filename, pdf } = await adminBoothService.getQrPdf(boothId, REQUEST_ORIGIN);

    expect(filename).toBe(`booth-${boothId}-qr.pdf`);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.byteLength).toBeGreaterThan(1000);

    // QR 을 하나도 발급하지 않은 부스
    const [rawBooth] = await getPool().execute<ResultSetHeader>(
      `INSERT INTO booths (name, category, manual_status, hidden, open_time, close_time, booth_code)
       VALUES ('QR 없는 부스', '기타', 'preparing', TRUE, '10:00:00', '15:00:00', ?)`,
      [String(800_000 + Math.floor(Math.random() * 99_999))],
    );
    createdBooths.push(rawBooth.insertId);

    await expect(
      adminBoothService.getQrPdf(rawBooth.insertId, REQUEST_ORIGIN),
    ).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });

  it('부스 만들기 · 수정 · 캐셔 · QR 관리 기록을 남긴다', async () => {
    const [rows] = await getPool().execute<(RowDataPacket & { action: string })[]>(
      `SELECT DISTINCT action FROM audit_logs WHERE booth_id = ? ORDER BY action`,
      [boothId],
    );
    expect(rows.map((row) => row.action)).toEqual([
      'booth.cashier_update',
      'booth.create',
      'booth.image_update',
      'booth.qr_reissue',
      'booth.update',
    ]);
  });
});
