import { z } from 'zod';

const amount = z.string().regex(/^(0|[1-9]\d{0,13})(\.\d{1,6})?$/)
  .describe('Non-negative decimal in major currency units, up to six decimal places.');
const quantity = z.number().int().min(0).max(2_147_483_647);
const tier = z.strictObject({
  minimum: quantity.min(1).describe('Inclusive first quantity. Ends just before the next minimum; last tier is open-ended.'),
  discountPercent: z.number().min(0).max(100).multipleOf(0.0001)
    .describe('Percentage off list for ALL units in this range, e.g. 17 for 17%.'),
  quotedUnitCost: amount.optional().describe('Exact discounted price for this range, overriding the displayed percentage.'),
});

export const msp360QuoteSchema = z.strictObject({
  effectiveFrom: z.iso.date().describe('First UTC date of this version. Later versions replace earlier ones going forward.'),
  renewalDate: z.iso.date().optional().describe('Optional quoted renewal date, not a license expiration.'),
  currency: z.string().regex(/^[A-Z]{3}$/).describe('ISO 4217 currency of this MSP quote.'),
  period: z.enum(['monthly', 'annual', 'one_time']),
  listUnitCost: amount.describe('This MSP account’s list cost per unit for the quoted period, before volume discounts.'),
  quantityOverride: quantity.optional().describe('Only for an explicit manual override. Omit to follow synced paid assignments. Never enter the purchase dialog’s default zero.'),
  tiers: z.array(tier).max(100).describe('Increasing minimums. Use [] for list cost only. Never infer ranges from a single quoted discount.'),
}).superRefine((quote, ctx) => {
  if (quote.renewalDate && (quote.renewalDate < quote.effectiveFrom || quote.period === 'one_time')) {
    ctx.addIssue({ code: 'custom', path: ['renewalDate'], message: 'Use a renewal date on or after the effective date for recurring costs only.' });
  }
  for (const [i, row] of quote.tiers.entries()) {
    if (i && row.minimum <= quote.tiers[i - 1].minimum) {
      ctx.addIssue({ code: 'custom', path: ['tiers', i, 'minimum'], message: 'Minimum quantities must increase.' });
    }
  }
});

export const msp360PricingUpdateSchema = z.strictObject({
  licenseType: z.string().min(1).max(200).describe('Exact name returned by GET. Submit one license at a time.'),
  expectedVersion: z.string().min(1).max(128).describe('Version returned for this license by GET. Reload on conflict.'),
  serviceTypeId: z.uuid().optional().describe('Active catalog type from GET for new customer license products. Never used for administrator or tenant purchases.'),
  quote: msp360QuoteSchema,
});

export const msp360PricingViewSchema = z.object({
  canUpdate: z.boolean(),
  serviceTypes: z.array(z.object({ id: z.string(), name: z.string() })),
  observedAt: z.string().nullable(),
  licenses: z.array(z.object({
    licenseType: z.string(),
    scope: z.enum(['customer', 'organization', 'administrator', 'tenant']),
    version: z.string(),
    syncedQuantity: quantity.nullable(),
    history: z.array(msp360QuoteSchema),
    active: msp360QuoteSchema.nullable(),
    estimate: z.object({
      quantity,
      minimum: z.number().nullable(),
      discountPercent: z.number(),
      unitCost: z.string(),
      monthlyUnitCost: z.string().nullable(),
    }).nullable(),
    supplierOfferId: z.string().nullable(),
    productId: z.string().nullable(),
  })),
});

export type Msp360Quote = z.infer<typeof msp360QuoteSchema>;
export type Msp360PricingUpdate = z.infer<typeof msp360PricingUpdateSchema>;
export type Msp360PricingView = z.infer<typeof msp360PricingViewSchema>;
export type Msp360PriceRow = Msp360PricingView['licenses'][number];
