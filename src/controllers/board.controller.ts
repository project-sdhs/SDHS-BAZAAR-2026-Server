import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { BoardConnectLocals } from '../middlewares/board-booth-code.js';
import type { BoardDeviceLocals } from '../middlewares/board-device-auth.js';
import type { BoardConnectResult, BoardMe } from '../models/board.model.js';
import * as boardService from '../services/board.service.js';

/** POST /boards/connect — 부스 코드로 메뉴판 기기를 연결해요. */
export async function connectBoard(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, BoardConnectLocals>,
  res: Response<BoardConnectResult, BoardConnectLocals>,
): Promise<void> {
  res.json(await boardService.connectBoard(res.locals.boardBoothId));
}

/** GET /boards/me — 이 기기에 연결된 부스의 메뉴판 정보 (부스 · 메뉴 · 운영 상태 · 인기 메뉴 · 주문 QR) */
export async function getBoardMe(
  req: Request<ParamsDictionary, unknown, unknown, ParsedQs, BoardDeviceLocals>,
  res: Response<BoardMe, BoardDeviceLocals>,
): Promise<void> {
  res.json(
    await boardService.getBoardMe(res.locals.boardDevice.boothId, {
      requestOrigin: requestOrigin(req),
    }),
  );
}

/**
 * 요청이 들어온 주소 (`<프로토콜>://<호스트>`).
 * .env 에 배포한 웹 주소(`ORDER_QR_WEB_ORIGIN`)가 없을 때 주문 QR 값에 써요.
 * `app.set('trust proxy', 'loopback')` 이라 역방향 프록시 뒤에서도 `X-Forwarded-Proto` 를 따라요.
 */
function requestOrigin(req: Request): string | null {
  const host = req.get('host');

  return host === undefined ? null : `${req.protocol}://${host}`;
}
