export type DepositReviewReason =
  | 'no_deposit_30m'
  | 'missing_identifier'
  | 'spacing_mismatch'
  | 'amount_mismatch'
  | 'multiple_matches';

export interface DepositMatchCandidate {
  chargeRequestId: number;
  userId: number;
  depositAccountId: number;
  chargeAmount: number;
  requestedName: string;
  requestedNameNormalized: string;
  requestedAt: Date;
  bankDepositId: number;
  depositAmount: number;
  depositorName: string;
  depositorNameNormalized: string;
  depositedAt: Date;
}

export type DepositMatchDecision =
  | {
      kind: 'approve';
      chargeRequestId: number;
      userId: number;
      bankDepositId: number;
      amount: number;
    }
  | {
      kind: 'review';
      chargeRequestId: number;
      userId: number;
      bankDepositId: number | null;
      reasonCode: Exclude<DepositReviewReason, 'no_deposit_30m'>;
    };
