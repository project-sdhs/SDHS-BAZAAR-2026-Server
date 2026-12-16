import { getOrderQrOrigin } from '../config/order-qr.js';
import {
  BOARD_POPULAR_MENU_LIMIT,
  boardClosesAt,
  boardOrderQrValue,
  type BoardConnectResult,
  type BoardMe,
} from '../models/board.model.js';
import * as boardRepository from '../repositories/board.repository.js';
import * as boothDetailRepository from '../repositories/booth-detail.repository.js';
import { findBoothOperation } from '../repositories/booth-operation.repository.js';
import { NotFoundError } from '../utils/http-error.js';
import { getSeoulDate } from './bazaar-operation.service.js';
import { connectBoardDevice } from './board-device.service.js';

/**
 * SRV-32: 메뉴판 서비스.
 *
 * - 연결은 SRV-07 의 `connectBoardDevice()` 를 그대로 써요. 한 트랜잭션에서 부스 행을 잠그고
 *   같은 부스의 이전 기기를 폐기한 뒤 새 기기를 넣어요. (이전 기기는 401 BOARD_REPLACED)
 * - 메뉴판 정보는 부스 · 메뉴 · 주문 QR · 인기 메뉴에 더해 운영 상태(주문 정지 · 오늘 마감)를
 *   한 번에 돌려줘요. 운영 상태는 부스 운영(SRV-13 · SRV-30)과 같은 값을 써요.
 *   메뉴는 판매 중지 메뉴도 함께 보내서 메뉴판이 품절 표시를 그릴 수 있게 해요. (SRV-23 과 같은 기준)
 */

/** 메뉴판 기기를 연결하고 기기 토큰을 돌려줘요. (토큰 원문은 응답에서 한 번만) */
export async function connectBoard(boothId: number): Promise<BoardConnectResult> {
  const { token } = await connectBoardDevice(boothId);

  return { token, boothId };
}

export interface BoardMeOptions {
  /** 운영 상태 · 한국 날짜 계산 시각. 기본값은 지금이에요. */
  now?: Date;
  /**
   * 주문 QR 값에 쓸 웹 주소의 대신 쓸 값 (요청이 들어온 주소).
   * .env 의 `ORDER_QR_WEB_ORIGIN`(배포한 웹 주소)이 있으면 그 값이 먼저예요.
   */
  requestOrigin?: string | null;
}

/**
 * 이 기기가 연결된 부스의 메뉴판 정보.
 * 연결 뒤에 부스가 지워졌으면 404 NOT_FOUND 예요.
 */
export async function getBoardMe(boothId: number, options: BoardMeOptions = {}): Promise<BoardMe> {
  const now = options.now ?? new Date();
  const businessDate = getSeoulDate(now);

  const [booth, menus, operation, qrCode, popularMenuIds] = await Promise.all([
    boardRepository.findBoothSummary(boothId, now),
    boothDetailRepository.findMenus(boothId),
    findBoothOperation(boothId),
    boardRepository.findActiveQrCode(boothId),
    boardRepository.findPopularMenuIds(boothId, businessDate, BOARD_POPULAR_MENU_LIMIT),
  ]);

  // 부스 요약과 운영 상태를 같은 부스 행에서 읽어요. 그사이 지워졌으면 둘 다 없어요.
  if (booth === null || operation === null) {
    throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
  }

  // 배포한 웹 주소(ORDER_QR_WEB_ORIGIN)를 먼저 쓰고, 설정이 없으면 요청이 들어온 주소를 써요.
  const orderQrOrigin = getOrderQrOrigin() ?? options.requestOrigin ?? null;

  return {
    booth,
    menus,
    orderingPaused: operation.orderingPaused,
    pausedAt: operation.pausedAt,
    closesAt: boardClosesAt(businessDate, operation.closeTime),
    popularMenuIds,
    orderQrValue:
      qrCode === null || orderQrOrigin === null ? null : boardOrderQrValue(orderQrOrigin, qrCode),
  };
}
