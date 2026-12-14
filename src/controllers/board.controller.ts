import type { Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { BoardDeviceLocals } from '../middlewares/board-device-auth.js';
import type { BoardConnectLocals } from '../middlewares/board-booth-code.js';
import type { BoardConnectResult, BoardMe } from '../models/board.model.js';
import * as boardService from '../services/board.service.js';

/** POST /boards/connect — 부스 코드로 메뉴판 기기를 연결해요. */
export async function connectBoard(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, BoardConnectLocals>,
  res: Response<BoardConnectResult, BoardConnectLocals>,
): Promise<void> {
  res.json(await boardService.connectBoard(res.locals.boardBoothId));
}

/** GET /boards/me — 이 기기에 연결된 부스의 메뉴판 정보 (부스 · 메뉴 · 주문 QR · 인기 메뉴) */
export async function getBoardMe(
  _req: Request<ParamsDictionary, unknown, unknown, ParsedQs, BoardDeviceLocals>,
  res: Response<BoardMe, BoardDeviceLocals>,
): Promise<void> {
  res.json(await boardService.getBoardMe(res.locals.boardDevice.boothId));
}
