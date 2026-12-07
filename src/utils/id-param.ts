import type { ParamsDictionary } from 'express-serve-static-core';

import { BadRequestError } from './http-error.js';

/**
 * 경로의 :param 을 양의 정수 id 로 바꿔요. 아니면 400 VALIDATION_FAILED.
 *
 * 앱 범위(SRV-08 `app-scope.ts`)와 백오피스 범위(SRV-09 `admin-scope.ts`) 미들웨어가
 * 같은 규칙(:id 는 1 이상의 정수)을 쓰도록 한 곳에 두었어요.
 */
export function idParam(params: ParamsDictionary, name: string): number {
  const value = params[name];
  if (
    typeof value !== 'string' ||
    !/^[1-9]\d*$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new BadRequestError({ fields: { [name]: 'id 는 1 이상의 정수여야 해요.' } });
  }
  return Number(value);
}
