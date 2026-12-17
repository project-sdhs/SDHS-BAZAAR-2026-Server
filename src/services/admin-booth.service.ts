import { randomInt } from 'node:crypto';

import type { PoolConnection } from 'mysql2/promise';

import { getOrderQrOrigin } from '../config/order-qr.js';
import { withTransaction } from '../db/transaction.js';
import type { AdminRole } from '../models/admin-account.model.js';
import type { AuditActor } from '../models/audit-log.model.js';
import type { AdminScope } from '../models/admin-scope.model.js';
import {
  boothQrValue,
  BOOTH_CASHIERS_MAX,
  type AdminBoothActiveQr,
  type AdminBoothCashiers,
  type AdminBoothDetail,
  type AdminBoothImage,
  type AdminBoothList,
  type AdminBoothListQuery,
  type AdminBoothQrIssue,
  type CreateBoothBody,
  type UpdateBoothBody,
} from '../models/admin-booth.model.js';
import { boardStreamChannel } from '../models/board.model.js';
import type { BoothStatus } from '../models/booth-detail.model.js';
import { insertAuditLog } from '../repositories/audit-log.repository.js';
import * as adminBoothRepository from '../repositories/admin-booth.repository.js';
import type { AdminBoothRow } from '../repositories/admin-booth.repository.js';
import { lockSingleton } from '../repositories/bazaar-settings.repository.js';
import { sseHub } from '../middlewares/sse.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalServerError,
  NotFoundError,
} from '../utils/http-error.js';
import { buildBoothQrPdf } from './booth-qr-pdf.service.js';
import { computeBoothStatus } from './booth-operation.service.js';

/**
 * SRV-34: 백오피스 부스 관리 서비스
 *
 * - 목록 · 상세는 담당 범위(`AdminScope`)를 지켜요. 관리자 · 선생님은 전체, 반장은 담당 부스만이에요.
 *   (다른 부스를 콕 집어 물으면 403 FORBIDDEN — `requireAdminBooth`)
 * - 반장이 바꿀 수 없는 칸(반 · 종류 · 공개 · 운영 상태 · 추천 순서)은 403 FORBIDDEN 이에요.
 * - 부스 만들기 · 사진 · 캐셔 · QR 은 부스 행을 잠그고 한 트랜잭션에서 처리해요.
 *   잠그는 순서는 설정 행 → (사용자) → 반 → 부스 로 모든 경로가 같아요. (ERD 규칙 2 · 28 · 33)
 *   캐셔 지정은 지정할 사용자를 `id` 순으로 먼저 잠그고 살아 있는지 확인한 뒤 부스를 잠가요.
 *   관리 기록(booth.create · booth.update · booth.image_update · booth.cashier_update · booth.qr_reissue)을
 *   같은 트랜잭션에 남겨요. (SRV-14)
 * - QR 재발급은 새 QR 을 활성으로, 이전 QR 을 비활성으로 남겨 부스당 활성 QR 을 하나로 유지해요.
 *   (ERD 규칙 28 — 이전 QR 로 결제할 수 있는지는 설정 `block_old_qr` 이 정해요)
 * - 커밋이 끝난 뒤에만 SSE 를 보내요. (`board:{부스 id}` 의 `qr.reissued` · `booth.status` — SRV-17 채널 규칙)
 */

/** 요청을 보낸 관리자 (requireAdminSession · loadAdminScope 를 지난 값) */
export interface AdminActor {
  adminId: number;
  role: AdminRole;
  /** 로그를 찾을 때 쓰는 요청 id (있으면 관리 기록에 남겨요) */
  requestId?: string | undefined;
}

/** 부스 코드 · QR 코드를 다시 뽑아 보는 횟수 (난수라 실제로는 거의 겹치지 않아요) */
const CODE_ISSUE_ATTEMPTS = 10;

/** 요청이 들어온 주소. QR 을 만들 때 .env 의 ORDER_QR_WEB_ORIGIN 이 없으면 이 값을 써요. */
export type RequestOrigin = string | null;

function actorOf(actor: AdminActor): AuditActor {
  return { type: 'admin_account', adminId: actor.adminId, role: actor.role };
}

/** 운영 기록 · 관리 기록에 쓸 값이에요. (audit insert 에 requestId 는 선택) */
function auditOf(actor: AdminActor) {
  return {
    actor: actorOf(actor),
    ...(actor.requestId ? { requestId: actor.requestId } : {}),
  };
}

/** 부스 코드 — 숫자 6자리 (메뉴판 연결이 이 코드로 부스를 찾아요 — SRV-32) */
function randomBoothCode(): string {
  return String(randomInt(100_000, 1_000_000));
}

/** QR 코드 — 영문 · 숫자 10자리 (migrations/026 의 VARCHAR(10)) */
function randomQrCode(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  for (let index = 0; index < 10; index += 1) {
    code += alphabet[randomInt(0, alphabet.length)];
  }
  return code;
}

/** 겹치지 않는 부스 코드를 뽑아요. (지운 부스의 코드도 피해요) */
async function issueBoothCode(connection: PoolConnection): Promise<string> {
  for (let attempt = 0; attempt < CODE_ISSUE_ATTEMPTS; attempt += 1) {
    const code = randomBoothCode();
    if (!(await adminBoothRepository.boothCodeExists(code, connection))) {
      return code;
    }
  }

  throw new InternalServerError({
    code: 'BOOTH_CODE_GENERATION_FAILED',
    message: '부스 코드를 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.',
  });
}

/**
 * 겹치지 않는 QR 코드를 발급해요.
 * ERD 규칙 28 — 이전에 발급한 QR 어느 것과도(다른 부스 포함) 겹치면 다시 뽑아요.
 */
async function issueQrCode(
  connection: PoolConnection,
  boothId: number,
  adminId: number,
): Promise<{ id: number; code: string; issuedAt: Date }> {
  for (let attempt = 0; attempt < CODE_ISSUE_ATTEMPTS; attempt += 1) {
    const code = randomQrCode();

    if (await adminBoothRepository.qrCodeInHistory(connection, code)) {
      continue;
    }

    const issued = await adminBoothRepository.insertQrCode(connection, boothId, code, adminId);

    return { ...issued, code };
  }

  throw new InternalServerError({
    code: 'QR_CODE_GENERATION_FAILED',
    message: 'QR 코드를 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.',
  });
}

/** 운영 시작 시간이 종료 시간보다 빨라야 해요. (같으면 하루 종일도 아니고 0분 운영이라 막아요) */
function assertTimes(openTime: string, closeTime: string): void {
  if (openTime >= closeTime) {
    throw new BadRequestError({
      fields: { closeTime: 'closeTime 은 openTime 보다 늦어야 해요.' },
      message: '운영 시간을 확인해 주세요.',
    });
  }
}

/** .env 의 배포 웹 주소를 먼저 쓰고, 없으면 요청이 들어온 주소를 써요. (SRV-32 와 같은 규칙) */
function qrOrigin(requestOrigin: RequestOrigin): string {
  const origin = getOrderQrOrigin() ?? requestOrigin;

  if (origin === null) {
    throw new InternalServerError({
      code: 'ORDER_QR_ORIGIN_MISSING',
      message: 'QR 주소(ORDER_QR_WEB_ORIGIN)가 설정되지 않았어요.',
    });
  }

  return origin;
}

/** 상세 응답의 activeQr. 인쇄 · 메뉴판 값을 함께 줘서 화면이 QR 을 바로 그릴 수 있게 해요. */
function activeQrOf(
  row: AdminBoothRow,
  qr: { code: string; issuedAt: Date } | null,
  requestOrigin: RequestOrigin,
): AdminBoothActiveQr | null {
  if (qr === null) {
    return null;
  }

  // 주소 설정이 없으면(로컬 · 테스트) 값은 null 이고, 코드만 내려줘요.
  const origin = getOrderQrOrigin() ?? requestOrigin;

  return {
    code: qr.code,
    printQrValue: origin === null ? null : boothQrValue(origin, qr.code, 'print'),
    boardQrValue: origin === null ? null : boothQrValue(origin, qr.code, 'board'),
    issuedAt: qr.issuedAt.toISOString(),
  };
}

/** 부스 상세 (GET /admin/booths/{id} · 만들기 · 수정 응답 — `updatedAt` · `updatedBy`) */
async function readDetail(
  boothId: number,
  requestOrigin: RequestOrigin,
): Promise<AdminBoothDetail> {
  const row = await adminBoothRepository.findAdminBooth(boothId);
  if (!row) {
    throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
  }

  const [staff, menus, qr, board] = await Promise.all([
    adminBoothRepository.findAdminStaff(boothId, row.class_id),
    adminBoothRepository.findBoothMenus(boothId),
    adminBoothRepository.findActiveQr(boothId),
    adminBoothRepository.findBoardDevice(boothId),
  ]);

  return {
    ...adminBoothRepository.toAdminBoothListItem(row),
    description: row.description,
    staff,
    board,
    featuredOrder: row.featured_order,
    pausedAt: row.paused_at === null ? null : row.paused_at.toISOString(),
    menus,
    activeQr: activeQrOf(row, qr, requestOrigin),
    updatedBy: adminBoothRepository.toAdminBoothEditor(row),
  };
}

/** 부스 목록 (GET /admin/booths). 반장은 담당 부스만 봐요. */
export async function listBooths(
  query: AdminBoothListQuery,
  scope: AdminScope,
): Promise<AdminBoothList> {
  const { total, rows } = await adminBoothRepository.findAdminBooths({
    page: query.page,
    size: query.size,
    grade: query.grade,
    classId: query.classId,
    hidden: query.hidden,
    q: query.q,
    boothIds: scope.all ? null : scope.boothIds,
  });

  const now = new Date();

  return {
    page: query.page,
    size: query.size,
    total,
    items: rows.map((row) => adminBoothRepository.toAdminBoothListItem(row, now)),
  };
}

/** 부스 하나 (GET /admin/booths/{id}) */
export function getBooth(boothId: number, requestOrigin: RequestOrigin): Promise<AdminBoothDetail> {
  return readDetail(boothId, requestOrigin);
}

/**
 * 부스 만들기 (POST /admin/booths)
 *
 * - 숨김 · 준비 중으로 시작하고, 부스 코드와 인쇄 QR 을 함께 발급해요. (API 문서 POST 응답)
 * - 반 부스는 그 반에 부스가 하나만 있을 수 있어요. 이미 있으면 409 CONFLICT 예요.
 *   (같은 반의 부스 만들기 · 옮기기를 반 행 잠금으로 줄 세워요)
 */
export async function createBooth(
  body: CreateBoothBody,
  actor: AdminActor,
  requestOrigin: RequestOrigin,
): Promise<AdminBoothDetail> {
  const classId = body.classId ?? null;

  if (body.type === 'normal' && classId === null) {
    throw new BadRequestError({
      fields: { classId: '반 부스는 classId 가 필요해요.' },
      message: '부스 정보를 확인해 주세요.',
    });
  }

  if (body.type === 'special' && classId !== null) {
    throw new BadRequestError({
      fields: { classId: '특별 부스는 classId 를 보내지 않아요.' },
      message: '부스 정보를 확인해 주세요.',
    });
  }

  const boothId = await withTransaction(async (connection) => {
    // 설정 행을 먼저 잠가요. (ERD 규칙 2 — 설정 행 → 반 → 부스 순서)
    await lockSingleton(connection);

    if (classId !== null) {
      if (!(await adminBoothRepository.lockClass(connection, classId))) {
        throw new BadRequestError({
          fields: { classId: '없는 반이에요.' },
          message: '부스 정보를 확인해 주세요.',
        });
      }

      const existing = await adminBoothRepository.findBoothIdByClass(classId, null, connection);
      if (existing !== null) {
        throw new ConflictError({
          message: '이 반은 이미 부스를 만들었어요.',
          extra: { boothId: existing },
        });
      }
    }

    const defaults = await adminBoothRepository.findSettingDefaults(connection);
    const times = adminBoothRepository.boothTimes(body, defaults);
    assertTimes(times.openTime, times.closeTime);

    if (body.location !== undefined && body.location !== null) {
      await requireLocation(connection, body.location);
    }

    const newBoothId = await adminBoothRepository.insertBooth(
      connection,
      {
        classId,
        name: body.name,
        category: body.category,
        type: body.type,
        openTime: times.openTime,
        closeTime: times.closeTime,
        description: body.description,
        boothCode: await issueBoothCode(connection),
      },
      actor.adminId,
    );

    if (body.location !== undefined && body.location !== null) {
      await adminBoothRepository.insertBoothLocation(connection, newBoothId, body.location);
    }

    // POST 응답의 activeQr — 인쇄 · 메뉴판이 바로 쓸 QR 을 함께 발급해요.
    await issueQrCode(connection, newBoothId, actor.adminId);

    await insertAuditLog(connection, {
      ...auditOf(actor),
      action: 'booth.create',
      target: { type: 'booths', id: newBoothId },
      boothId: newBoothId,
      after: {
        classId,
        name: body.name,
        category: body.category,
        type: body.type,
        openTime: times.openTime,
        closeTime: times.closeTime,
      },
    });

    return newBoothId;
  });

  return readDetail(boothId, requestOrigin);
}

/** 위치가 있는 층 · 구역인지 확인해요. 없으면 400 VALIDATION_FAILED 예요. */
async function requireLocation(
  connection: PoolConnection,
  location: { floorId: number; zoneId?: number | null },
): Promise<void> {
  if (!(await adminBoothRepository.floorExists(connection, location.floorId))) {
    throw new BadRequestError({
      fields: { 'location.floorId': '없는 층이에요.' },
      message: '부스 위치를 확인해 주세요.',
    });
  }

  if (
    location.zoneId !== undefined &&
    location.zoneId !== null &&
    !(await adminBoothRepository.zoneExists(connection, location.zoneId, location.floorId))
  ) {
    throw new BadRequestError({
      fields: { 'location.zoneId': '그 층에 없는 구역이에요.' },
      message: '부스 위치를 확인해 주세요.',
    });
  }
}

/** 반장이 바꿀 수 없는 칸 (부스를 앱에 공개 · 반 이동 · 운영 상태 · 추천 순서) */
const LEADER_LOCKED_FIELDS = [
  'classId',
  'type',
  'hidden',
  'manualStatus',
  'featuredOrder',
] as const;

/** 관리 기록에 남길 위치 값 */
interface LocationSnapshot {
  floorId: number;
  zoneId: number | null;
  x: number;
  y: number;
}

/** 수정 전 · 후 비교에 쓰는 부스 값 (바뀐 키만 관리 기록에 남겨요) */
interface BoothSnapshot {
  name: string;
  category: string;
  type: string;
  classId: number | null;
  openTime: string;
  closeTime: string;
  hidden: boolean;
  manualStatus: BoothStatus;
  featuredOrder: number | null;
  description: string;
  location: LocationSnapshot | null;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 바뀐 키만 `before` · `after` 에 넣어요. (관리 기록에는 실제로 바뀐 값만 남겨요) */
function changedFields(
  before: BoothSnapshot,
  after: BoothSnapshot,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};

  for (const key of Object.keys(before) as (keyof BoothSnapshot)[]) {
    if (!sameValue(before[key], after[key])) {
      changedBefore[key] = before[key];
      changedAfter[key] = after[key];
    }
  }

  return { before: changedBefore, after: changedAfter };
}

/** 메뉴판이 다시 읽어야 하는 변경인지 (운영 시간 · 숨김 · 운영 상태) */
const BOARD_STATUS_FIELDS = ['hidden', 'manualStatus', 'openTime', 'closeTime'] as const;

/**
 * 부스 수정 (PATCH /admin/booths/{id})
 *
 * - 보낸 칸만 바꿔요. `updatedAt` 은 필수이고, 읽었을 때 받은 값을 그대로 보내야 해요.
 *   그사이 다른 사람이 저장했으면 409 CONFLICT(updatedAt · updatedBy) 예요.
 * - 반 · 종류 · 추천 순서는 **보낸 값과 기존 값을 합친 결과**로 검사해요. (ERD 규칙 26)
 *   `normal` 이면 반이 꼭 있고, `special` 이면 반이 없고, 추천 순서는 `special` 에만 붙어요.
 * - 위치는 살아 있는 행을 갱신해요. (ERD 규칙 30 — 부스당 살아 있는 위치 1개)
 * - 커밋이 끝난 뒤 운영 시간 · 숨김 · 운영 상태가 바뀌었으면 메뉴판(`board:{부스 id}`)에
 *   `booth.status` 를 보내 다시 읽게 해요. (SRV-17)
 */
export async function updateBooth(
  boothId: number,
  body: UpdateBoothBody,
  actor: AdminActor,
  requestOrigin: RequestOrigin,
): Promise<AdminBoothDetail> {
  const statusChanged = await withTransaction(async (connection) => {
    // 잠그는 순서는 설정 행 → 반 → 부스 로 고정해요. (ERD 규칙 2 · 26)
    await lockSingleton(connection);

    // 반을 보냈으면 먼저 잠가요. (같은 반의 부스 만들기 · 옮기기와 줄을 세워요)
    if (body.classId !== undefined && body.classId !== null) {
      if (!(await adminBoothRepository.lockClass(connection, body.classId))) {
        throw new BadRequestError({
          fields: { classId: '없는 반이에요.' },
          message: '부스 정보를 확인해 주세요.',
        });
      }
    }

    if (!(await adminBoothRepository.lockBoothRow(connection, boothId))) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const before = await adminBoothRepository.findAdminBooth(boothId, connection);
    if (!before) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    // 낙관적 잠금 — 필수 `updatedAt` 이 지금 값과 달라요. (API 문서 「추가 필드가 붙는 409」)
    if (Date.parse(body.updatedAt) !== before.edited_at.getTime()) {
      throw new ConflictError({
        message: '다른 사람이 먼저 저장했어요. 새로고침한 뒤 다시 시도해 주세요.',
        extra: {
          updatedAt: before.edited_at.toISOString(),
          updatedBy: adminBoothRepository.toAdminBoothEditor(before),
        },
      });
    }

    if (actor.role === 'class_leader') {
      const locked = LEADER_LOCKED_FIELDS.filter((field) => body[field] !== undefined);
      if (locked.length > 0) {
        throw new ForbiddenError({
          message: '부스 공개 · 종류 · 반 · 운영 상태는 관리자만 바꿀 수 있어요.',
        });
      }
    }

    const fields = adminBoothRepository.toBoothUpdateFields(body);

    // 반 · 종류 · 추천 순서는 보낸 값과 기존 값을 **합친 결과 전체**로 검사해요. (ERD 규칙 26)
    const type = fields.type ?? before.type;
    const classId = fields.classId === undefined ? before.class_id : fields.classId;
    const featuredOrder =
      fields.featuredOrder === undefined ? before.featured_order : fields.featuredOrder;

    if (type === 'normal' && classId === null) {
      throw new BadRequestError({
        fields: { classId: '반 부스는 classId 가 필요해요.' },
        message: '부스 정보를 확인해 주세요.',
      });
    }

    if (type === 'special' && classId !== null) {
      throw new BadRequestError({
        fields: { classId: '특별 부스는 classId 를 보내지 않아요.' },
        message: '부스 정보를 확인해 주세요.',
      });
    }

    if (type === 'normal' && featuredOrder !== null) {
      throw new BadRequestError({
        fields: { featuredOrder: '추천 순서는 특별 부스에만 정할 수 있어요.' },
        message: '부스 정보를 확인해 주세요.',
      });
    }

    // 반을 옮기는 경우 — 그 반에 다른 부스가 있으면 409 CONFLICT
    if (classId !== before.class_id && classId !== null) {
      const existing = await adminBoothRepository.findBoothIdByClass(classId, boothId, connection);
      if (existing !== null) {
        throw new ConflictError({
          message: '그 반은 이미 다른 부스를 만들었어요.',
          extra: { boothId: existing },
        });
      }
    }

    assertTimes(fields.openTime ?? before.open_time, fields.closeTime ?? before.close_time);

    if (body.location !== undefined && body.location !== null) {
      await requireLocation(connection, body.location);
    }

    // 위치의 지금 값을 관리 기록에 쓰려고 수정 전에 읽어 둬요.
    const locationBefore = await adminBoothRepository.findLiveLocation(connection, boothId);

    await adminBoothRepository.updateBooth(connection, boothId, fields, actor.adminId);

    if (body.location === null) {
      // 위치를 지워요. (살아 있는 위치가 하나도 남지 않도록 전부 지워요)
      await adminBoothRepository.clearBoothLocations(connection, boothId);
    } else if (body.location !== undefined) {
      // ERD 규칙 30 — 기존 행이 있으면 갱신하고, 없을 때만 새로 넣어요.
      await adminBoothRepository.upsertBoothLocation(connection, boothId, body.location);
    }

    const locationAfter =
      body.location === null
        ? null
        : body.location === undefined
          ? locationBefore
          : {
              floorId: body.location.floorId,
              zoneId: body.location.zoneId ?? null,
              x: body.location.x,
              y: body.location.y,
            };

    const changes = changedFields(
      {
        name: before.name,
        category: before.category,
        type: before.type,
        classId: before.class_id,
        openTime: before.open_time,
        closeTime: before.close_time,
        hidden: before.hidden === 1,
        manualStatus: before.manual_status,
        featuredOrder: before.featured_order,
        description: before.description,
        location:
          locationBefore === null
            ? null
            : {
                floorId: locationBefore.floorId,
                zoneId: locationBefore.zoneId,
                x: locationBefore.x,
                y: locationBefore.y,
              },
      },
      {
        name: fields.name ?? before.name,
        category: fields.category ?? before.category,
        type: fields.type ?? before.type,
        classId: fields.classId === undefined ? before.class_id : fields.classId,
        openTime: fields.openTime ?? before.open_time,
        closeTime: fields.closeTime ?? before.close_time,
        hidden: fields.hidden ?? before.hidden === 1,
        manualStatus: fields.manualStatus ?? before.manual_status,
        featuredOrder:
          fields.featuredOrder === undefined ? before.featured_order : fields.featuredOrder,
        description: fields.description ?? before.description,
        location: locationAfter,
      },
    );

    // 바뀐 값이 없으면 기록할 것도 없어요. (저장 관리자 · 시각만 갱신)
    if (Object.keys(changes.after).length > 0) {
      await insertAuditLog(connection, {
        ...auditOf(actor),
        action: 'booth.update',
        target: { type: 'booths', id: boothId },
        boothId,
        before: changes.before,
        after: changes.after,
      });
    }

    // 운영 시간 · 숨김 · 운영 상태가 바뀌었으면 메뉴판이 다시 읽어야 해요. (커밋 뒤에 보내요)
    return BOARD_STATUS_FIELDS.some((field) => field in changes.after);
  });

  if (statusChanged) {
    await publishBoothStatus(boothId);
  }

  return readDetail(boothId, requestOrigin);
}

/**
 * 메뉴판 스트림(`board:{부스 id}`)에 `booth.status` 를 보내요.
 * 부스 운영(SRV-30)의 주문 정지 알림과 같은 모양이에요. 커밋이 끝난 뒤에만 불러요.
 */
async function publishBoothStatus(boothId: number): Promise<void> {
  const row = await adminBoothRepository.findAdminBooth(boothId);
  if (!row) {
    return;
  }

  const pausedAt = row.paused_at === null ? null : row.paused_at.toISOString();
  const status = computeBoothStatus(
    {
      id: row.id,
      name: row.name,
      manualStatus: row.manual_status,
      orderingPaused: row.ordering_paused === 1,
      pausedAt,
      openTime: row.open_time_seconds,
      closeTime: row.close_time_seconds,
    },
    new Date(),
  );

  sseHub.publish(boardStreamChannel(boothId), 'booth.status', {
    boothId,
    status,
    orderingPaused: row.ordering_paused === 1,
    pausedAt,
    closeTime: row.close_time,
  });
}

/**
 * 대표 사진 등록 (POST /admin/booths/{id}/image)
 *
 * 파일 저장은 커밋 밖(라우터)에서 해요. 이 함수는 저장한 주소만 부스에 남겨요.
 */
export async function updateBoothImage(
  boothId: number,
  imageUrl: string,
  actor: AdminActor,
): Promise<AdminBoothImage> {
  await withTransaction(async (connection) => {
    if (!(await adminBoothRepository.lockBoothRow(connection, boothId))) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const before = await adminBoothRepository.findAdminBooth(boothId, connection);

    await adminBoothRepository.updateBooth(connection, boothId, { imageUrl }, actor.adminId);

    await insertAuditLog(connection, {
      ...auditOf(actor),
      action: 'booth.image_update',
      target: { type: 'booths', id: boothId },
      boothId,
      before: { imageUrl: before?.image_url ?? null },
      after: { imageUrl },
    });
  });

  return { imageUrl };
}

/**
 * 캐셔 목록 교체 (PUT /admin/booths/{id}/cashiers)
 *
 * 보낸 목록에 없는 캐셔는 해제하고, 새로 들어온 회원만 지정해요.
 *
 * - 잠그는 순서: 지정할 사용자(`id` 순) → 부스. (ERD 규칙 2 · 33)
 *   잠금을 기다리는 사이 탈퇴한 회원은 400 VALIDATION_FAILED(fields.userIds) 로 돌려보내요.
 *   (FK 는 `deleted_at` 을 보지 않아서 살아 있는 캐셔 행이 남을 수 있어요)
 * - 그 부스의 반장은 반장 플래그에서 계산해서 `booth_cashiers` 에 넣지 않아요. (ERD 캐셔 규칙)
 *   목록에 섞여 와도 캐셔에서는 빼요. 응답에는 반장이 늘 들어가요.
 * - 캐셔는 부스 하나에 10명까지예요. (ERD 캐셔 10명 제한)
 * - 관리 기록은 여러 행을 한 번에 바꾸는 일이라 부스 대상·일괄 작업으로 남겨요.
 */
export async function replaceCashiers(
  boothId: number,
  userIds: readonly number[],
  actor: AdminActor,
): Promise<AdminBoothCashiers> {
  const classId = await withTransaction(async (connection) => {
    // 사용자 → 부스 순서로 잠가요. (결제 · 반 인원과 같은 순서 — ERD 규칙 2 · 33)
    const lockedUsers = await adminBoothRepository.lockUsers(connection, userIds);
    const missing = [...new Set(userIds)].filter((userId) => !lockedUsers.includes(userId));
    if (missing.length > 0) {
      throw new BadRequestError({
        fields: {
          userIds: `없는 회원이 있어요: ${missing.join(', ')}`,
        },
        message: '캐셔로 지정할 회원을 확인해 주세요.',
      });
    }

    if (!(await adminBoothRepository.lockBoothRow(connection, boothId))) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const booth = await adminBoothRepository.findAdminBooth(boothId, connection);
    if (!booth) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    // 반장은 반장 플래그로 계산해요. booth_cashiers 에는 캐셔만 넣어요.
    const leaderUserIds = await adminBoothRepository.findClassLeaderUserIds(
      connection,
      booth.class_id,
    );
    const cashiers = [...new Set(userIds)].filter((userId) => !leaderUserIds.includes(userId));

    if (cashiers.length > BOOTH_CASHIERS_MAX) {
      throw new BadRequestError({
        fields: { userIds: `캐셔는 ${BOOTH_CASHIERS_MAX}명까지 지정할 수 있어요.` },
        message: '캐셔로 지정할 회원을 확인해 주세요.',
      });
    }

    const current = await adminBoothRepository.findCashierUserIds(connection, boothId);
    const release = current.filter((userId) => !cashiers.includes(userId));
    const assign = cashiers.filter((userId) => !current.includes(userId));

    await adminBoothRepository.releaseCashiers(connection, boothId, release);
    await adminBoothRepository.assignCashiers(connection, boothId, assign, actor.adminId);

    await insertAuditLog(connection, {
      ...auditOf(actor),
      action: 'booth.cashier_update',
      // 여러 캐셔 행을 한 번에 바꾸는 일이라 부스 대상을 남겨요. (특정 캐셔 행 id 가 아니에요)
      target: { type: 'booths', id: boothId },
      boothId,
      before: { cashierUserIds: current },
      after: { cashierUserIds: cashiers },
    });

    return booth.class_id;
  });

  return { items: await adminBoothRepository.findAdminStaff(boothId, classId) };
}

/**
 * QR 다시 발급 (POST /admin/booths/{id}/qr)
 *
 * 설정 행 → 부스 행 순서로 잠그고(ERD 규칙 28) 새 코드를 발급해요.
 * `block_old_qr` 이 켜져 있으면 이전 QR 을 막아서 인쇄해 둔 옛 QR 이 결제되지 않아요. (SRV-28)
 * 커밋 뒤 메뉴판 스트림(`board:{부스 id}`)에 `qr.reissued` 를 보내요.
 */
export async function reissueQr(
  boothId: number,
  actor: AdminActor,
  requestOrigin: RequestOrigin,
): Promise<AdminBoothQrIssue> {
  const issued = await withTransaction(async (connection) => {
    await lockSingleton(connection);

    if (!(await adminBoothRepository.lockBoothRow(connection, boothId))) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const settings = await adminBoothRepository.findSettingDefaults(connection);
    const previous = await adminBoothRepository.findActiveQr(boothId, connection);
    const next = await issueQrCode(connection, boothId, actor.adminId);

    // 설정과 상관없이 새 QR 만 활성으로 남겨요. (ERD 규칙 28 — 부스당 활성 QR 1개)
    // 이전 QR 로 결제할 수 있는지는 결제할 때 설정 `block_old_qr` 로 판단해요. (SRV-28)
    await adminBoothRepository.deactivateOtherQrCodes(connection, boothId, next.id);

    await insertAuditLog(connection, {
      ...auditOf(actor),
      action: 'booth.qr_reissue',
      target: { type: 'booths', id: boothId },
      boothId,
      before: { code: previous?.code ?? null },
      after: { code: next.code, previousBlocked: settings.blockOldQr },
    });

    return {
      code: next.code,
      issuedAt: next.issuedAt,
      previousCode: previous?.code ?? null,
      previousBlocked: settings.blockOldQr && previous !== null,
    };
  });

  const origin = getOrderQrOrigin() ?? requestOrigin;

  sseHub.publish(boardStreamChannel(boothId), 'qr.reissued', {
    boothId,
    code: issued.code,
    boardQrValue: origin === null ? null : boothQrValue(origin, issued.code, 'board'),
    issuedAt: issued.issuedAt.toISOString(),
    previousCode: issued.previousCode,
  });

  return {
    code: issued.code,
    printQrValue: origin === null ? null : boothQrValue(origin, issued.code, 'print'),
    boardQrValue: origin === null ? null : boothQrValue(origin, issued.code, 'board'),
    issuedAt: issued.issuedAt.toISOString(),
    previousCode: issued.previousCode,
    previousBlocked: issued.previousBlocked,
  };
}

/**
 * 인쇄용 QR PDF (GET /admin/booths/{id}/qr.pdf) — A5 한 장
 *
 * 부스 이름 · 결제 안내 · 지금 쓰는 QR 을 담아요. (첨부 openapi.yaml 의 PDF 규격)
 * QR 이 없으면 404 NOT_FOUND 예요. (QR 은 부스를 만들 때 · 다시 발급할 때 생겨요)
 */
export async function getQrPdf(
  boothId: number,
  requestOrigin: RequestOrigin,
): Promise<{ filename: string; pdf: Buffer }> {
  const row = await adminBoothRepository.findAdminBooth(boothId);
  if (!row) {
    throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
  }

  const qr = await adminBoothRepository.findActiveQr(boothId);
  if (qr === null) {
    throw new NotFoundError({
      message: '인쇄할 QR 이 없어요. QR 을 다시 발급한 뒤 인쇄해 주세요.',
    });
  }

  const pdf = await buildBoothQrPdf({
    boothName: row.name,
    boothCode: row.booth_code,
    code: qr.code,
    qrValue: boothQrValue(qrOrigin(requestOrigin), qr.code, 'print'),
  });

  return { filename: `booth-${boothId}-qr.pdf`, pdf };
}
