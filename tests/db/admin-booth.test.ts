import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import type { AdminScope } from '../../src/models/admin-scope.model.js';
import type { CreateBoothBody, UpdateBoothBody } from '../../src/models/admin-booth.model.js';
import type { AdminActor } from '../../src/services/admin-booth.service.js';
import * as adminBoothService from '../../src/services/admin-booth.service.js';
import { sseHub } from '../../src/middlewares/sse.js';
import { boardStreamChannel } from '../../src/models/board.model.js';

/**
 * SRV-34: 부스 관리 (웹) — 실제 MySQL 8
 *
 * 부스 만들기부터 캐셔 교체 · QR 재발급 · 인쇄용 PDF 까지 한 흐름으로 확인해요.
 * PR #52 리뷰에서 요청한 것도 함께 봐요.
 * - 만들기: 숨김 · 준비 중으로 시작, 부스 코드(숫자 6자리) · 인쇄 QR 함께 발급
 * - 목록: `grade` 필터 · 부스 이름 · 반 이름 검색 (total 도 같은 조건), 필수 응답 필드
 * - 수정: 필수 `updatedAt` 낙관적 잠금(409) · 합친 결과의 반 · 종류 · 추천 순서 검증(400)
 * - 위치: 살아 있는 위치 행은 부스당 하나 (ERD 규칙 30)
 * - 캐셔: 반장은 booth_cashiers 에 넣지 않음 · 10명 상한 · 사용자 → 부스 잠금 순서
 * - QR: 설정과 상관없이 새 QR 만 활성 (ERD 규칙 28)
 * - 메뉴판: 운영 시간 · 숨김 변경 뒤 `board:{id}` 에 `booth.status`
 * - 관리 기록: 바뀐 키의 실제 값 · 부스 대상
 * - 인쇄 PDF: A5 한 장 · 한글 부스 이름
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
const createdBuildings: number[] = [];
const createdFloors: number[] = [];

let adminId: number;
let actor: AdminActor;
let classId: number;
let leaderUserId: number;
let cashierUserId: number;
let cashier2UserId: number;
let floorId: number;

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

/** 지금 저장된 값 (수정 요청의 `updatedAt` 으로 되돌려 보낼 때 써요) */
async function tokenOf(boothId: number): Promise<string> {
  return (await adminBoothService.getBooth(boothId, REQUEST_ORIGIN)).updatedAt;
}

/** 수정 본문 — 필수 `updatedAt` 을 채워요. */
async function patchBody(boothId: number, body: Omit<UpdateBoothBody, 'updatedAt'>) {
  return { updatedAt: await tokenOf(boothId), ...body };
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

  // 위치 수정용 건물 · 층 (마이그레이션은 지도 데이터를 넣지 않아요)
  const [building] = await pool.execute<ResultSetHeader>(
    'INSERT INTO buildings (name, sort_order) VALUES (?, 11)',
    [`부스관리건물${unique}`.slice(0, 20)],
  );
  createdBuildings.push(building.insertId);

  const [floor] = await pool.execute<ResultSetHeader>(
    `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m)
     VALUES (?, 2, ?, '/files/maps/admin-booth-test.webp', 80, 24)`,
    [building.insertId, `부스관리2층${unique}`.slice(0, 20)],
  );
  floorId = floor.insertId;
  createdFloors.push(floorId);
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
  for (const id of createdFloors) {
    await pool.execute('DELETE FROM floors WHERE id = ?', [id]);
  }
  for (const id of createdBuildings) {
    await pool.execute('DELETE FROM buildings WHERE id = ?', [id]);
  }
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
    expect(created.staffCount).toBe(1);
    expect(created.activeQr).not.toBeNull();
    expect(created.activeQr?.code).toMatch(/^[A-Z0-9]{10}$/);
    expect(created.activeQr?.printQrValue).toBe(
      `${REQUEST_ORIGIN}/q/${created.activeQr?.code}?src=print`,
    );
    expect(created.activeQr?.boardQrValue).toBe(
      `${REQUEST_ORIGIN}/q/${created.activeQr?.code}?src=board`,
    );
    // 외부 필드 이름은 updatedAt · updatedBy 예요. (DB 는 edited_at)
    expect(created.updatedBy).toMatchObject({ adminId });
    expect(Number.isNaN(Date.parse(created.updatedAt))).toBe(false);
    expect(created).not.toHaveProperty('editedAt');
    expect(created).not.toHaveProperty('editedBy');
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

  it('목록 항목에 boothCode · staffCount · updatedAt 이 다 있다', async () => {
    const list = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3-9 부스' },
      ADMIN_SCOPE,
    );

    expect(list.items[0].boothCode).toMatch(/^\d{6}$/);
    expect(list.items[0].staffCount).toBe(1);
    expect(typeof list.items[0].updatedAt).toBe('string');
    expect(list.items[0]).toMatchObject({
      hidden: true,
      orderingPaused: false,
      manualStatus: 'preparing',
    });
  });

  it('grade 필터는 그 학년 반 부스만 주고, total 도 같은 조건이에요', async () => {
    // 2학년 반 부스(특별 부스 포함)를 따로 만들어요.
    const otherClassId = await createClass(2, 1);
    const other = await adminBoothService.createBooth(
      boothBody({ classId: otherClassId, name: '2-1 다른 부스' }),
      actor,
      REQUEST_ORIGIN,
    );
    createdBooths.push(other.id);

    const special = await adminBoothService.createBooth(
      boothBody({ name: '특별 무대 부스', type: 'special' }),
      actor,
      REQUEST_ORIGIN,
    );
    createdBooths.push(special.id);

    const grade2 = await adminBoothService.listBooths(
      { page: 1, size: 100, grade: 2 },
      ADMIN_SCOPE,
    );
    expect(grade2.items.map((item) => item.id)).toContain(other.id);
    expect(grade2.items.map((item) => item.id)).not.toContain(boothId);
    // 특별 부스는 반이 없어서 학년 거르기에서 빠져요.
    expect(grade2.items.map((item) => item.id)).not.toContain(special.id);
    expect(grade2.total).toBe(grade2.items.length);

    const grade3 = await adminBoothService.listBooths(
      { page: 1, size: 100, grade: 3 },
      ADMIN_SCOPE,
    );
    expect(grade3.items.map((item) => item.id)).toContain(boothId);
    expect(grade3.items.map((item) => item.id)).not.toContain(other.id);
    expect(grade3.total).toBe(grade3.items.length);
  });

  it('부스 이름 · 반 이름 · 부스 코드로 찾을 수 있다', async () => {
    const byClassName = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3학년 9반' },
      ADMIN_SCOPE,
    );
    expect(byClassName.items.map((item) => item.id)).toContain(boothId);
    expect(byClassName.total).toBe(byClassName.items.length);

    const byShortClassName = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '3-9' },
      ADMIN_SCOPE,
    );
    expect(byShortClassName.items.map((item) => item.id)).toContain(boothId);

    const byName = await adminBoothService.listBooths(
      { page: 1, size: 100, q: '부스 테스트' },
      ADMIN_SCOPE,
    );
    expect(byName.items.map((item) => item.id)).toEqual([boothId]);

    const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    const byCode = await adminBoothService.listBooths(
      { page: 1, size: 100, q: detail.boothCode },
      ADMIN_SCOPE,
    );
    expect(byCode.items.map((item) => item.id)).toContain(boothId);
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

  it('부스 정보를 바꾸고, 오래된 updatedAt 으로 저장하면 409 CONFLICT', async () => {
    const before = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);

    const updated = await adminBoothService.updateBooth(
      boothId,
      { updatedAt: before.updatedAt, name: '3-9 부스 (수정)', closeTime: '16:00', hidden: false },
      actor,
      REQUEST_ORIGIN,
    );
    expect(updated).toMatchObject({ name: '3-9 부스 (수정)', closeTime: '16:00', hidden: false });
    expect(updated.updatedAt).not.toBe(before.updatedAt);
    expect(updated.updatedBy).toMatchObject({ adminId });

    // 처음 읽었던 updatedAt 으로 다시 저장하면 다른 사람이 먼저 저장한 것으로 봐요.
    const stale = await failure(
      adminBoothService.updateBooth(
        boothId,
        { updatedAt: before.updatedAt, name: '늦게 도착한 저장' },
        actor,
        REQUEST_ORIGIN,
      ),
    );
    expect(stale).toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(stale.extra?.updatedAt).toEqual(expect.any(String));
    expect(stale.extra?.updatedBy).toEqual({ adminId, name: '부스 관리자' });

    // 지금 updatedAt 으로는 저장돼요.
    const latest = await tokenOf(boothId);
    const saved = await adminBoothService.updateBooth(
      boothId,
      { updatedAt: latest, name: '3-9 부스 (최종)' },
      actor,
      REQUEST_ORIGIN,
    );
    expect(saved.name).toBe('3-9 부스 (최종)');
  });

  it('시작이 종료보다 늦는 수정은 400', async () => {
    const invalidTimes = await failure(
      adminBoothService.updateBooth(
        boothId,
        await patchBody(boothId, { openTime: '17:00' }),
        actor,
        REQUEST_ORIGIN,
      ),
    );

    expect(invalidTimes).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(invalidTimes.fields?.closeTime).toEqual(expect.any(String));
  });

  it('반 · 종류 · 추천 순서는 보낸 값과 기존 값을 합친 결과로 검증한다 (ERD 규칙 26)', async () => {
    // 반이 있는 부스의 type 만 special 로 바꾸면 400 (반이 남아요)
    const typeOnly = await failure(
      adminBoothService.updateBooth(
        boothId,
        await patchBody(boothId, { type: 'special' }),
        actor,
        REQUEST_ORIGIN,
      ),
    );
    expect(typeOnly).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(typeOnly.fields?.classId).toEqual(expect.any(String));

    // 반 없는 특별 부스의 classId 만 바꾸면 400 (반 없는 특별 부스 규칙은 그대로)
    const special = await adminBoothService.createBooth(
      boothBody({ name: '검증용 특별 부스', type: 'special' }),
      actor,
      REQUEST_ORIGIN,
    );
    createdBooths.push(special.id);

    const classOnly = await failure(
      adminBoothService.updateBooth(
        special.id,
        await patchBody(special.id, { classId }),
        actor,
        REQUEST_ORIGIN,
      ),
    );
    expect(classOnly).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(classOnly.fields?.classId).toEqual(expect.any(String));

    // 일반 부스에 추천 순서는 400
    const featuredOnNormal = await failure(
      adminBoothService.updateBooth(
        boothId,
        await patchBody(boothId, { featuredOrder: 1 }),
        actor,
        REQUEST_ORIGIN,
      ),
    );
    expect(featuredOnNormal).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(featuredOnNormal.fields?.featuredOrder).toEqual(expect.any(String));

    // 특별 부스에는 추천 순서를 정할 수 있어요.
    const featured = await adminBoothService.updateBooth(
      special.id,
      await patchBody(special.id, { featuredOrder: 2 }),
      actor,
      REQUEST_ORIGIN,
    );
    expect(featured.featuredOrder).toBe(2);
    expect(featured.type).toBe('special');
  });

  it('위치를 두 번 수정해도 살아 있는 위치 행은 하나다 (ERD 규칙 30)', async () => {
    await adminBoothService.updateBooth(
      boothId,
      await patchBody(boothId, { location: { floorId, x: 0.4, y: 0.3 } }),
      actor,
      REQUEST_ORIGIN,
    );
    const afterFirst = await adminBoothService.updateBooth(
      boothId,
      await patchBody(boothId, { location: { floorId, x: 0.5, y: 0.6 } }),
      actor,
      REQUEST_ORIGIN,
    );

    const [rows] = await getPool().execute<(RowDataPacket & { id: number })[]>(
      'SELECT id FROM booth_locations WHERE booth_id = ? AND deleted_at IS NULL',
      [boothId],
    );
    expect(rows).toHaveLength(1);
    expect(afterFirst.location).toMatchObject({ floorId, x: 0.5, y: 0.6 });

    // 위치를 지우면 살아 있는 위치가 남지 않아요.
    const cleared = await adminBoothService.updateBooth(
      boothId,
      await patchBody(boothId, { location: null }),
      actor,
      REQUEST_ORIGIN,
    );
    const [liveRows] = await getPool().execute<RowDataPacket[]>(
      'SELECT id FROM booth_locations WHERE booth_id = ? AND deleted_at IS NULL',
      [boothId],
    );
    expect(liveRows).toHaveLength(0);
    expect(cleared.location).toBeNull();
  });

  it('수정 기록은 바뀐 키의 실제 전후 값을 남긴다', async () => {
    const before = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);

    await adminBoothService.updateBooth(
      boothId,
      await patchBody(boothId, { description: '설명을 바꿨어요' }),
      actor,
      REQUEST_ORIGIN,
    );

    const [rows] = await getPool().execute<
      (RowDataPacket & { before_value: unknown; after_value: unknown })[]
    >(
      `SELECT before_value, after_value
       FROM audit_logs
       WHERE booth_id = ? AND action = 'booth.update'
       ORDER BY id DESC
       LIMIT 1`,
      [boothId],
    );

    // mysql2 는 JSON 칸을 문자열로 줄 수 있어요.
    const parse = (value: unknown) =>
      typeof value === 'string'
        ? (JSON.parse(value) as Record<string, unknown>)
        : (value as Record<string, unknown>);

    expect(parse(rows[0].before_value)).toEqual({ description: before.description });
    expect(parse(rows[0].after_value)).toEqual({ description: '설명을 바꿨어요' });
  });

  it('운영 시간 · 숨김을 바꾸면 메뉴판에 booth.status 를 보낸다', async () => {
    const channel = boardStreamChannel(boothId);
    const marker = sseHub.currentId();

    await adminBoothService.updateBooth(
      boothId,
      await patchBody(boothId, { manualStatus: 'open', closeTime: '15:00' }),
      actor,
      REQUEST_ORIGIN,
    );

    const events = sseHub.missedSince(channel, marker) ?? [];
    const status = events.find((event) => event.event === 'booth.status');

    expect(status).toBeDefined();
    const data = status?.data as Record<string, unknown>;
    expect(data.boothId).toBe(boothId);
    expect(typeof data.status).toBe('string');
    expect(data.orderingPaused).toBe(false);
    expect(data.closeTime).toBe('15:00');

    // 설명만 바꾸면 메뉴판에 보낼 게 없어요.
    const afterOnly = sseHub.currentId();
    await adminBoothService.updateBooth(
      boothId,
      await patchBody(boothId, { description: '메뉴판과 상관없는 설명' }),
      actor,
      REQUEST_ORIGIN,
    );
    const laterEvents = sseHub.missedSince(channel, afterOnly) ?? [];
    expect(laterEvents.some((event) => event.event === 'booth.status')).toBe(false);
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
    expect(detail.staffCount).toBe(2);
  });

  it('반장은 캐셔로 보내도 booth_cashiers 에 넣지 않는다', async () => {
    await adminBoothService.replaceCashiers(boothId, [leaderUserId, cashierUserId], actor);

    const [rows] = await getPool().execute<(RowDataPacket & { user_id: number })[]>(
      'SELECT user_id FROM booth_cashiers WHERE booth_id = ? AND deleted_at IS NULL',
      [boothId],
    );
    expect(rows.map((row) => row.user_id)).toEqual([cashierUserId]);

    // 응답에는 반장이 한 번만 들어가요.
    const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    expect(detail.staff.map((item) => [item.userId, item.role])).toEqual([
      [leaderUserId, 'class_leader'],
      [cashierUserId, 'cashier'],
    ]);
  });

  it('캐셔 지정과 탈퇴가 겹치면 사용자를 먼저 잠그고 살아 있는지 확인한다 (ERD 규칙 33)', async () => {
    const leavingUserId = await createUser('곧 탈퇴할 회원');
    const blocker = await getPool().getConnection();

    try {
      // 다른 연결이 사용자 행을 잠그고 있어요. (탈퇴 처리 중)
      await blocker.beginTransaction();
      await blocker.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [leavingUserId]);

      const pending = failure(adminBoothService.replaceCashiers(boothId, [leavingUserId], actor));

      // 잠금을 기다리는 사이 회원을 soft delete 하고 잠금을 풀어요.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await blocker.execute('UPDATE users SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
        leavingUserId,
      ]);
      await blocker.commit();

      const result = await pending;
      expect(result).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
      expect(result.fields?.userIds).toContain(String(leavingUserId));
    } finally {
      if (blocker.connection) {
        await blocker.rollback().catch(() => undefined);
      }
      blocker.release();
    }

    const [rows] = await getPool().execute<(RowDataPacket & { user_id: number })[]>(
      'SELECT user_id FROM booth_cashiers WHERE booth_id = ? AND user_id = ? AND deleted_at IS NULL',
      [boothId, leavingUserId],
    );
    expect(rows).toHaveLength(0);
  });

  it('캐셔 관리 기록은 부스 대상으로 남는다', async () => {
    const [rows] = await getPool().execute<
      (RowDataPacket & { target_type: string | null; target_id: number | null })[]
    >(
      `SELECT target_type, target_id
       FROM audit_logs
       WHERE booth_id = ? AND action = 'booth.cashier_update'
       ORDER BY id DESC
       LIMIT 1`,
      [boothId],
    );
    expect(rows[0]).toMatchObject({ target_type: 'booths', target_id: boothId });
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

  it('QR 을 다시 발급하면 새 QR 만 활성으로 남긴다 (block_old_qr)', async () => {
    const before = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    const issued = await adminBoothService.reissueQr(boothId, actor, REQUEST_ORIGIN);

    expect(issued.code).toMatch(/^[A-Z0-9]{10}$/);
    expect(issued.code).not.toBe(before.activeQr?.code);
    expect(issued.previousCode).toBe(before.activeQr?.code);
    expect(issued.previousBlocked).toBe(true);
    expect(issued.printQrValue).toBe(`${REQUEST_ORIGIN}/q/${issued.code}?src=print`);
    expect(issued.boardQrValue).toBe(`${REQUEST_ORIGIN}/q/${issued.code}?src=board`);

    const [rows] = await getPool().execute<
      (RowDataPacket & { code: string; deactivated_at: Date | null })[]
    >(`SELECT code, deactivated_at FROM booth_qr_codes WHERE booth_id = ? ORDER BY id`, [boothId]);
    const active = rows.filter((row) => row.deactivated_at === null);
    expect(active.map((row) => row.code)).toEqual([issued.code]);

    // 상세의 activeQr 도 새 코드예요.
    const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
    expect(detail.activeQr?.code).toBe(issued.code);
  });

  it('block_old_qr 이 꺼져 있어도 부스당 활성 QR 은 하나다', async () => {
    await getPool().execute(
      'UPDATE bazaar_settings SET block_old_qr = FALSE WHERE deleted_at IS NULL',
    );
    try {
      const before = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
      const issued = await adminBoothService.reissueQr(boothId, actor, REQUEST_ORIGIN);

      // 이전 QR 로 결제할 수 있는지는 설정이 정해요. (활성 이력은 새 QR 하나)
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
      expect(rows.map((row) => row.code)).toEqual([issued.code]);

      // 상세의 activeQr 도 새 코드 하나예요.
      const detail = await adminBoothService.getBooth(boothId, REQUEST_ORIGIN);
      expect(detail.activeQr?.code).toBe(issued.code);
    } finally {
      await getPool().execute(
        'UPDATE bazaar_settings SET block_old_qr = TRUE WHERE deleted_at IS NULL',
      );
    }
  });

  it('인쇄용 QR PDF 는 A5 한 장이고, QR 이 없는 부스는 404', async () => {
    const { filename, pdf } = await adminBoothService.getQrPdf(boothId, REQUEST_ORIGIN);

    expect(filename).toBe(`booth-${boothId}-qr.pdf`);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // A5 한 장 (420 × 595pt 부근) — 페이지 크기로 확인해요.
    const document = await PDFDocument.load(pdf);
    expect(document.getPageCount()).toBe(1);
    const { width, height } = document.getPage(0).getSize();
    expect(width).toBeCloseTo(419.5, 0);
    expect(height).toBeCloseTo(595.3, 0);
    // 한글 폰트(나눔고딕)를 넣었어요. (파일이 글자만 있는 PDF 보다 커요)
    expect(pdf.byteLength).toBeGreaterThan(100_000);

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
