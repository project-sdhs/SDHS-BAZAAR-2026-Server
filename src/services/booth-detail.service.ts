import type { BoothDetail, BoothMenu, BoothMenuListQuery } from '../models/booth-detail.model.js';
import * as boothDetailRepository from '../repositories/booth-detail.repository.js';
import { NotFoundError } from '../utils/http-error.js';

/**
 * SRV-23: 부스 상세 · 메뉴 조회 서비스.
 *
 * - 숨김 · 삭제 · 없는 부스는 모두 `404 NOT_FOUND` 예요. (앱에 공개하지 않은 부스라서
 *   "없는 부스" 와 구분해 알려 주지 않아요)
 * - 경로의 부스 id 가 숫자가 아닌 경우는 라우터가 `next('route')` 로 다음 라우터에 넘겨요.
 *   (`/booths/map` 같은 고정 경로) 아무 라우터도 받지 않으면 공통 404 `NOT_FOUND` 예요.
 *   API 문서의 `GET /booths/{id}` · `GET /booths/{id}/menus` 상태 표에도 404 만 있어요.
 */

function boothNotFound(): NotFoundError {
  return new NotFoundError({ message: '부스를 찾을 수 없어요.' });
}

/** 부스 상세 (소개 · 운영진 · 운영 상태 포함) */
export async function getBoothDetail(boothId: number): Promise<BoothDetail> {
  const booth = await boothDetailRepository.findDetailById(boothId);

  if (booth === null) {
    throw boothNotFound();
  }

  return booth;
}

/** 부스 메뉴 (판매 중 필터 · 메뉴 표시 순서) */
export async function listBoothMenus(
  boothId: number,
  query: BoothMenuListQuery,
): Promise<BoothMenu[]> {
  if ((await boothDetailRepository.findVisibleBoothId(boothId)) === null) {
    throw boothNotFound();
  }

  return boothDetailRepository.findMenus(boothId, query.onSale);
}
