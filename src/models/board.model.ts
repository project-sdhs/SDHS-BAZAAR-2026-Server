import { z } from 'zod';

import type { BoothMenu, BoothSummary } from './booth-detail.model.js';

/**
 * SRV-32: 메뉴판(키오스크) 기기 연결 · 메뉴판 정보 · 실시간 스트림.
 *
 * - POST /boards/connect    : 부스 코드로 메뉴판 기기를 연결하고 기기 토큰을 받아요.
 * - GET  /boards/me         : 이 기기에 연결된 부스의 메뉴판 정보 (부스 · 메뉴 · 주문 QR · 인기 메뉴)
 * - GET  /boards/me/stream  : 메뉴판 실시간 스트림 (SRV-17)
 *
 * API 문서(`디지텍 바자회 API` → 메뉴판)에 있는 응답 필드를 그대로 써요.
 * 부스는 `GET /booths` 의 부스 요약, 메뉴는 `GET /booths/{id}/menus` 의 메뉴와 같은 모양이에요.
 */

/** 부스 코드는 `booths.booth_code` 와 같은 숫자 6자리예요. (예: 230001) */
export const BOARD_CODE_PATTERN = /^\d{6}$/;

/**
 * POST /boards/connect 본문.
 *
 * 메뉴판 화면에서 직원이 부스 코드(6자리)를 넣어요.
 * API 문서에는 응답 표만 있어서, 요청 본문은 `booths.booth_code` 에 맞춰 `{ boothCode }` 로 정했어요.
 * (SRV-12 요청 횟수 제한도 이 "검증된 부스 코드"를 키로 쓰도록 이미 맞춰져 있어요)
 */
export const boardConnectBody = z.object(
  {
    boothCode: z
      .string({ error: 'boothCode 는 문자열로 보내 주세요.' })
      .trim()
      .regex(BOARD_CODE_PATTERN, 'boothCode 는 숫자 6자리예요. (예: 230001)'),
  },
  { error: '요청 본문은 JSON 객체로 보내 주세요.' },
);

export type BoardConnectBody = z.output<typeof boardConnectBody>;

/**
 * POST /boards/connect 응답.
 *
 * `token` 원문은 이 응답에서만 볼 수 있어요. DB 에는 SHA-256 해시만 남아요. (SRV-07)
 * 앱 · 메뉴판은 다음 요청부터 `Authorization: Board <token>` 으로 보내요.
 */
export interface BoardConnectResult {
  token: string;
  boothId: number;
}

/**
 * GET /boards/me 응답 (API 문서의 `BoardMe`).
 *
 * 모든 필드가 필수예요. 메뉴판이 주문 정지 · 오늘 마감을 표시하고 QR 을 띄울 수 있게
 * 운영 상태(`orderingPaused` · `pausedAt` · `closesAt`)와 인기 메뉴 id · 주문 QR 값을 함께 보내요.
 */
export interface BoardMe {
  booth: BoothSummary;
  menus: BoothMenu[];
  /** 주문을 잠시 멈춘 상태인지. 부스 운영(SRV-30)의 주문 정지와 같은 값이에요. */
  orderingPaused: boolean;
  /** 주문 정지를 누른 시각 (ISO 8601). 정지 중이 아니면 null 이에요. */
  pausedAt: string | null;
  /** 오늘(Asia/Seoul) 마감 시각 (ISO 8601, `+09:00`). 오늘 날짜에 부스의 마감 시각을 붙인 값이에요. */
  closesAt: string;
  /** 오늘(Asia/Seoul) 완료 결제에서 가장 많이 팔린 메뉴 id — 최대 2개. 결제가 없으면 빈 배열이에요. */
  popularMenuIds: number[];
  /** 메뉴판에 띄우는 주문 QR 값 (`<웹 주소>/q/{코드}?src=board`). 발급된 QR 이 없으면 null 이에요. */
  orderQrValue: string | null;
}

/** 메뉴판에 내려주는 인기 메뉴 id 개수 (API 문서 `BoardMe.popularMenuIds` 최대 2개) */
export const BOARD_POPULAR_MENU_LIMIT = 2;

/**
 * 주문 QR 값.
 *
 * 앱(`QrPayload`)은 주소에서 마지막 두 칸이 `q` · 코드인지 보고, `src` 로 출처를 읽어요.
 * 그래서 메뉴판 주문 QR 값은 `<웹 주소>/q/{코드}?src=board` 예요.
 * `orderQrOrigin` 은 .env 의 `ORDER_QR_WEB_ORIGIN`(배포한 웹 주소)이고, 끝의 `/` 는 있어도 없어도 돼요.
 */
export function boardOrderQrValue(orderQrOrigin: string, code: string): string {
  return `${orderQrOrigin.replace(/\/+$/, '')}/q/${code}?src=board`;
}

/**
 * 오늘 마감 시각 (`closesAt`).
 *
 * 한국 날짜(`YYYY-MM-DD`)에 부스 마감 시각(`HH:mm:ss`, `booths.close_time`)을 붙여 `+09:00` 오프셋을 붙여요.
 * 예: `('2026-12-07', '15:00:00')` → `'2026-12-07T15:00:00+09:00'`
 */
export function boardClosesAt(seoulDate: string, closeTime: string): string {
  const [hour = '00', minute = '00', second = '00'] = closeTime.split(':');

  return `${seoulDate}T${hour}:${minute}:${second}+09:00`;
}

/**
 * 메뉴판 실시간 스트림 채널 (SRV-17 채널 규칙 `board:{부스 id}`).
 * 이벤트: `menu.updated` · `booth.status` · `qr.reissued`
 */
export function boardStreamChannel(boothId: number): string {
  return `board:${boothId}`;
}
