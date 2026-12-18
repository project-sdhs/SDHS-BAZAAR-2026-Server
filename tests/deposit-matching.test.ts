import { describe, expect, it } from 'vitest';

import type { DepositMatchCandidate } from '../src/models/deposit-matching.model.js';
import { getDepositMatchDecisions } from '../src/services/deposit-matching.service.js';
import { normalizeDepositorName } from '../src/utils/depositor-name.js';

function candidate(overrides: Partial<DepositMatchCandidate> = {}): DepositMatchCandidate {
  const requestedName = overrides.requestedName ?? '2205 이재원';
  const depositorName = overrides.depositorName ?? requestedName;

  return {
    chargeRequestId: 1,
    userId: 1,
    depositAccountId: 1,
    chargeAmount: 10000,
    requestedName,
    requestedNameNormalized: normalizeDepositorName(requestedName),
    requestedAt: new Date('2026-10-23T03:00:00.000Z'),
    bankDepositId: 10,
    depositAmount: 10000,
    depositorName,
    depositorNameNormalized: normalizeDepositorName(depositorName),
    depositedAt: new Date('2026-10-23T03:05:00.000Z'),
    ...overrides,
  };
}

describe('deposit matching decisions', () => {
  it('only auto-approves a unique exact name and amount match', () => {
    expect(getDepositMatchDecisions([candidate()])).toEqual([
      {
        kind: 'approve',
        chargeRequestId: 1,
        userId: 1,
        bankDepositId: 10,
        amount: 10000,
      },
    ]);
  });

  it('requires review when the name formatting differs', () => {
    expect(getDepositMatchDecisions([candidate({ depositorName: '2205  이재원' })])).toMatchObject([
      { kind: 'review', reasonCode: 'spacing_mismatch', bankDepositId: 10 },
    ]);
  });

  it('requires review when the bank name omits the identifier', () => {
    expect(getDepositMatchDecisions([candidate({ depositorName: '이재원' })])).toMatchObject([
      { kind: 'review', reasonCode: 'missing_identifier', bankDepositId: 10 },
    ]);
  });

  it('still identifies a missing-identifier candidate when its amount is wrong', () => {
    expect(
      getDepositMatchDecisions([candidate({ depositorName: '이재원', depositAmount: 5000 })]),
    ).toMatchObject([{ kind: 'review', reasonCode: 'amount_mismatch', bankDepositId: 10 }]);
  });

  it('requires review when the matched name has a different amount', () => {
    expect(getDepositMatchDecisions([candidate({ depositAmount: 5000 })])).toMatchObject([
      { kind: 'review', reasonCode: 'amount_mismatch', bankDepositId: 10 },
    ]);
  });

  it('requires review rather than choosing between multiple deposits', () => {
    expect(getDepositMatchDecisions([candidate(), candidate({ bankDepositId: 11 })])).toMatchObject(
      [{ kind: 'review', reasonCode: 'multiple_matches', bankDepositId: null }],
    );
  });

  it('auto-matches an identifier moved from the start to the end of the name', () => {
    expect(getDepositMatchDecisions([candidate({ depositorName: '이재원2205' })])).toMatchObject([
      { kind: 'approve', bankDepositId: 10 },
    ]);
  });
});
