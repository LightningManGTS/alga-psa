import type { Msp360PriceRow, Msp360Quote } from 'server/src/lib/api/schemas/msp360Pricing';
import { decimal6ToScaledBigInt, scaledBigIntToDecimal6 } from '../../marketplace/catalogMappingContracts';

export function estimateMsp360LicenseCost(
  quote: Msp360Quote,
  syncedQuantity: number | null,
): Msp360PriceRow['estimate'] {
  const quantity = quote.quantityOverride ?? syncedQuantity;
  if (quantity === null) return null;
  const tier = quote.tiers.filter(row => row.minimum <= quantity).at(-1);
  const discountPercent = tier?.discountPercent ?? 0;
  const multiplier = 1_000_000n - BigInt(Math.round(discountPercent * 10_000));
  // Round once at Marketplace precision, not to cents before converting an annual quote.
  const numerator = tier?.quotedUnitCost !== undefined
    ? decimal6ToScaledBigInt(tier.quotedUnitCost) * 1_000_000n
    : decimal6ToScaledBigInt(quote.listUnitCost) * multiplier;
  const unitCost = scaledBigIntToDecimal6((numerator + 500_000n) / 1_000_000n);
  return {
    quantity, minimum: tier?.minimum ?? null, discountPercent, unitCost,
    monthlyUnitCost: quote.period === 'one_time' ? null : quote.period === 'annual'
      ? scaledBigIntToDecimal6((numerator + 6_000_000n) / 12_000_000n) : unitCost,
  };
}
