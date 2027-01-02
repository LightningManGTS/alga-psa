import type { ListColumnCatalog } from '@alga-psa/types';
import type {
  Msp360CompanyCoverage,
  Msp360Coverage,
  Msp360CoverageKind,
  Msp360Discovery,
} from '../../../../lib/integrations/msp360/marketplace/coverage';
import type { Msp360MarketplaceStreamKey, Msp360StorageMeasure } from '../../../../lib/integrations/msp360/marketplace/records';
import { isMsp360CustomerLicense } from '../../../../lib/integrations/msp360/marketplace/licenseCatalog';
import type { Msp360MarketplaceSyncSummary, Msp360SyncWarningCode } from '../../../../lib/integrations/msp360/marketplace/sync';

/**
 * Pure model behind the MSP360 coverage table. Only the license classification
 * is needed at runtime; keep the server coverage module out of the client.
 */

export const MSP360_COVERAGE_COLUMNS_PREF_KEY = 'integrations.marketplace.msp360.coverage.columnVisibility';

// Records, so adding a code, stream or measure on the server fails the build until it has a label.
const WARNING_CODES: Record<Msp360SyncWarningCode, true> = {
  no_rmm_integration: true,
  run_truncated: true,
  snapshot_changed_between_streams: true,
  unknown_pool_mapping: true,
  license_pool_held: true,
  license_types_incomplete: true,
  license_seats_unattributed: true,
  storage_company_held: true,
  storage_unclassified: true,
  storage_unattributed: true,
  monthly_storage_recorded: true,
  pricing_refresh_failed: true,
  pool_allocation_failed: true,
  binding_review: true,
  quantity_application_failed: true,
};
const STREAM_KEYS: Record<Msp360MarketplaceStreamKey, true> = { balances: true, assignments: true, usage: true, storage_pools: true };
const STORAGE_MEASURES: Record<Msp360StorageMeasure, true> = { storage_current: true, storage_monthly: true };

export const MSP360_SYNC_WARNING_CODES = Object.keys(WARNING_CODES) as Msp360SyncWarningCode[];
export const MSP360_SYNC_STREAM_KEYS = Object.keys(STREAM_KEYS) as Msp360MarketplaceStreamKey[];
export const MSP360_SYNC_STORAGE_MEASURES = Object.keys(STORAGE_MEASURES) as Msp360StorageMeasure[];

export const isMsp360StreamKey = (value: unknown): value is Msp360MarketplaceStreamKey =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(STREAM_KEYS, value);
export const isMsp360StorageMeasure = (value: unknown): value is Msp360StorageMeasure =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(STORAGE_MEASURES, value);

export interface Msp360SyncCounts {
  allocated: number;
  held: number;
  skipped: number;
  failed: number;
  unmappedPools: number;
  quantitiesApplied: number;
  quantitiesFailed: number;
}

export function msp360SyncCounts(summary: Msp360MarketplaceSyncSummary): Msp360SyncCounts {
  const pools = (status: Msp360MarketplaceSyncSummary['pools'][number]['status']) =>
    summary.pools.filter((pool) => pool.status === status).length;
  return {
    allocated: pools('allocated'),
    held: pools('held'),
    skipped: pools('skipped'),
    failed: pools('failed'),
    unmappedPools: summary.unmappedPools.length,
    quantitiesApplied: summary.quantities.filter((quantity) => quantity.status === 'applied').length,
    quantitiesFailed: summary.quantities.filter((quantity) => quantity.status === 'failed' || quantity.status === 'conflict').length,
  };
}
export const MSP360_COVERAGE_COMPANY_COLUMN_ID = 'company';

export interface Msp360CoverageColumn {
  /** DOM-safe and stable for the same set of types; also the per-user visibility key. */
  id: string;
  kind: Msp360CoverageKind;
  /** The exact MSP360 license or storage type string. */
  type: string;
  /** At least one company used this type on the last sync, so the column shows by default. */
  used: boolean;
}

export interface Msp360CoverageRow {
  id: string;
  companyId: string;
  companyName: string;
  clientName: string | null;
  mapped: boolean;
}

const KINDS: readonly Msp360CoverageKind[] = ['license', 'storage'];

function slug(type: string): string {
  return type.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'type';
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One column per license type, then one per storage type. A type gets a column
 * when MSP360 lists it or a saved toggle names it, so a type that stopped being
 * reported can still be turned off. Only used types are visible by default.
 */
export function msp360CoverageColumns(
  discovery: Msp360Discovery | null,
  coverage: Msp360Coverage,
): Msp360CoverageColumn[] {
  const columns: Msp360CoverageColumn[] = [];
  for (const kind of KINDS) {
    const field = kind === 'license' ? 'licenseTypes' : 'storageTypes';
    const used = new Set<string>();
    for (const company of discovery?.companies ?? []) for (const type of company[field]) used.add(type);
    const types = new Set<string>([...(discovery?.[field] ?? []), ...used, ...Object.keys(coverage.defaults[kind])]);
    for (const company of Object.values(coverage.companies)) for (const type of Object.keys(company[kind])) types.add(type);

    const taken = new Map<string, number>();
    for (const type of [...types].sort(byCodePoint)) {
      if (kind === 'license' && !isMsp360CustomerLicense(type)) continue;
      const base = `${kind}-${slug(type)}`;
      const count = (taken.get(base) ?? 0) + 1;
      taken.set(base, count);
      columns.push({ id: count === 1 ? base : `${base}-${count}`, kind, type, used: used.has(type) });
    }
  }
  return columns;
}

/**
 * The columns for `ListViewMenu`. The company stays first; a type nobody used on the last sync
 * starts hidden. The order is the table's own: licenses, then storage, each by name.
 */
export function msp360CoverageColumnCatalog(
  columns: readonly Msp360CoverageColumn[],
  labelOf: (column: Msp360CoverageColumn) => string,
): ListColumnCatalog {
  return {
    namespace: 'msp/integrations',
    fixedOrder: true,
    columns: [
      { id: MSP360_COVERAGE_COMPANY_COLUMN_ID, labelKey: '', label: '', fixed: 'first' },
      ...columns.map((column) => ({ id: column.id, labelKey: '', label: labelOf(column), hiddenByDefault: !column.used })),
    ],
  };
}

/**
 * What to store of a column choice: only the columns set apart from their default, so a type
 * that comes into use later still shows. Choices for types not listed now are kept.
 */
export function msp360CoverageColumnOverrides(
  catalog: ListColumnCatalog,
  previous: Readonly<Record<string, boolean>>,
  visibility: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const listed = new Set(catalog.columns.map((column) => column.id));
  const overrides = Object.fromEntries(Object.entries(previous).filter(([id]) => !listed.has(id)));
  for (const column of catalog.columns) {
    const shown = visibility[column.id];
    if (!column.fixed && typeof shown === 'boolean' && shown === Boolean(column.hiddenByDefault)) overrides[column.id] = shown;
  }
  return overrides;
}

export function msp360CoverageRows(
  discovery: Msp360Discovery | null,
  companyClients: Readonly<Record<string, { clientId: string; clientName: string | null }>>,
): Msp360CoverageRow[] {
  return (discovery?.companies ?? [])
    .map((company) => {
      const client = companyClients[company.companyId];
      return {
        id: company.companyId,
        companyId: company.companyId,
        companyName: company.companyName || company.companyId,
        clientName: client ? client.clientName ?? client.clientId : null,
        mapped: Boolean(client),
      };
    })
    .sort((a, b) => a.companyName.localeCompare(b.companyName) || byCodePoint(a.companyId, b.companyId));
}

function companyCoverage(coverage: Msp360Coverage, companyId: string): Msp360CompanyCoverage {
  return coverage.companies[companyId] ?? coverage.defaults;
}

export function msp360CoverageCell(
  coverage: Msp360Coverage,
  companyId: string,
  column: Pick<Msp360CoverageColumn, 'kind' | 'type'>,
): boolean {
  return companyCoverage(coverage, companyId)[column.kind][column.type] === true;
}

export function msp360CoverageMaster(coverage: Msp360Coverage, column: Pick<Msp360CoverageColumn, 'kind' | 'type'>): boolean {
  return coverage.defaults[column.kind][column.type] === true;
}

/** Changes one company only. A company not saved yet starts from its own copy of the masters. */
export function setMsp360CoverageCell(
  coverage: Msp360Coverage,
  companyId: string,
  column: Pick<Msp360CoverageColumn, 'kind' | 'type'>,
  value: boolean,
): Msp360Coverage {
  const current = companyCoverage(coverage, companyId);
  const next: Msp360CompanyCoverage = { license: { ...current.license }, storage: { ...current.storage } };
  next[column.kind][column.type] = value;
  return { ...coverage, companies: { ...coverage.companies, [companyId]: next } };
}

/** Changes only the starting value for companies first found on a later sync. */
export function setMsp360CoverageMaster(
  coverage: Msp360Coverage,
  column: Pick<Msp360CoverageColumn, 'kind' | 'type'>,
  value: boolean,
): Msp360Coverage {
  return {
    ...coverage,
    defaults: { ...coverage.defaults, [column.kind]: { ...coverage.defaults[column.kind], [column.type]: value } },
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

export function msp360CoverageEqual(a: Msp360Coverage, b: Msp360Coverage): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}
