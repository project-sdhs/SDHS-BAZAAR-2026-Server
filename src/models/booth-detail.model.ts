import { z } from 'zod';

/**
 * SRV-23: 부스 상세 · 메뉴 조회의 응답 모양.
 *
 * API 문서(`디지텍 바자회 API` → 부스 상세)의 응답 필드를 그대로 써요.
 * 부스 목록(SRV-21)의 부스 요약에 `description` · `staff` 만 더한 모양이에요.
 */

/**
 * `GET /booths/{id}/menus` 의 쿼리.
 *
 * - `onSale=true`  → 판매 중인 메뉴만 (판매 중지 메뉴는 빼요)
 * - `onSale=false` → 판매하지 않는 메뉴만
 * - 없으면        → 판매 여부와 관계없이 모두 (앱이 품절 표시를 그릴 수 있게)
 *
 * `true` · `false` 문자열만 받아요. `1` · `yes` · 빈 값처럼 다른 값은 400 VALIDATION_FAILED
 * (`fields.onSale`) 로 돌려줘요.
 */
export const boothMenuListQuery = z.object({
  onSale: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

export type BoothMenuListQuery = z.output<typeof boothMenuListQuery>;

/** 부스가 속한 반. 특별 부스처럼 반이 없으면 null 이에요. */
export interface BoothClass {
  id: number;
  grade: number;
  classNo: number;
  name: string;
}

/** 부스 위치 (가장 최근 위치). 위치를 아직 등록하지 않았으면 null 이에요. */
export interface BoothLocation {
  floorId: number;
  building: string;
  floor: number;
  zone: string | null;
  label: string;
  x: number;
  y: number;
}

export type BoothType = 'normal' | 'special';

export type BoothStatus = 'preparing' | 'open' | 'closed';

/** 부스 운영진 역할. 반장은 자기 반 부스를, 캐셔는 지정된 부스를 맡아요. */
export type BoothStaffRole = 'class_leader' | 'cashier';

export interface BoothStaff {
  name: string;
  role: BoothStaffRole;
  /** 운영진이 속한 반. 예: `2학년 3반`. 반이 없는 특별 부스 · 캐셔는 null 이에요. */
  className: string | null;
}

export interface BoothDetail {
  id: number;
  name: string;
  class: BoothClass | null;
  category: string;
  type: BoothType;
  status: BoothStatus;
  location: BoothLocation | null;
  openTime: string;
  closeTime: string;
  minPrice: number | null;
  menuCount: number;
  imageUrl: string | null;
  description: string;
  staff: BoothStaff[];
}

export interface BoothMenu {
  id: number;
  name: string;
  description: string | null;
  price: number;
  onSale: boolean;
  sortOrder: number;
  imageUrl: string | null;
}

/**
 * 부스 요약: `GET /booths` 의 한 줄 · QR 결제 화면의 `booth` 와 같은 모양이에요.
 * 부스 상세(SRV-23)에서 `description` · `staff` 를 뺀 것이에요.
 */
export type BoothSummary = Omit<BoothDetail, 'description' | 'staff'>;
