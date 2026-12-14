import { z } from 'zod';

export const depositImportBody = z.object({
  depositAccountId: z.coerce.number({ error: '입금 계좌를 확인해 주세요.' }).int().positive(),
});

export const chargeReviewParams = z.object({
  id: z
    .string()
    .regex(/^[1-9]\d*$/, 'id 는 1 이상의 정수여야 해요.')
    .refine((value) => Number.isSafeInteger(Number(value)), 'id 가 너무 커요.'),
});

export const approveChargeBody = z.object({
  bankDepositId: z.number().int().positive(),
});

export const rejectChargeBody = z.object({
  reason: z.string().trim().min(1, '반려 사유를 적어 주세요.').max(200),
});

export const chargeReviewQuery = z.object({
  status: z.enum(['pending', 'needs_review']).default('needs_review'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export interface DepositImportError {
  line: number;
  message: string;
}

export interface DepositImportResult {
  id: number;
  depositAccountId: number;
  importedCount: number;
  skippedCount: number;
  errorCount: number;
  errors: DepositImportError[];
}

export interface ChargeReviewItem {
  id: number;
  userId: number;
  amount: number;
  status: 'pending' | 'needs_review';
  depositorName: string;
  reason: string | null;
  reviewReasonCode: string | null;
  requestedAt: string;
  suggestedBankDepositId: number | null;
}
