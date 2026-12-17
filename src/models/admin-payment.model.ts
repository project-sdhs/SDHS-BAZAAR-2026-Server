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

/** 검색어 길이 (이름 · 학번 · 부스 이름) */
export const PAYMENT_SEARCH_MAX_LENGTH = 50;

/** 환불 사유 칼럼 길이 (migrations/031 의 reason VARCHAR(200)) */
export const PAYMENT_REFUND_REASON_MAX_LENGTH = 200;

/** CSV 로 내보내는 최대 행 수 (화면 없이 한 번에 받는 양의 상한) */
export const PAYMENTS_EXPORT_MAX_ROWS = 5000;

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
 * - `status`: `completed`(완료) · `refunded`(환불)
 * - `q`: 구매자 이름 · 학번 · 부스 이름 검색 (50자까지)
 *
 * **API 문서에 쿼리 표가 없어서** 화면이 필요로 하는 값으로 정했어요. (PR 본문 확인 요청)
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
  status: z
    .enum(PAYMENT_STATUSES, {
      error: 'status 는 completed · refunded 중 하나로 보내 주세요.',
    })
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

/** GET /admin/payments/ranking 쿼리 — 날짜만 받아요. (기본 오늘) */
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
 * `reason` 은 선택이에요. 남기면 환불 이력(`payment_refunds.reason`)과 관리 기록의 사유로 저장해요.
 * (API 문서에 본문 표가 없어서 정했어요 — PR 본문 확인 요청)
 */
export const adminPaymentRefundBody = z.object(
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
);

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
}

/**
 * 결제 통계 (API 문서 stats)
 *
 * 화면 위쪽의 요약이라 **상태 필터와 상관없이** 같은 날짜 · 부스 · 검색 조건의 결제로 세요.
 * (상태를 `refunded` 로 걸러도 총 결제 수 · 금액은 그대로 보여요)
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
  /** 집계한 결제일 (YYYY-MM-DD, 한국 날짜) */
  date: string;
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
