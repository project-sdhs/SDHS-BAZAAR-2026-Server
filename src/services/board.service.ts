import {
  BOARD_POPULAR_MENU_LIMIT,
  type BoardConnectResult,
  type BoardMe,
} from '../models/board.model.js';
import * as boardRepository from '../repositories/board.repository.js';
import * as boothDetailRepository from '../repositories/booth-detail.repository.js';
import { NotFoundError } from '../utils/http-error.js';
import { getSeoulDate } from './bazaar-operation.service.js';
import { connectBoardDevice } from './board-device.service.js';

/**
 * SRV-32: 메뉴판 서비스.
 *
 * - 연결은 SRV-07 의 `connectBoardDevice()` 를 그대로 써요. 한 트랜잭션에서 부스 행을 잠그고
 *   같은 부스의 이전 기기를 폐기한 뒤 새 기기를 넣어요. (이전 기기는 401 BOARD_REPLACED)
 * - 메뉴판 정보는 부스 · 메뉴 · 주문 QR · 인기 메뉴를 한 번에 돌려줘요.
 *   메뉴는 판매 중지 메뉴도 함께 보내서 메뉴판이 품절 표시를 그릴 수 있게 해요. (SRV-23 과 같은 기준)
 */

/** 메뉴판 기기를 연결하고 기기 토큰을 돌려줘요. (토큰 원문은 응답에서 한 번만) */
export async function connectBoard(boothId: number): Promise<BoardConnectResult> {
  const { token } = await connectBoardDevice(boothId);

  return { token, boothId };
}

/**
 * 이 기기가 연결된 부스의 메뉴판 정보.
 * 연결 뒤에 부스가 지워졌으면 404 NOT_FOUND 예요.
 */
export async function getBoardMe(boothId: number, now: Date = new Date()): Promise<BoardMe> {
  const booth = await boardRepository.findBoothSummary(boothId, now);

  if (booth === null) {
    throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
  }

  const [menus, qr, popularMenus] = await Promise.all([
    boothDetailRepository.findMenus(boothId),
    boardRepository.findActiveQr(boothId),
    boardRepository.findPopularMenus(boothId, getSeoulDate(now), BOARD_POPULAR_MENU_LIMIT),
  ]);

  return { booth, menus, qr, popularMenus };
}
