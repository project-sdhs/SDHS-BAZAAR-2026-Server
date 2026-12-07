import type { RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import { findByTokenHash, touchLastSeen } from '../repositories/board-device.repository.js';
import { hashBoardToken, onBoardDeviceRevoked } from '../services/board-device.service.js';
import { UnauthorizedError } from '../utils/http-error.js';

/** 인증을 통과한 메뉴판 기기 (res.locals.boardDevice) */
export interface AuthenticatedBoardDevice {
  id: number;
  boothId: number;
}

export interface BoardDeviceLocals {
  boardDevice: AuthenticatedBoardDevice;
}

/** 랜덤 32바이트를 base64url 로 쓴 기기 토큰 (43자) */
const BOARD_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Authorization: Board <기기 토큰>  (공통 규칙 4. 'Board' 는 대소문자를 가리지 않아요) */
const BOARD_SCHEME = /^Board\s+(\S+)$/i;

/**
 * SRV-07: 메뉴판 기기 토큰 확인. `/boards/me` 와 메뉴판 실시간 스트림에 붙여요.
 *
 * - 헤더는 `Authorization: Board <토큰>` 이에요. `Bearer` 는 앱 Access 토큰 자리라 받지 않아요.
 * - 토큰이 없거나 모양이 틀리거나 모르는 토큰이면 401 `UNAUTHORIZED`,
 *   같은 부스에 다른 기기가 연결돼 폐기된 토큰이면 401 `BOARD_REPLACED` 예요.
 * - 통과한 요청이 열려 있는 동안 그 기기가 폐기되면 응답을 끝내요.
 *   (이미 열린 `/boards/me/stream` 도 새 기기가 연결되는 순간 끊겨요)
 *
 * @example
 * boardsRouter.get('/me', boardDeviceAuth, getBoardMe);  // res.locals.boardDevice.boothId
 */
export const boardDeviceAuth: RequestHandler<
  ParamsDictionary,
  unknown,
  unknown,
  ParsedQs,
  BoardDeviceLocals
> = async (req, res, next) => {
  const match = BOARD_SCHEME.exec(req.get('authorization') ?? '');
  const token = match?.[1];

  if (!token || !BOARD_TOKEN.test(token)) {
    next(new UnauthorizedError({ message: '메뉴판 기기 인증이 필요해요.' }));
    return;
  }

  const device = await findByTokenHash(hashBoardToken(token));

  if (!device) {
    next(new UnauthorizedError({ message: '메뉴판 기기 인증 정보가 올바르지 않아요.' }));
    return;
  }

  if (device.revokedAt !== null) {
    next(
      new UnauthorizedError({
        code: 'BOARD_REPLACED',
        message: '메뉴판에 다른 기기가 연결돼서 이 기기의 토큰이 막혔어요.',
      }),
    );
    return;
  }

  await touchLastSeen(device.id);
  res.locals.boardDevice = { id: device.id, boothId: device.boothId };
  closeWhenRevoked(device.id, res);
  next();
};

/**
 * 응답이 열려 있는 동안 기기가 폐기되면 응답을 끝내요. 응답이 닫히면 리스너를 떼요.
 * 이미 보내기 시작한 응답(스트림)만 끝내고, 아직 처리 중인 일반 요청은 그대로 마치게 둬요.
 */
function closeWhenRevoked(deviceId: number, res: Parameters<typeof boardDeviceAuth>[1]): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }

  const stop = onBoardDeviceRevoked(deviceId, () => {
    if (res.headersSent && !res.writableEnded) {
      res.end();
    }
  });

  res.once('close', stop);
}
