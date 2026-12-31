import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isMsp360CustomerLicense } from './licenseCatalog';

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
  return (kind !== 'license' || isMsp360CustomerLicense(type))
    && msp360CompanyCoverage(coverage, companyId)[kind][type] === true;
}

export function msp360CompanyHasStorageCoverage(coverage: Msp360Coverage, companyId: string): boolean {
  return Object.values(msp360CompanyCoverage(coverage, companyId).storage).some(Boolean);
}

/**
 * Gives every company first seen on this sync its own copy of the masters, so
 * a later master change never moves a company that was already detected.
 */
export function mergeMsp360DiscoveredCoverage(
  coverage: Msp360Coverage,
  companyIds: readonly string[],
): { coverage: Msp360Coverage; addedCompanyIds: string[] } {
  const addedCompanyIds = [...new Set(companyIds)].filter((id) => !(id in coverage.companies)).sort();
  if (addedCompanyIds.length === 0) return { coverage, addedCompanyIds };
  const companies = { ...coverage.companies };
  for (const id of addedCompanyIds) {
    companies[id] = { license: { ...coverage.defaults.license }, storage: { ...coverage.defaults.storage } };
  }
  return { coverage: { ...coverage, companies }, addedCompanyIds };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/** Recorded on each allocation so an invoice explanation can name the toggles it used. */
export function msp360CoverageVersion(coverage: Msp360Coverage): string {
  return createHash('sha256').update(JSON.stringify(canonical(coverage))).digest('hex').slice(0, 16);
}

/**
 * What the last sync saw, kept next to coverage under `msp360Discovery` so the
 * card can draw one row per company and one column per type without calling
 * MSP360. Activity lists only types the company actually used.
 */
export const MSP360_DISCOVERY_CONFIG_KEY = 'msp360Discovery';
export const MSP360_DISCOVERY_VERSION = 1;

const discoveredCompanySchema = z.object({
  companyId: z.string().min(1),
  companyName: z.string(),
  licenseTypes: z.array(z.string().min(1)),
  storageTypes: z.array(z.string().min(1)),
});

export const msp360DiscoverySchema = z.object({
  version: z.literal(MSP360_DISCOVERY_VERSION),
  observedAt: z.string().min(1),
  companies: z.array(discoveredCompanySchema),
  /** Every license type in the license list, used or not. */
  licenseTypes: z.array(z.string().min(1)),
  /** Every storage type in the storage account list, used or not. */
  storageTypes: z.array(z.string().min(1)),
});

export type Msp360Discovery = z.infer<typeof msp360DiscoverySchema>;

export interface Msp360DiscoverySource {
  observedAt: string;
  directory: readonly { companyId: string; companyName: string }[];
  companies: readonly { companyId: string; companyName: string; licenseTypes: readonly string[]; storageTypes: readonly string[] }[];
  licenseTypes: readonly string[];
  storageTypes: readonly string[];
}

export function buildMsp360Discovery(snapshot: Msp360DiscoverySource): Msp360Discovery {
  const rows = new Map<string, Msp360Discovery['companies'][number]>();
  for (const { companyId, companyName } of snapshot.directory) {
    rows.set(companyId, { companyId, companyName, licenseTypes: [], storageTypes: [] });
  }
  for (const company of snapshot.companies) {
    rows.set(company.companyId, {
      companyId: company.companyId,
      companyName: company.companyName,
      licenseTypes: [...company.licenseTypes],
      storageTypes: [...company.storageTypes],
    });
  }
  return {
    version: MSP360_DISCOVERY_VERSION,
    observedAt: snapshot.observedAt,
    companies: [...rows.values()].sort((a, b) => (a.companyId < b.companyId ? -1 : a.companyId > b.companyId ? 1 : 0)),
    licenseTypes: snapshot.licenseTypes.filter(isMsp360CustomerLicense),
    storageTypes: [...snapshot.storageTypes],
  };
}

/** Nothing discovered yet reads as null. Unreadable discovery fails; the next sync rewrites it. */
export function readMsp360Discovery(config: Readonly<Record<string, unknown>> | null | undefined): Msp360Discovery | null {
  const raw = config?.[MSP360_DISCOVERY_CONFIG_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = msp360DiscoverySchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('The MSP360 Marketplace discovery data is unreadable. Select Sync now to read it again.');
  }
  return parsed.data;
}
