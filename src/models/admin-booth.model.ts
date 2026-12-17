import { z } from 'zod';

import type {
  BoothClass,
  BoothLocation,
  BoothMenu,
  BoothStaffRole,
  BoothStatus,
  BoothSummary,
  BoothType,
} from './booth-detail.model.js';

/**
 * SRV-34: 부스 관리 (웹) — 백오피스 부스 관리
 *
 * - GET    /admin/booths                  : 부스 목록 (숨김 포함, 페이지)
 * - POST   /admin/booths                  : 부스 만들기 (숨김 · 준비 중으로 시작, 부스 코드 · 인쇄 QR 발급)
 * - GET    /admin/booths/{id}             : 부스 상세 (부스 코드 · 메뉴판 기기 · QR · 메뉴)
 * - PATCH  /admin/booths/{id}             : 부스 정보 수정 (보낸 값만)
 * - POST   /admin/booths/{id}/image       : 대표 사진 올리기
 * - PUT    /admin/booths/{id}/cashiers    : 캐셔 목록 통째로 교체
 * - POST   /admin/booths/{id}/qr          : QR 다시 발급 (이전 QR 막기)
 * - GET    /admin/booths/{id}/qr.pdf      : 인쇄용 QR PDF (A5 한 장 — 부스 이름 · 결제 안내 · QR)
 *
 * 응답 필드 이름은 API 문서(`디지텍 바자회 API` → 「부스 관리 (웹)」) 그대로예요.
 * 문서에 있는 응답 표가 「…」 로 줄어 있는 곳(목록 항목의 뒷부분 · 상세의 staff · activeQr)은
 * 부스 상세(SRV-23) · 메뉴 관리(SRV-35) · QR 결제(SRV-28)의 같은 이름 필드를 그대로 이어 붙였어요.
 * 요청 본문은 문서에 없어서 응답 필드와 테이블 칸(booths · booth_locations · booth_cashiers)에
 * 맞춰 정했고, PR 본문의 「확인 부탁드립니다」에 근거를 적었어요.
 */

// ── 요청 검증 ─────────────────────────────────────────────────────────────

/** booths.name VARCHAR(30) */
export const BOOTH_NAME_MAX_LENGTH = 30;
/** booths.category VARCHAR(10) */
export const BOOTH_CATEGORY_MAX_LENGTH = 10;
/** booths.description VARCHAR(2000) */
export const BOOTH_DESCRIPTION_MAX_LENGTH = 2000;
/** 목록 한 페이지의 최대 개수 (회원 목록 SRV-36 과 같은 100) */
export const BOOTHS_MAX_SIZE = 100;

/** 부스 하나에 지정할 수 있는 캐셔 수 상한 (ERD 캐셔 10명 제한) */
export const BOOTH_CASHIERS_MAX = 10;

/** 부스 종류 (migrations/014_create_booths.sql 의 CHECK) */
export const BOOTH_TYPES = ['normal', 'special'] as const;

/** 「HH:mm」 · 「HH:mm:ss」 → 같은 모양으로 받아요. */
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/;

const timeValue = (label: string) =>
  z
    .string({ error: `${label} 는 「HH:mm」 로 보내 주세요.` })
    .regex(TIME_PATTERN, `${label} 는 「HH:mm」 로 보내 주세요. (예: 10:00)`)
    .transform((value) => value.slice(0, 5));

/** 지도 좌표는 지도 이미지 기준 비율(0~1)이에요. (migrations/020_create_booth_locations.sql) */
const ratioValue = (label: string) =>
  z
    .number({ error: `${label} 는 0~1 사이의 숫자로 보내 주세요.` })
    .min(0, `${label} 는 0~1 사이의 숫자로 보내 주세요.`)
    .max(1, `${label} 는 0~1 사이의 숫자로 보내 주세요.`);

/**
 * 부스 위치. 보내면 그 부스의 **새 위치**로 남아요. (가장 최근 위치를 써요 — SRV-23 상세와 같은 규칙)
 * `zoneId` 는 세부 구역이라 없어도 돼요.
 */
export const boothLocationBody = z.strictObject({
  floorId: z
    .number({ error: 'floorId 는 1 이상의 정수로 보내 주세요.' })
    .int('floorId 는 1 이상의 정수로 보내 주세요.')
    .positive('floorId 는 1 이상의 정수로 보내 주세요.'),
  zoneId: z
    .number({ error: 'zoneId 는 1 이상의 정수로 보내 주세요.' })
    .int('zoneId 는 1 이상의 정수로 보내 주세요.')
    .positive('zoneId 는 1 이상의 정수로 보내 주세요.')
    .nullable()
    .optional(),
  x: ratioValue('location.x'),
  y: ratioValue('location.y'),
});

export type BoothLocationBody = z.output<typeof boothLocationBody>;

/** 부스 만들기 · 수정에서 함께 쓰는 칸 */
const boothFields = {
  classId: z
    .number({ error: 'classId 는 1 이상의 정수로 보내 주세요.' })
    .int('classId 는 1 이상의 정수로 보내 주세요.')
    .positive('classId 는 1 이상의 정수로 보내 주세요.')
    .nullable(),
  name: z
    .string({ error: 'name 은 문자열로 보내 주세요.' })
    .trim()
    .min(1, 'name 은 1자 이상이어야 해요.')
    .max(BOOTH_NAME_MAX_LENGTH, `name 은 ${BOOTH_NAME_MAX_LENGTH}자까지 쓸 수 있어요.`),
  category: z
    .string({ error: 'category 는 문자열로 보내 주세요.' })
    .trim()
    .min(1, 'category 는 1자 이상이어야 해요.')
    .max(BOOTH_CATEGORY_MAX_LENGTH, `category 는 ${BOOTH_CATEGORY_MAX_LENGTH}자까지 쓸 수 있어요.`),
  type: z.enum(BOOTH_TYPES, { error: 'type 은 normal · special 중 하나예요.' }),
  openTime: timeValue('openTime'),
  closeTime: timeValue('closeTime'),
  description: z
    .string({ error: 'description 은 문자열로 보내 주세요.' })
    .trim()
    .max(
      BOOTH_DESCRIPTION_MAX_LENGTH,
      `description 은 ${BOOTH_DESCRIPTION_MAX_LENGTH}자까지 쓸 수 있어요.`,
    ),
  location: boothLocationBody.nullable(),
};

/**
 * POST /admin/booths 본문.
 *
 * - `classId` · `type` 은 같이 봐요. 반 부스(`type: normal`)는 `classId` 가 꼭 있어야 하고,
 *   특별 부스(`type: special`)는 `classId` 가 없어야(`null`) 해요. (서비스에서 400 VALIDATION_FAILED)
 * - 운영 시간을 안 보내면 바자회 기본 운영 시간(`bazaar_settings.default_open_time` ·
 *   `default_close_time`)을 써요.
 * - 만든 부스는 `hidden: true` · `manualStatus: 'preparing'` 으로 시작해요. (API 문서 POST 응답)
 */
export const createBoothBody = z.strictObject(
  {
    classId: boothFields.classId.optional(),
    name: boothFields.name,
    category: boothFields.category.default('기타'),
    type: boothFields.type.default('normal'),
    openTime: boothFields.openTime.optional(),
    closeTime: boothFields.closeTime.optional(),
    description: boothFields.description.default(''),
    location: boothFields.location.optional(),
  },
  { error: '요청 본문은 JSON 객체로 보내 주세요.' },
);

export type CreateBoothBody = z.output<typeof createBoothBody>;

/**
 * PATCH /admin/booths/{id} 본문.
 *
 * - 보낸 칸만 바꿔요. 하나도 안 보내면 400 VALIDATION_FAILED 예요.
 * - `hidden` 은 앱에 부스를 공개할지, `manualStatus` 는 운영 상태를 사람이 직접 바꾸는 값이에요.
 * - `updatedAt` 은 **필수**예요. 읽었을 때 받은 `updatedAt` 을 그대로 보내는 낙관적 잠금 값이에요.
 *   그사이 다른 사람이 저장해서 지금 값과 다르면 409 CONFLICT(updatedAt · updatedBy) 예요.
 *   (API 문서 「추가 필드가 붙는 409」 — 다른 사람이 먼저 저장했을 때)
 *   DB 에는 `booths.edited_at` 을 쓰지만, 요청 · 응답의 필드 이름은 계약대로 `updatedAt` 이에요.
 * - `updatedAt` 말고 바꿀 값을 하나 이상 보내야 해요.
 */
export const updateBoothBody = z
  .strictObject(
    {
      classId: boothFields.classId.optional(),
      name: boothFields.name.optional(),
      category: boothFields.category.optional(),
      type: boothFields.type.optional(),
      openTime: boothFields.openTime.optional(),
      closeTime: boothFields.closeTime.optional(),
      description: boothFields.description.optional(),
      location: boothFields.location.optional(),
      hidden: z.boolean({ error: 'hidden 은 true · false 로 보내 주세요.' }).optional(),
      manualStatus: z
        .enum(['preparing', 'open', 'closed'], {
          error: 'manualStatus 는 preparing · open · closed 중 하나예요.',
        })
        .optional(),
      featuredOrder: z
        .number({ error: 'featuredOrder 는 1 이상의 정수로 보내 주세요.' })
        .int('featuredOrder 는 1 이상의 정수로 보내 주세요.')
        .positive('featuredOrder 는 1 이상의 정수로 보내 주세요.')
        .nullable()
        .optional(),
      updatedAt: z
        .string({ error: 'updatedAt 은 ISO 8601 문자열로 보내 주세요.' })
        .datetime({ offset: true, message: 'updatedAt 은 ISO 8601 문자열로 보내 주세요.' }),
    },
    { error: '요청 본문은 JSON 객체로 보내 주세요.' },
  )
  .refine((body) => Object.keys(body).some((key) => key !== 'updatedAt'), {
    message: '바꿀 값을 하나 이상 보내 주세요.',
  });

export type UpdateBoothBody = z.output<typeof updateBoothBody>;

/**
 * PUT /admin/booths/{id}/cashiers 본문.
 *
 * 지금 캐셔 목록을 **통째로** 이 목록으로 바꿔요. (없는 사람은 해제, 새 사람은 지정)
 * 반장은 목록에 없어도 응답에 늘 들어가요. (그 반의 반장은 부스 운영진이기 때문 — SRV-23)
 * 반장은 반장 플래그로 계산해서 `booth_cashiers` 에는 넣지 않아요. 목록에 반장이 섞여 오면
 * 캐셔에서 빼고 저장해요.
 * 캐셔는 부스 하나에 10명까지예요. (ERD 캐셔 10명 제한 — 배열 상한도 10)
 */
export const replaceCashiersBody = z.strictObject(
  {
    userIds: z
      .array(
        z
          .number({ error: 'userIds 는 회원 id 의 배열이에요.' })
          .int('userIds 는 회원 id 의 배열이에요.')
          .positive('userIds 는 회원 id 의 배열이에요.'),
        { error: 'userIds 는 회원 id 의 배열이에요.' },
      )
      .max(BOOTH_CASHIERS_MAX, `캐셔는 ${BOOTH_CASHIERS_MAX}명까지 지정할 수 있어요.`)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: '같은 회원을 두 번 넣을 수 없어요.',
      }),
  },
  { error: '요청 본문은 JSON 객체로 보내 주세요.' },
);

export type ReplaceCashiersBody = z.output<typeof replaceCashiersBody>;

/**
 * GET /admin/booths 쿼리.
 *
 * 문서에는 목록의 응답만 있어서, 회원 목록(SRV-36)과 같은 `page` · `size` 를 쓰고
 * 명세가 정한 거르기(`grade` · 이름 · 반 검색)와 화면에 필요한 거르기(`hidden` · `classId`)를 더했어요.
 * - `grade`   : 그 학년 반 부스만 (특별 부스는 반이 없어서 빠져요)
 * - `q`       : 부스 이름 · 부스 코드 · 반 이름(예: `2학년 3반`, `2-3`)을 함께 봐요.
 *   (현장에서 부스 코드나 반 이름으로 찾는 일이 많아요)
 */
export const adminBoothListQuery = z.object({
  page: z.coerce
    .number({ error: 'page 는 1 이상의 정수로 보내 주세요.' })
    .int('page 는 1 이상의 정수로 보내 주세요.')
    .min(1, 'page 는 1 이상의 정수로 보내 주세요.')
    .default(1),
  size: z.coerce
    .number({ error: `size 는 1~${BOOTHS_MAX_SIZE} 사이의 정수로 보내 주세요.` })
    .int(`size 는 1~${BOOTHS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .min(1, `size 는 1~${BOOTHS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .max(BOOTHS_MAX_SIZE, `size 는 1~${BOOTHS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .default(20),
  grade: z.coerce
    .number({ error: 'grade 는 1 이상의 정수로 보내 주세요.' })
    .int('grade 는 1 이상의 정수로 보내 주세요.')
    .min(1, 'grade 는 1 이상의 정수로 보내 주세요.')
    .max(6, 'grade 는 6 이하의 정수로 보내 주세요.')
    .optional(),
  classId: z.coerce
    .number({ error: 'classId 는 1 이상의 정수로 보내 주세요.' })
    .int('classId 는 1 이상의 정수로 보내 주세요.')
    .positive('classId 는 1 이상의 정수로 보내 주세요.')
    .optional(),
  hidden: z
    .enum(['true', 'false'], { error: 'hidden 은 true · false 중 하나예요.' })
    .transform((value) => value === 'true')
    .optional(),
  q: z
    .string({ error: 'q 는 문자열로 보내 주세요.' })
    .trim()
    .max(30, 'q 는 30자까지 쓸 수 있어요.')
    .optional(),
});

export type AdminBoothListQuery = z.output<typeof adminBoothListQuery>;

// ── 응답 ─────────────────────────────────────────────────────────────────

/** 부스 운영진 (관리 화면). 앱 상세(SRV-23)의 staff 에 `userId` · `studentNo` 를 더한 모양이에요. */
export interface AdminBoothStaff {
  userId: number;
  studentNo: string | null;
  name: string;
  role: BoothStaffRole;
  className: string | null;
}

/** 지금 쓰는 QR (없으면 null) */
export interface AdminBoothActiveQr {
  code: string;
  /** 인쇄용 QR 값 (`<웹 주소>/q/{코드}?src=print`). 웹 주소 설정이 없으면 null */
  printQrValue: string | null;
  /** 메뉴판용 QR 값 (`<웹 주소>/q/{코드}?src=board`). 웹 주소 설정이 없으면 null */
  boardQrValue: string | null;
  /** 발급 시각 (ISO 8601) */
  issuedAt: string;
}

/** 그 부스에 연결된 메뉴판 기기 (없으면 null) */
export interface AdminBoothBoard {
  deviceId: number;
  connectedAt: string;
  lastSeenAt: string;
}

/**
 * 목록 한 줄. 부스 요약(SRV-21)에 관리 화면에 필요한 값을 더했어요.
 * `boothCode` · `hidden` · `orderingPaused` · `staffCount` · `updatedAt` 은 목록에서도 필수예요.
 */
export interface AdminBoothListItem extends BoothSummary {
  boothCode: string;
  hidden: boolean;
  manualStatus: BoothStatus;
  orderingPaused: boolean;
  /** 운영진 수 — 그 반의 반장 + 이 부스의 캐셔 (같은 사람은 한 번만) */
  staffCount: number;
  /** 마지막으로 저장한 시각 (ISO 8601). 수정할 때 이 값을 `updatedAt` 으로 되돌려 보내요. */
  updatedAt: string;
}

export interface AdminBoothList {
  page: number;
  size: number;
  total: number;
  items: AdminBoothListItem[];
}

/** 마지막으로 저장한 관리자 (409 CONFLICT · 상세의 updatedBy) */
export interface AdminBoothEditor {
  adminId: number;
  name: string;
}

/** 상세 · 만들기 · 수정의 응답 (API 문서 GET /admin/booths/{id} 와 같은 모양) */
export interface AdminBoothDetail extends AdminBoothListItem {
  description: string;
  staff: AdminBoothStaff[];
  board: AdminBoothBoard | null;
  featuredOrder: number | null;
  pausedAt: string | null;
  menus: BoothMenu[];
  activeQr: AdminBoothActiveQr | null;
  /** 마지막으로 저장한 관리자 (없으면 null) */
  updatedBy: AdminBoothEditor | null;
}

/** PUT /admin/booths/{id}/cashiers 응답 */
export interface AdminBoothCashiers {
  items: AdminBoothStaff[];
}

/** POST /admin/booths/{id}/qr 응답 */
export interface AdminBoothQrIssue {
  code: string;
  printQrValue: string | null;
  boardQrValue: string | null;
  issuedAt: string;
  /** 바로 앞에 쓰던 QR 코드. 처음 발급이면 null */
  previousCode: string | null;
  /** 이전 QR 을 막았는지 (설정 `block_old_qr`) */
  previousBlocked: boolean;
}

/** POST /admin/booths/{id}/image 응답 (API 문서) */
export interface AdminBoothImage {
  imageUrl: string;
}

/**
 * QR 값. 앱(`QrPayload`)은 주소의 마지막 두 칸이 `q` · 코드인지 보고 `src` 로 출처를 읽어요.
 * 메뉴판은 `src=board`(SRV-32), 인쇄물은 `src=print` 예요. (API 문서 POST /admin/booths/{id}/qr 응답)
 */
export function boothQrValue(origin: string, code: string, source: 'print' | 'board'): string {
  return `${origin.replace(/\/+$/, '')}/q/${code}?src=${source}`;
}

/** 목록에서 반 · 위치 값을 그대로 쓰기 위한 타입 별칭 (문서화용) */
export type { BoothClass, BoothLocation, BoothType };
