import { describe, expect, it } from 'vitest';
import { msp360PricingUpdateSchema, type Msp360Quote } from 'server/src/lib/api/schemas/msp360Pricing';
import { estimateMsp360LicenseCost } from '../../../../lib/integrations/msp360/marketplace/licenseEstimate';
import { msp360PriceCounts } from '../../../../lib/integrations/msp360/marketplace/pricing';
import { buildMsp360MarketplaceSnapshot } from '../../../../lib/integrations/msp360/marketplace/records';

const quote: Msp360Quote = {
  effectiveFrom: '2027-02-01', currency: 'CAD', period: 'annual', listUnitCost: '120',
  tiers: [
    { minimum: 2, discountPercent: 10 },
    { minimum: 5, discountPercent: 25, quotedUnitCost: '89.99' },
    { minimum: 10, discountPercent: 50 },
  ],
};

describe('MSP360 annual supplier costs', () => {
  it.each([
    [0, null, '10.000000'], [1, null, '10.000000'], [2, 2, '9.000000'], [4, 2, '9.000000'],
    [5, 5, '7.499167'], [9, 5, '7.499167'], [10, 10, '5.000000'], [500, 10, '5.000000'],
  ] as const)('applies one inclusive rate to all %i licenses', (quantity, minimum, monthlyUnitCost) => {
    expect(estimateMsp360LicenseCost(quote, quantity)).toMatchObject({ quantity, minimum, monthlyUnitCost });
  });

  it('does not confuse an unavailable count with an explicit override or amortize a one-time cost', () => {
    expect(estimateMsp360LicenseCost(quote, null)).toBeNull();
    expect(estimateMsp360LicenseCost({ ...quote, quantityOverride: 0 }, 10)).toMatchObject({ quantity: 0, minimum: null });
    expect(estimateMsp360LicenseCost({ ...quote, quantityOverride: 5, period: 'one_time' }, null))
      .toMatchObject({ unitCost: '89.990000', monthlyUnitCost: null });
  });

  it.each([
    { listUnitCost: '-1' }, { listUnitCost: '0.0000001' }, { currency: 'eu' }, { effectiveFrom: '2027-02-29' },
    { renewalDate: '2027-01-31' }, { quantityOverride: 1.1 }, { tiers: [quote.tiers[1], quote.tiers[0]] },
    { tiers: [quote.tiers[0], quote.tiers[0]] }, { tiers: [{ minimum: 1, discountPercent: 100.1 }] },
  ])('rejects invalid quote fields: %j', patch => {
    expect(msp360PricingUpdateSchema.safeParse({
      licenseType: 'Desktop', expectedVersion: 'v1', quote: { ...quote, ...patch },
    }).success).toBe(false);
  });

  it('holds a disappearing license until an explicit release, excluding expired and trial licenses', () => {
    const seat = { id: 'paid', licenseType: 'Desktop', isTrial: false, isTaken: true, userId: null };
    const snapshot = (paid: typeof seat[]) => buildMsp360MarketplaceSnapshot({
      companies: [], users: [], months: [], storageAccounts: [],
      licenses: [...paid, { ...seat, id: 'trial', isTrial: true },
        { ...seat, id: 'expired', dateExpired: '2027-01-01T00:00:00Z' }],
    }, { observedAt: '2027-02-01T00:00:00Z', accountScope: 'fixture', providerNamespace: 'mbs-v2' });
    const initial = msp360PriceCounts(snapshot([seat]), null);
    expect(initial.rows[0].quantity).toBe(1);
    const missing = msp360PriceCounts(snapshot([]), initial);
    expect(missing.rows[0].quantity).toBeNull();
    expect(msp360PriceCounts(snapshot([{ ...seat, isTaken: false }]), missing).rows[0].quantity).toBe(0);
  });
});
