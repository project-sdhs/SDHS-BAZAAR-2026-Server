import type { RequestHandler } from 'express';
import type { ParsedQs } from 'qs';

/** 경로의 부스 id 를 숫자로 바꿔 둔 res.locals */
export interface BoothIdLocals {
  boothId: number;
}

type BoothParams = { id: string };

const BOOTH_ID = /^[1-9]\d*$/;

/**
 * 경로의 `:id` 가 양의 정수가 아니면 이 라우터의 부스가 아니에요. (`/booths/map` 같은 고정 경로)
 *
 * `next('route')` 로 이 라우터의 나머지 미들웨어(쿼리 검증 · 컨트롤러)를 건너뛰고
 * 다음 라우터로 넘겨요. 그래서 고정 경로 라우터가 뒤에 붙어도 404 로 가로채지 않아요.
 * 아무 라우터도 받지 않으면 공통 404 `NOT_FOUND` 가 나가서 응답은 지금과 같아요.
 *
 * `requireAppAuth` 다음에 붙여서, 토큰이 없으면 지금처럼 `401 UNAUTHORIZED` 가 나가요.
 */
export const boothIdParam: RequestHandler<
  BoothParams,
  unknown,
  unknown,
  ParsedQs,
  BoothIdLocals
> = (req, res, next) => {
  const rawId = req.params.id;
  const boothId = BOOTH_ID.test(rawId) ? Number(rawId) : Number.NaN;

  if (!Number.isSafeInteger(boothId)) {
    next('route');
    return;
  }

  res.locals.boothId = boothId;
  next();
};
