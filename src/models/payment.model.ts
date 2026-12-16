import { z } from 'zod';

import type { BoothSummary } from './booth-detail.model.js';

/**
 * SRV-28: QR 결제 (QR 조회 · 결제 · 결제 상세)
 *
 * API 문서(`디지텍 바자회 API` → QR 결제)의 요청 · 응답 필드를 그대로 써요.
 * 앱(`SDHS-BAZAAR-2026-App`)의 `payment_repository.dart` · `payment.dart` · `qr_pay.dart`
 * 가 보내고 읽는 모양과도 같아요.
 */

/** QR 출처: 인쇄한 QR(`print`) · 메뉴판 태블릿의 QR(`board`) */
export const paymentSource = z.enum(['print', 'board']);

export type PaymentSource = z.output<typeof paymentSource>;

/** 부스 QR 코드: 영문 · 숫자 10자리 (`K7Q2M9X4TB`) */
const qrCode = z.string().regex(/^[A-Za-z0-9]{10}$/, 'QR 코드는 영문 · 숫자 10자리예요.');

/** 한 번에 담을 수 있는 메뉴 줄 수 (DB `payment_items.line_no` CHECK 1~20) */
const MAX_ITEMS = 20;
/** 메뉴 한 줄의 수량 (DB `payment_items.quantity` CHECK 1~20) */
const MAX_QUANTITY = 20;
/** 메뉴 단가 상한 (DB `menus.price` CHECK 1~100,000) × 줄 수 × 수량 */
const MAX_TOTAL = 100_000 * MAX_ITEMS * MAX_QUANTITY;

/** `GET /payments/{id}` 경로 — 1 이상의 정수만 받아요. */
export const paymentIdParams = z.object({
  id: z.coerce.number().int().positive(),
});

export type PaymentIdParams = z.output<typeof paymentIdParams>;

/** `GET /pay/qr/{code}` 경로 */
export const qrPayParams = z.object({ code: qrCode });

export type QrPayParams = z.output<typeof qrPayParams>;

/**
 * `GET /pay/qr/{code}?src=` 쿼리.
 *
 * - `src` 는 인쇄 QR 이면 `print`, 메뉴판 QR 이면 `board` 예요. 없으면 `print`.
 * - 모르는 값(`1` · `tablet` …)은 400 `VALIDATION_FAILED` (`fields.src`)
 */
export const qrPayQuery = z.object({ src: paymentSource.optional() });

export type QrPayQuery = z.output<typeof qrPayQuery>;

/** 결제 요청의 메뉴 한 줄 */
export const paymentItemBody = z.object({
  menuId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});

export type PaymentItemBody = z.output<typeof paymentItemBody>;

/**
 * `POST /payments` 본문.
 *
 * - `qrCode`: 스캔한 QR 코드 (영문 · 숫자 10자리)
 * - `source`: QR 출처 (`print` · `board`)
 * - `items`: 같은 메뉴는 한 번만 (서버가 `menuId` 중복을 400 으로 막아요)
 * - `clientTotal`: 앱이 화면에 보여 준 합계. 서버가 다시 계산한 합계와 다르면 409 `MENU_CHANGED`
 */
export const createPaymentBody = z.object({
  qrCode,
  source: paymentSource,
  items: z
    .array(paymentItemBody)
    .min(1)
    .max(MAX_ITEMS)
    .refine((items) => new Set(items.map((item) => item.menuId)).size === items.length, {
      message: '같은 메뉴는 한 번만 담아 주세요.',
    }),
  clientTotal: z.number().int().min(0).max(MAX_TOTAL),
});

export type CreatePaymentBody = z.output<typeof createPaymentBody>;

/** 결제 화면에 보여 줄 메뉴 (`GET /pay/qr/{code}` 의 `menus` 한 줄) */
export interface PayMenu {
  id: number;
  name: string;
  description: string | null;
  price: number;
  onSale: boolean;
  sortOrder: number;
  imageUrl: string | null;
}

/** `GET /pay/qr/{code}` 200 — QR 로 읽은 결제 화면 정보 */
export interface QrPayInfo {
  code: string;
  source: PaymentSource;
  /** 부스 요약 (`GET /booths` 의 한 줄과 같은 모양) */
  booth: BoothSummary;
  /** 판매 중인 메뉴만 표시 순서대로. 품절 · 삭제된 메뉴는 결제할 때 409 `MENU_CHANGED` 로 알려 줘요. */
  menus: PayMenu[];
  /** 지금 내 크레딧 잔액 */
  balance: number;
}

/** 결제한 부스 (id · 이름만) */
export interface PaymentBooth {
  id: number;
  name: string;
}

/** 결제한 메뉴 한 줄 (결제 당시 이름 · 단가를 복사해 둬요) */
export interface PaymentLine {
  menuId: number;
  name: string;
  unitPrice: number;
  quantity: number;
  /** `unitPrice × quantity` */
  amount: number;
}

/** `POST /payments` 200 · `GET /payments/{id}` 200 의 공통 부분 */
export interface PaymentReceipt {
  id: number;
  /** 부스별 일일 결제 번호 (손님 호출용) */
  no: number;
  booth: PaymentBooth;
  total: number;
  balanceBefore: number;
  balanceAfter: number;
  items: PaymentLine[];
  paidAt: string;
}

/** `GET /payments/{id}` 200 — 결제 상세 (영수증 + 상태 · 출처 · 환불 시각) */
export interface PaymentDetail extends PaymentReceipt {
  status: 'completed' | 'refunded';
  source: PaymentSource;
  /** 환불된 결제가 아니면 null */
  refundedAt: string | null;
}
