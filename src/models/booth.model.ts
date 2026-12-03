import { z } from 'zod';

export const boothListQuery = z.object({
  grade: z.coerce.number().int().min(1).max(3).optional(),
  type: z.enum(['normal', 'special']).optional(),
  status: z.enum(['preparing', 'open', 'closed']).optional(),
  sort: z.enum(['grade', 'popular']).default('grade'),
  q: z.string().trim().max(100).optional(),
});

export type BoothListQuery = z.output<typeof boothListQuery>;

export interface BoothSummary {
  id: number;
  name: string;
  class: {
    id: number;
    grade: number;
    classNo: number;
    name: string;
  } | null;
  category: string;
  type: 'normal' | 'special';
  status: 'preparing' | 'open' | 'closed';
  location: {
    floorId: number;
    building: string;
    floor: number;
    zone: string | null;
    label: string;
    x: number;
    y: number;
  } | null;
  openTime: string;
  closeTime: string;
  minPrice: number | null;
  menuCount: number;
  imageUrl: string | null;
}

export interface PopularBooth {
  boothId: number;
  name: string;
  locationLabel: string | null;
  minPrice: number | null;
  paymentCount: number;
  status: 'preparing' | 'open' | 'closed';
  imageUrl: string | null;
}

export interface PopularBoothsResponse {
  baseTime: string;
  items: Array<PopularBooth & { rank: number }>;
}
