import { Router } from 'express';

import { connectBoard, getBoardMe } from '../controllers/board.controller.js';
import { boardDeviceAuth, type BoardDeviceLocals } from '../middlewares/board-device-auth.js';
import { resolveBoardBooth } from '../middlewares/board-booth-code.js';
import { rateLimitPolicies } from '../middlewares/rate-limit-policies.js';
import { openSseStream } from '../middlewares/sse.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { boardConnectBody, boardStreamChannel } from '../models/board.model.js';

/**
 * SRV-32: 메뉴판(키오스크).
 *
 * - `POST /boards/connect` 는 로그인 없이 부스 코드로 연결해요.
 *   본문 검증(400) → 부스 코드 확인(404) → IP + 부스 코드 기준 요청 횟수 제한(429) 순서예요.
 *   (SRV-04 · SRV-12) 요청 횟수 제한이 검증된 부스 코드를 키로 쓰도록 `resolveBoardBooth` 가
 *   `res.locals.verifiedBoardConnect` 를 채운 뒤에 제한을 붙여요.
 * - `GET /boards/me` · `GET /boards/me/stream` 은 기기 토큰(`Authorization: Board <토큰>`)이 필요해요.
 *   (SRV-07) 새 기기가 연결돼 폐기된 기기는 401 `BOARD_REPLACED` 를 받아요.
 * - 메뉴판은 앱 공개 여부와 상관없이 켜 두는 기기라서 `APP_NOT_OPEN`(503) 검사를 하지 않아요.
 *   API 문서의 메뉴판 상태 표에도 503 이 없어요.
 */
export const boardRouter = Router();

boardRouter.post(
  '/connect',
  validateRequest({ body: boardConnectBody }),
  resolveBoardBooth,
  rateLimitPolicies.menu,
  connectBoard,
);

boardRouter.get('/me', boardDeviceAuth, getBoardMe);

boardRouter.get(
  '/me/stream',
  boardDeviceAuth,
  // 스트림은 `board:{부스 id}` 채널로 보내요. 부스 id 는 기기 토큰 확인(SRV-07)이 넣어 둬요.
  openSseStream((_req, res) =>
    boardStreamChannel((res.locals as BoardDeviceLocals).boardDevice.boothId),
  ),
);
