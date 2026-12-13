import { z } from 'zod';

export const boothListQuery = z.object({
  grade: z.enum(['1', '2', '3']).transform(Number).optional(),
  type: z.enum(['normal', 'special']).optional(),
  status: z.enum(['preparing', 'open', 'closed']).optional(),
  sort: z.enum(['grade', 'popular']).default('grade'),
  q: z.string().trim().max(100).optional(),
});

export type BoothListQuery = z.output<typeof boothListQuery>;
