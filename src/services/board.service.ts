import { getOrderQrOrigin } from '../config/order-qr.js';
import { withTransaction } from '../db/transaction.js';
import {
  BOARD_POPULAR_MENU_LIMIT,
  boardClosesAt,
  boardOrderQrValue,
  randomQrCode,
  type BoardConnectResult,
  type BoardMe,
} from '../models/board.model.js';
import { lockSingleton } from '../repositories/bazaar-settings.repository.js';
import * as boardRepository from '../repositories/board.repository.js';
import * as boothDetailRepository from '../repositories/booth-detail.repository.js';
import { findBoothOperation } from '../repositories/booth-operation.repository.js';
import { InternalServerError, NotFoundError } from '../utils/http-error.js';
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

/** 새 QR 코드가 이전 발급 이력과 겹쳤을 때 다시 뽑아 보는 횟수 (10자리 영문 · 숫자라 실제로는 거의 겹치지 않아요) */
const QR_CODE_ISSUE_ATTEMPTS = 5;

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

  const [booth, menus, operation, activeQrCode, popularMenuIds] = await Promise.all([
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

  if (orderQrOrigin === null) {
    // 인쇄 QR 은 로컬 IP 로 스캔되지 않아요. 그래서 주문 QR 값은 배포 주소로만 만들어요.
    throw new InternalServerError({
      code: 'ORDER_QR_ORIGIN_MISSING',
      message: '주문 QR 주소(ORDER_QR_WEB_ORIGIN)가 설정되지 않았어요.',
    });
  }

  // BoardMe.required: 활성 QR 이 없으면 메뉴판이 QR 을 그릴 수 없어서 그 자리에서 하나 발급해요.
  const qrCode = activeQrCode ?? (await issueActiveQrCode(boothId));

  return {
    booth,
    menus,
    orderingPaused: operation.orderingPaused,
    pausedAt: operation.pausedAt,
    closesAt: boardClosesAt(businessDate, operation.closeTime),
    popularMenuIds,
    orderQrValue: boardOrderQrValue(orderQrOrigin, qrCode),
  };
}

/**
 * 활성 QR 이 하나도 없는 부스에 QR 을 하나 발급해요.
 *
 * 부스 행을 잠그고 그 안에서 다시 확인해서, 메뉴판이 동시에 여러 번 조회해도 활성 QR 은 하나예요.
 *
 * ERD 규칙 28 — QR 을 발급하는 트랜잭션은 **설정 행 → 부스 행** 순서로 잠그고, 새 코드를
 * **이전 QR 전체(비활성 · 지운 이력 포함)** 와 대조해 겹치면 다시 뽑아요. 겹치지 않는 코드만 저장해요.
 * 부스가 그사이 지워졌으면 404 NOT_FOUND 예요.
 */
async function issueActiveQrCode(boothId: number): Promise<string> {
  return withTransaction(async (connection) => {
    // 설정 행을 먼저 잠그고 부스 행을 잠가요. (QR 발급 경로가 모두 같은 순서 — 교착 방지)
    await lockSingleton(connection);

    if (!(await boardRepository.lockBoothForQr(connection, boothId))) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    // 잠금을 기다리는 사이 다른 요청이 발급했을 수 있어요.
    const issued = await boardRepository.findActiveQrCode(boothId);
    if (issued !== null) {
      return issued;
    }

    for (let attempt = 0; attempt < QR_CODE_ISSUE_ATTEMPTS; attempt += 1) {
      const code = randomQrCode();

      // 이전에 발급한 QR 어느 것과도 겹치면 다시 뽑아요. (다른 부스의 코드 포함)
      if (await boardRepository.existsQrCodeInHistory(connection, code)) {
        continue;
      }

      await boardRepository.insertActiveQrCode(connection, boothId, code);

      return code;
    }

    throw new InternalServerError({
      code: 'QR_CODE_GENERATION_FAILED',
      message: '주문 QR 코드를 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.',
    });
  });
}
