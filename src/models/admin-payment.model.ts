import { z } from 'zod';

/**
 * SRV-41: 결제 내역 · 집계 (백오피스 · 관리자 웹)
 *
 * API 문서 「결제 내역 · 집계」의 네 API 예요.
 * - GET  /admin/payments              : 결제 내역 한 페이지 + 통계
 * - GET  /admin/payments/ranking      : 날짜별 부스 순위
 * - POST /admin/payments/{id}/refund  : 결제 환불 (크레딧으로 되돌림)
 * - GET  /admin/payments/export       : 같은 조건의 CSV
 *
 * 세션(`sid` 쿠키) · CSRF 는 공통 미들웨어(SRV-06)가 확인하고, 담당 범위(SRV-09)는
 * 요청마다 다시 계산한 `AdminScope` 를 그대로 써요.
 * 관리자 · 선생님은 전체, 반장은 자기 반 부스 결제만 볼 수 있어요.
 */

/* ─────────────────────────── 공통 값 ─────────────────────────── */

/** 결제 상태 (`payments.status`) */
export const PAYMENT_STATUSES = ['completed', 'refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** QR 출처 (`payments.source`) — 인쇄 QR · 메뉴판 QR */
export const PAYMENT_SOURCES = ['print', 'board'] as const;
export type PaymentSource = (typeof PAYMENT_SOURCES)[number];

/** 한 페이지 기본 개수 · 최대 개수 */
export const PAYMENTS_DEFAULT_SIZE = 20;
export const PAYMENTS_MAX_SIZE = 100;

/** 검색어 길이 (학번 · 결제 번호) — 첨부 openapi 의 `q` 는 최대 20자예요. */
export const PAYMENT_SEARCH_MAX_LENGTH = 20;

/** 환불 사유 칼럼 길이 (migrations/031 의 reason VARCHAR(200)) */
export const PAYMENT_REFUND_REASON_MAX_LENGTH = 200;

/**
 * CSV 로 내보낼 때 한 번에 읽는 행 수 — 상한이 아니라 나눠 읽는 크기예요.
 * 내보내기는 같은 필터의 **전체** 결과를 페이지 없이 내려야 해서, 끝까지 나눠 읽어요.
 */
export const PAYMENTS_EXPORT_BATCH_SIZE = 1000;

/* ─────────────────────────── 쿼리 ─────────────────────────── */

/** `YYYY-MM-DD` 이고 달력에 있는 날짜인지 (2026-02-30 같은 값은 거절) */
function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * `?date=` — 결제일(`payments.business_date`, Asia/Seoul 기준).
 * 보내지 않으면 **오늘**이에요. (결제일은 서버가 결제할 때 한국 날짜로 남겨요)
 */
const dateQuery = z
  .string({ error: 'date 는 YYYY-MM-DD 형식으로 보내 주세요.' })
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date 는 YYYY-MM-DD 형식으로 보내 주세요.')
  .refine(isCalendarDate, 'date 에 달력에 없는 날짜가 들어 있어요.')
  .optional();

/**
 * GET /admin/payments 쿼리
 *
 * - `page` · `size`: 페이지 (기본 1 페이지 · 20건, size 는 1~100)
 * - `date`: 결제일 (기본 오늘 · 한국 날짜)
 * - `boothId`: 부스로 거르기 (담당하지 않는 부스를 콕 집으면 403 FORBIDDEN)
 * - `source`: `print`(인쇄 QR) · `board`(메뉴판 QR)
 * - `refunded`: `true`(환불한 결제) · `false`(환불하지 않은 결제)
 * - `q`: 학번 또는 결제 번호 검색 (20자까지)
 *
 * 필터 · 검색은 첨부 openapi 의 요청 파라미터 표를 그대로 따라요. (`status` 대신 `refunded`)
 */
export const adminPaymentsQuery = z.object({
  page: z.coerce
    .number({ error: 'page 는 1 이상의 정수로 보내 주세요.' })
    .int('page 는 1 이상의 정수로 보내 주세요.')
    .min(1, 'page 는 1 이상의 정수로 보내 주세요.')
    .default(1),
  size: z.coerce
    .number({ error: `size 는 1~${PAYMENTS_MAX_SIZE} 사이의 정수로 보내 주세요.` })
    .int(`size 는 1~${PAYMENTS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .min(1, `size 는 1~${PAYMENTS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .max(PAYMENTS_MAX_SIZE, `size 는 1~${PAYMENTS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .default(PAYMENTS_DEFAULT_SIZE),
  date: dateQuery,
  boothId: z.coerce
    .number({ error: 'boothId 는 1 이상의 정수로 보내 주세요.' })
    .int('boothId 는 1 이상의 정수로 보내 주세요.')
    .min(1, 'boothId 는 1 이상의 정수로 보내 주세요.')
    .optional(),
  source: z
    .enum(PAYMENT_SOURCES, {
      error: 'source 는 print · board 중 하나로 보내 주세요.',
    })
    .optional(),
  refunded: z
    .enum(['true', 'false'], {
      error: 'refunded 는 true · false 중 하나로 보내 주세요.',
    })
    .transform((value) => value === 'true')
    .optional(),
  q: z
    .string({ error: 'q 는 문자열로 보내 주세요.' })
    .trim()
    .max(PAYMENT_SEARCH_MAX_LENGTH, `q 는 ${PAYMENT_SEARCH_MAX_LENGTH}자까지 보낼 수 있어요.`)
    .optional(),
});

export type AdminPaymentsQuery = z.infer<typeof adminPaymentsQuery>;

/** GET /admin/payments/export 쿼리 — 목록과 같은 필터, 페이지는 없어요. */
export const adminPaymentsExportQuery = adminPaymentsQuery.omit({ page: true, size: true });

export type AdminPaymentsExportQuery = z.infer<typeof adminPaymentsExportQuery>;

/**
 * GET /admin/payments/ranking 쿼리 — 날짜만 받아요.
 *
 * `date` 를 보내지 않으면 바자회 전체 기간(`bazaar_settings` 의 행사 기간)을 집계하고
 * 응답의 `date` 는 `null` 이에요. (첨부 openapi 「부스별 순위」)
 */
export const adminPaymentsRankingQuery = z.object({ date: dateQuery });

export type AdminPaymentsRankingQuery = z.infer<typeof adminPaymentsRankingQuery>;

/** 경로 값 `/admin/payments/{id}/refund` — 숫자가 아니면 400 VALIDATION_FAILED */
export const adminPaymentIdParams = z.object({
  id: z
    .string({ error: 'id 는 1 이상의 정수여야 해요.' })
    .regex(/^[1-9]\d*$/, 'id 는 1 이상의 정수여야 해요.')
    .refine((value) => Number.isSafeInteger(Number(value)), 'id 가 너무 커요.'),
});

/**
 * POST /admin/payments/{id}/refund 본문
 *
 * 본문 자체가 선택이에요. (첨부 openapi `requestBody.required: false`)
 * `reason` 도 선택이고, 남기면 환불 이력(`payment_refunds.reason`)과 관리 기록의 사유로 저장해요.
 * 본문을 보내지 않으면 기본값(`{}` — 사유 없음)으로 처리해요.
 */
export const adminPaymentRefundBody = z
  .object(
    {
      reason: z
        .string({ error: 'reason 은 문자열로 보내 주세요.' })
        .trim()
        .max(
          PAYMENT_REFUND_REASON_MAX_LENGTH,
          `reason 은 ${PAYMENT_REFUND_REASON_MAX_LENGTH}자까지 적을 수 있어요.`,
        )
        .optional(),
    },
    { error: '요청 본문은 JSON 객체로 보내 주세요.' },
  )
  .default({});

export type AdminPaymentRefundInput = z.infer<typeof adminPaymentRefundBody>;

/* ─────────────────────────── 응답 ─────────────────────────── */

/** 결제한 부스 (API 문서 booth) */
export interface AdminPaymentBoothRef {
  id: number;
  name: string;
}

/**
 * 구매자 (API 문서 buyer)
 *
 * 이름은 회원 행이 지워져도 남기려고 `string` 이에요. 이름이 비어 있는 회원이면 `''` 이 나가요.
 * 반 정보가 없는 방문객은 `studentNo` · `className` 이 `null` 이에요.
 */
export interface AdminPaymentBuyer {
  userId: number;
  name: string;
  studentNo: string | null;
  className: string | null;
}

/** 결제에 담긴 메뉴 한 줄 (결제 당시 이름 · 단가) */
export interface AdminPaymentLine {
  menuId: number;
  name: string;
  unitPrice: number;
  quantity: number;
  amount: number;
}

/** 결제 내역 한 건 (API 문서 GET /admin/payments 의 items[]) */
export interface AdminPaymentItem {
  id: number;
  /** 부스별 일일 결제 번호 */
  no: number;
  booth: AdminPaymentBoothRef;
  buyer: AdminPaymentBuyer;
  items: AdminPaymentLine[];
  total: number;
  /** 결제 시각 (UTC ISO 8601) */
  paidAt: string;
  status: PaymentStatus;
  source: PaymentSource;
  /** 환불한 시각. 환불하지 않았으면 null */
  refundedAt: string | null;
  /**
   * 환불한 관리자. 환불하지 않았으면 null 이고, 환불했으면 `{ adminId, name }` 이에요.
   * (첨부 openapi `AdminPayment.required` — 별도 `refund` 객체가 이 필드를 대신하지 않아요)
   */
  refundedBy: AdminRef | null;
}

/** 관리자 표시 (API 문서 AdminRef — `refundedBy` · `updatedBy` 와 같은 모양) */
export interface AdminRef {
  adminId: number;
  /** 관리자 표시 이름 (이름이 없으면 이메일) */
  name: string;
}

/**
 * 결제 통계 (API 문서 stats)
 *
 * 목록 · CSV · total 과 **같은 필터**로 세요. (openapi `stats` — 같은 조건 기준)
 * 그 결과에서 완료 결제 수 · 금액, 완료 결제 중 메뉴판 QR 비율, 환불 결제 수를 계산해요.
 * `refunded=true` 로 거르면 완료 결제가 0이라 `count` · `amount` · `boardRatio` 는 0 이에요.
 */
export interface AdminPaymentStats {
  /** 완료 결제 수 */
  count: number;
  /** 완료 결제 금액 합계 */
  amount: number;
  /** 완료 결제 중 메뉴판 QR(`board`)로 들어온 비율 (0~1, 소수 둘째 자리까지) */
  boardRatio: number;
  /** 환불된 결제 수 */
  refundCount: number;
}

export interface AdminPaymentPage {
  page: number;
  size: number;
  total: number;
  stats: AdminPaymentStats;
  items: AdminPaymentItem[];
}

/** 부스별 순위 한 줄 (API 문서 GET /admin/payments/ranking 의 items[]) */
export interface AdminPaymentRankingEntry {
  rank: number;
  boothId: number;
  boothName: string;
  paymentCount: number;
  amount: number;
}

export interface AdminPaymentRanking {
  /**
   * 집계한 결제일 (YYYY-MM-DD, 한국 날짜).
   * `date` 를 보내지 않아 바자회 전체 기간을 집계했으면 `null` 이에요.
   */
  date: string | null;
  items: AdminPaymentRankingEntry[];
}

/**
 * 환불에 남는 기록 (POST /admin/payments/{id}/refund 응답의 refund)
 *
 * API 문서의 응답이 `total` 뒤가 잘려 있어서, 화면이 환불 결과를 한 번에 그릴 수 있도록
 * 결제 상세(목록과 같은 모양)에 이 객체를 더해 돌려줘요. (PR 본문 확인 요청)
 */
export interface AdminPaymentRefundInfo {
  /** 환불 이력(`payment_refunds`) id */
  id: number;
  /** 환불한 관리자 */
  adminId: number;
  /** 관리자 표시 이름 (이름이 없으면 이메일) */
  name: string;
  /** 남긴 사유 (없으면 null) */
  reason: string | null;
  /** 환불한 시각 (UTC ISO 8601) */
  refundedAt: string;
  /** 환불로 돌아간 크레딧. 환불 뒤 잔액 */
  balanceAfter: number;
}

/** 결제 상세 + 환불 기록 (POST /admin/payments/{id}/refund 응답) */
export interface AdminPaymentRefundResult extends AdminPaymentItem {
  refund: AdminPaymentRefundInfo;
}

/* ─────────────────────────── CSV ─────────────────────────── */

/**
 * CSV 열 이름 (엑셀에서 바로 열 수 있게 한국어, 코드 값은 API 응답과 같은 영문)
 *
 * 한 결제의 메뉴는 `타코야끼 8알 × 2 · 라무네` 처럼 한 칸에 모아요.
 */
export const PAYMENTS_CSV_HEADER = [
  '결제 ID',
  '결제 번호',
  '결제일',
  '부스',
  '구매자',
  '학번',
  '반',
  '메뉴',
  '합계',
  '출처',
  '상태',
  '결제 시각',
  '환불 시각',
] as const;

/** 메뉴 한 줄을 `이름 × 수량` 으로 (수량이 1이면 이름만) */
export function itemsSummary(items: readonly AdminPaymentLine[]): string {
  return items
    .map(({ name, quantity }) => (quantity === 1 ? name : `${name} × ${quantity}`))
    .join(' · ');
}
