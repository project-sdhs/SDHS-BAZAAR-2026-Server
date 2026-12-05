import type { BoothDetail, BoothMenu, BoothMenuListQuery } from '../models/booth-detail.model.js';
import * as boothDetailRepository from '../repositories/booth-detail.repository.js';
import { NotFoundError } from '../utils/http-error.js';

/**
 * SRV-23: 부스 상세 · 메뉴 조회 서비스.
 *
 * - 숨김 · 삭제 · 없는 부스는 모두 `404 NOT_FOUND` 예요. (앱에 공개하지 않은 부스라서
 *   "없는 부스" 와 구분해 알려 주지 않아요)
 * - 경로의 부스 id 가 숫자가 아니어도 `404 NOT_FOUND` 예요. API 문서의
 *   `GET /booths/{id}` · `GET /booths/{id}/menus` 상태 표에는 400 이 없어요.
 *   (400 은 `/menus` 의 쿼리 값이 틀렸을 때만 나와요)
 */

const BOOTH_ID = /^[1-9]\d*$/;

function boothNotFound(): NotFoundError {
  return new NotFoundError({ message: '부스를 찾을 수 없어요.' });
}

/** 경로의 부스 id. 양의 정수가 아니면 404 NOT_FOUND 로 다뤄요. */
export function parseBoothId(rawId: string): number {
  if (!BOOTH_ID.test(rawId)) {
    throw boothNotFound();
  }

  const boothId = Number(rawId);
  if (!Number.isSafeInteger(boothId)) {
    throw boothNotFound();
  }

  return boothId;
}

/** 부스 상세 (소개 · 운영진 · 운영 상태 포함) */
export async function getBoothDetail(rawId: string): Promise<BoothDetail> {
  const booth = await boothDetailRepository.findDetailById(parseBoothId(rawId));

  if (booth === null) {
    throw boothNotFound();
  }

  return booth;
}

/** 부스 메뉴 (판매 중 필터 · 메뉴 표시 순서) */
export async function listBoothMenus(
  rawId: string,
  query: BoothMenuListQuery,
): Promise<BoothMenu[]> {
  const boothId = parseBoothId(rawId);

  if ((await boothDetailRepository.findVisibleBoothId(boothId)) === null) {
    throw boothNotFound();
  }

  return boothDetailRepository.findMenus(boothId, query.onSale);
}
