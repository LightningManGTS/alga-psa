import { z } from 'zod';

/**
 * Per-company coverage for MSP360 Marketplace evidence, kept in the core
 * marketplace connection `config` under `msp360Coverage` (PRD "Per-company
 * coverage card"). Keys are MSP360 company ids and exact license or storage
 * type strings, never names. A missing toggle is off.
 */

export const MSP360_COVERAGE_CONFIG_KEY = 'msp360Coverage';
export const MSP360_COVERAGE_VERSION = 1;

const toggleMapSchema = z.record(z.string().min(1), z.boolean());
const companyCoverageSchema = z.object({ license: toggleMapSchema, storage: toggleMapSchema });

export const msp360CoverageSchema = z.object({
  version: z.literal(MSP360_COVERAGE_VERSION),
  /** Master toggles: the starting value for companies first detected on a later sync. */
  defaults: companyCoverageSchema,
  companies: z.record(z.string().min(1), companyCoverageSchema),
  autoBind: z.boolean(),
});

export type Msp360Coverage = z.infer<typeof msp360CoverageSchema>;
export type Msp360CompanyCoverage = z.infer<typeof companyCoverageSchema>;
export type Msp360CoverageKind = keyof Msp360CompanyCoverage;

export function emptyMsp360Coverage(): Msp360Coverage {
  return {
    version: MSP360_COVERAGE_VERSION,
    defaults: { license: {}, storage: {} },
    companies: {},
    autoBind: false,
  };
}

/** No saved coverage reads as everything off. Unreadable coverage fails rather than guessing. */
export function readMsp360Coverage(config: Readonly<Record<string, unknown>> | null | undefined): Msp360Coverage {
  const raw = config?.[MSP360_COVERAGE_CONFIG_KEY];
  if (raw === undefined || raw === null) return emptyMsp360Coverage();
  const parsed = msp360CoverageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('The MSP360 Marketplace coverage settings are unreadable. Save them again from the MSP360 card.');
  }
  return parsed.data;
}

/** A company not yet saved takes the masters, the same values the next sync will save for it. */
export function msp360CompanyCoverage(coverage: Msp360Coverage, companyId: string): Msp360CompanyCoverage {
  return coverage.companies[companyId] ?? coverage.defaults;
}

export function msp360CoverageAllows(
  coverage: Msp360Coverage,
  companyId: string,
  kind: Msp360CoverageKind,
  type: string,
): boolean {
  return msp360CompanyCoverage(coverage, companyId)[kind][type] === true;
}

export function msp360CompanyHasStorageCoverage(coverage: Msp360Coverage, companyId: string): boolean {
  return Object.values(msp360CompanyCoverage(coverage, companyId).storage).some(Boolean);
}
