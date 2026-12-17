import type { RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { boardConnectBody } from '../models/board.model.js';
import * as boardRepository from '../repositories/board.repository.js';
import { NotFoundError } from '../utils/http-error.js';
import type { ValidatedRequestLocals } from './validate-request.js';

/**
 * SRV-32: 메뉴판 연결 요청에서 부스 코드를 확인해 부스를 찾아 둬요.
 *
 * 이 미들웨어가 있어야 SRV-12 요청 횟수 제한(`rateLimitPolicies.menu`)이 **검증된** 부스 코드로
 * 키를 만들 수 있어요. (`res.locals.verifiedBoardConnect`) 본문의 코드를 그대로 쓰면 없는 코드를
 * 마구 넣어 횟수 제한을 피할 수 있으니, 반드시 이 미들웨어 다음에 제한을 붙여요.
 *
 * 없는 코드 · 지운 부스는 404 NOT_FOUND 예요. (API 문서 POST /boards/connect 상태 표)
 */
export interface BoardConnectLocals {
  /** 요청 횟수 제한 키에 쓰는, 검증을 통과한 부스 코드 */
  verifiedBoardConnect: { boothCode: string };
  /** 검증을 통과한 부스 id (연결 API 가 이 값으로 기기를 만들어요) */
  boardBoothId: number;
}

type BoardConnectRequestLocals = ValidatedRequestLocals<{ body: typeof boardConnectBody }> &
  BoardConnectLocals;

export const resolveBoardBooth: RequestHandler<
  ParamsDictionary,
  unknown,
  unknown,
  ParsedQs,
  BoardConnectRequestLocals
> = async (_req, res, next) => {
  const { boothCode } = res.locals.validated.body;
  const boothId = await boardRepository.findBoothIdByCode(boothCode);

  if (boothId === null) {
    next(new NotFoundError({ message: '부스를 찾을 수 없어요.' }));
    return;
  }

  res.locals.verifiedBoardConnect = { boothCode };
  res.locals.boardBoothId = boothId;
  next();
};
