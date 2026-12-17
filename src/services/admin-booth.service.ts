import { randomInt } from 'node:crypto';

import type { PoolConnection } from 'mysql2/promise';

import { getOrderQrOrigin } from '../config/order-qr.js';
import { withTransaction } from '../db/transaction.js';
import type { AdminRole } from '../models/admin-account.model.js';
import type { AuditActor } from '../models/audit-log.model.js';
import type { AdminScope } from '../models/admin-scope.model.js';
import {
  boothQrValue,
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

/**
 * SRV-34: 백오피스 부스 관리 서비스
 *
 * - 목록 · 상세는 담당 범위(`AdminScope`)를 지켜요. 관리자 · 선생님은 전체, 반장은 담당 부스만이에요.
 *   (다른 부스를 콕 집어 물으면 403 FORBIDDEN — `requireAdminBooth`)
 * - 반장이 바꿀 수 없는 칸(반 · 종류 · 공개 · 운영 상태 · 추천 순서)은 403 FORBIDDEN 이에요.
 * - 부스 만들기 · 사진 · 캐셔 · QR 은 부스 행을 잠그고 한 트랜잭션에서 처리해요.
 *   관리 기록(booth.create · booth.update · booth.image_update · booth.cashier_update · booth.qr_reissue)을
 *   같은 트랜잭션에 남겨요. (SRV-14)
 * - QR 재발급은 설정 행 → 부스 행 순서로 잠그고(ERD 규칙 28), 이전 QR 전체 이력과 겹치지 않는 코드를
 *   뽑아요. 설정 `block_old_qr` 이 켜져 있으면 이전 QR 을 막아요.
 * - 커밋이 끝난 뒤에만 SSE 를 보내요. (`board:{부스 id}` 의 `qr.reissued` — SRV-17 채널 규칙)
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

/** 부스 상세 (GET /admin/booths/{id} · 만들기 · 수정 응답) */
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
    boothCode: row.booth_code,
    board,
    featuredOrder: row.featured_order,
    pausedAt: row.paused_at === null ? null : row.paused_at.toISOString(),
    menus,
    activeQr: activeQrOf(row, qr, requestOrigin),
    editedAt: row.edited_at.toISOString(),
    editedBy: adminBoothRepository.toAdminBoothEditor(row),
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

/**
 * 부스 수정 (PATCH /admin/booths/{id})
 *
 * - 보낸 칸만 바꿔요. 읽었을 때의 `editedAt` 을 함께 보내면 낙관적 잠금이 걸려요.
 *   그사이 다른 사람이 저장했으면 409 CONFLICT(updatedAt · updatedBy) 예요.
 * - 반을 옮기면 그 반에 다른 부스가 없어야 해요. (409 CONFLICT)
 */
export async function updateBooth(
  boothId: number,
  body: UpdateBoothBody,
  actor: AdminActor,
  requestOrigin: RequestOrigin,
): Promise<AdminBoothDetail> {
  await withTransaction(async (connection) => {
    if (!(await adminBoothRepository.lockBoothRow(connection, boothId))) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const before = await adminBoothRepository.findAdminBooth(boothId, connection);
    if (!before) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    // 낙관적 잠금 — 다른 사람이 먼저 저장했으면 409 CONFLICT (API 문서 「추가 필드가 붙는 409」)
    if (body.editedAt !== undefined && Date.parse(body.editedAt) !== before.edited_at.getTime()) {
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

    // 반을 옮기는 경우 — 그 반에 다른 부스가 있으면 409 CONFLICT
    if (fields.classId !== undefined && fields.classId !== before.class_id) {
      const type = fields.type ?? before.type;

      if (type === 'normal' && fields.classId === null) {
        throw new BadRequestError({
          fields: { classId: '반 부스는 classId 가 필요해요.' },
          message: '부스 정보를 확인해 주세요.',
        });
      }

      if (type === 'special' && fields.classId !== null) {
        throw new BadRequestError({
          fields: { classId: '특별 부스는 classId 를 보내지 않아요.' },
          message: '부스 정보를 확인해 주세요.',
        });
      }

      if (fields.classId !== null) {
        if (!(await adminBoothRepository.lockClass(connection, fields.classId))) {
          throw new BadRequestError({
            fields: { classId: '없는 반이에요.' },
            message: '부스 정보를 확인해 주세요.',
          });
        }

        const existing = await adminBoothRepository.findBoothIdByClass(
          fields.classId,
          boothId,
          connection,
        );
        if (existing !== null) {
          throw new ConflictError({
            message: '그 반은 이미 다른 부스를 만들었어요.',
            extra: { boothId: existing },
          });
        }
      }
    }

    assertTimes(fields.openTime ?? before.open_time, fields.closeTime ?? before.close_time);

    if (body.location !== undefined && body.location !== null) {
      await requireLocation(connection, body.location);
    }

    await adminBoothRepository.updateBooth(connection, boothId, fields, actor.adminId);

    if (body.location === null) {
      // 위치를 지워요. (지도에서 감춰요 — SRV-24 는 지우지 않은 최근 위치만 봐요)
      await adminBoothRepository.clearBoothLocations(connection, boothId);
    } else if (body.location !== undefined) {
      await adminBoothRepository.insertBoothLocation(connection, boothId, body.location);
    }

    await insertAuditLog(connection, {
      ...auditOf(actor),
      action: 'booth.update',
      target: { type: 'booths', id: boothId },
      boothId,
      before: {
        name: before.name,
        category: before.category,
        type: before.type,
        hidden: before.hidden === 1,
        manual_status: before.manual_status,
        open_time: before.open_time,
        close_time: before.close_time,
        class_id: before.class_id,
        featured_order: before.featured_order,
      },
      after: {
        name: fields.name ?? before.name,
        category: fields.category ?? before.category,
        type: fields.type ?? before.type,
        hidden: fields.hidden ?? before.hidden === 1,
        manual_status: fields.manualStatus ?? before.manual_status,
        open_time: fields.openTime ?? before.open_time,
        close_time: fields.closeTime ?? before.close_time,
        class_id: fields.classId === undefined ? before.class_id : fields.classId,
        featured_order:
          fields.featuredOrder === undefined ? before.featured_order : fields.featuredOrder,
      },
    });
  });

  return readDetail(boothId, requestOrigin);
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
 * 없는 회원 id 가 섞여 있으면 400 VALIDATION_FAILED(fields.userIds) 예요.
 */
export async function replaceCashiers(
  boothId: number,
  userIds: readonly number[],
  actor: AdminActor,
): Promise<AdminBoothCashiers> {
  const classId = await withTransaction(async (connection) => {
    if (!(await adminBoothRepository.lockBoothRow(connection, boothId))) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const booth = await adminBoothRepository.findAdminBooth(boothId, connection);
    if (!booth) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const existingUsers = await adminBoothRepository.findExistingUserIds(connection, userIds);
    const missing = userIds.filter((userId) => !existingUsers.includes(userId));
    if (missing.length > 0) {
      throw new BadRequestError({
        fields: {
          userIds: `없는 회원이 있어요: ${missing.join(', ')}`,
        },
        message: '캐셔로 지정할 회원을 확인해 주세요.',
      });
    }

    const current = await adminBoothRepository.findCashierUserIds(connection, boothId);
    const release = current.filter((userId) => !userIds.includes(userId));
    const assign = userIds.filter((userId) => !current.includes(userId));

    await adminBoothRepository.releaseCashiers(connection, boothId, release);
    await adminBoothRepository.assignCashiers(connection, boothId, assign, actor.adminId);

    await insertAuditLog(connection, {
      ...auditOf(actor),
      action: 'booth.cashier_update',
      target: { type: 'booth_cashiers', id: boothId },
      boothId,
      before: { userIds: current },
      after: { userIds: [...userIds] },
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

    if (settings.blockOldQr) {
      await adminBoothRepository.deactivateOtherQrCodes(connection, boothId, next.id);
    }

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
 * 인쇄용 QR PDF (GET /admin/booths/{id}/qr.pdf) — A4 한 장
 *
 * 지금 쓰는 QR 이 없으면 404 NOT_FOUND 예요. (QR 은 부스를 만들 때 · 다시 발급할 때 생겨요)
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
    boothCode: row.booth_code,
    code: qr.code,
    qrValue: boothQrValue(qrOrigin(requestOrigin), qr.code, 'print'),
  });

  return { filename: `booth-${boothId}-qr.pdf`, pdf };
}
