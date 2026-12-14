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

/** 메뉴판에 띄우는 주문 QR. 발급된 QR 이 없으면 null 이에요. */
export interface BoardQr {
  /** `booth_qr_codes.code` (영문 + 숫자 10자리) */
  code: string;
  /** QR 에 담는 값. 앱은 이 값으로 `GET /pay/qr/{code}` 를 불러요. */
  value: string;
}

/** 오늘 그 부스에서 가장 많이 팔린 메뉴 (인기 메뉴) */
export interface BoardPopularMenu {
  id: number;
  name: string;
  /** 지금 메뉴 가격 (결제 당시 단가가 아니라 지금 값) */
  price: number;
  imageUrl: string | null;
  /** 오늘 완료된 결제에서 팔린 수량 합계 */
  soldCount: number;
}

/** GET /boards/me 응답 */
export interface BoardMe {
  booth: BoothSummary;
  menus: BoothMenu[];
  qr: BoardQr | null;
  popularMenus: BoardPopularMenu[];
}

/** 메뉴판에 보여 주는 인기 메뉴 개수 */
export const BOARD_POPULAR_MENU_LIMIT = 3;

/**
 * 메뉴판 실시간 스트림 채널 (SRV-17 채널 규칙 `board:{부스 id}`).
 * 이벤트: `menu.updated` · `booth.status` · `qr.reissued`
 */
export function boardStreamChannel(boothId: number): string {
  return `board:${boothId}`;
}
