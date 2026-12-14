import { z } from 'zod';

export const boothListQuery = z.object({
  grade: z.enum(['1', '2', '3']).transform(Number).optional(),
  special: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  status: z.enum(['preparing', 'open', 'closed']).optional(),
  sort: z.enum(['grade', 'popular']).default('grade'),
  q: z.string().trim().min(1).max(30).optional(),
});

export type BoothListQuery = z.output<typeof boothListQuery>;
