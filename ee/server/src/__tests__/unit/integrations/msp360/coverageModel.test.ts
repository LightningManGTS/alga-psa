import { describe, expect, it } from 'vitest';
import { normalizeListColumns } from '@alga-psa/list-views/lib/listColumns';
import type { Msp360Coverage, Msp360Discovery } from '../../../../lib/integrations/msp360/marketplace/coverage';
import type { Msp360MarketplaceSyncSummary } from '../../../../lib/integrations/msp360/marketplace/sync';
import {
  msp360CoverageCell,
  msp360CoverageColumnCatalog,
  msp360CoverageColumnOverrides,
  msp360CoverageColumns,
  msp360CoverageEqual,
  msp360CoverageMaster,
  msp360CoverageRows,
  msp360SyncCounts,
  setMsp360CoverageCell,
  setMsp360CoverageMaster,
} from '../../../../components/settings/integrations/msp360/msp360CoverageModel';

const discovery: Msp360Discovery = {
  version: 1,
  observedAt: '2026-05-01T00:00:00.000Z',
  companies: [
    { companyId: 'c-2', companyName: 'Beta', licenseTypes: ['Server'], storageTypes: ['Amazon S3', 'amazon-s3'] },
    { companyId: 'c-1', companyName: 'Alpha', licenseTypes: ['Desktop'], storageTypes: ['Local'] },
    { companyId: 'c-3', companyName: '', licenseTypes: [], storageTypes: [] },
  ],
  licenseTypes: ['Desktop', 'Server', 'SQL Server'],
  storageTypes: ['Amazon S3', 'amazon-s3', 'Local', 'Wasabi'],
};

const coverage: Msp360Coverage = {
  version: 1,
  defaults: { license: { Desktop: true }, storage: {} },
  companies: {
    'c-1': { license: { Desktop: false, 'Retired Plan': true }, storage: { Local: true } },
  },
  autoBind: false,
};

describe('MSP360 coverage columns', () => {
  const columns = msp360CoverageColumns(discovery, coverage);

  it('does not add purchasable types or revive old administrative and tenant switches', () => {
    const legacy = { ...coverage, defaults: { ...coverage.defaults, license: {
      Desktop: true, 'RMM (per administrator)': true, 'Premium Support': true,
    } } };
    expect(msp360CoverageColumns(discovery, legacy)).toEqual(columns);
    expect(columns.map(column => column.type)).not.toContain('VM Server');
  });

  it('lists license types before storage, keeps saved-only types and gives colliding names their own id', () => {
    expect(columns.map(({ id, type, used }) => [id, type, used])).toEqual([
      ['license-desktop', 'Desktop', true],
      ['license-retired-plan', 'Retired Plan', false],
      ['license-sql-server', 'SQL Server', false],
      ['license-server', 'Server', true],
      ['storage-amazon-s3', 'Amazon S3', true],
      ['storage-local', 'Local', true],
      ['storage-wasabi', 'Wasabi', false],
      ['storage-amazon-s3-2', 'amazon-s3', true],
    ]);
  });

  it('starts unused types hidden, keeps the company first and lets the user override either', () => {
    const catalog = msp360CoverageColumnCatalog(columns, (column) => `${column.type}/${column.kind}`);
    expect(catalog).toMatchObject({ namespace: 'msp/integrations', fixedOrder: true });
    expect(catalog.columns[0]).toMatchObject({ id: 'company', fixed: 'first' });
    expect(catalog.columns.find((column) => column.id === 'license-desktop'))
      .toMatchObject({ label: 'Desktop/license', hiddenByDefault: false });

    expect(normalizeListColumns(catalog.columns).columnVisibility).toMatchObject({
      company: true,
      'license-desktop': true,
      'license-sql-server': false,
      'storage-wasabi': false,
    });
    const overrides = { 'storage-wasabi': true, 'license-desktop': false, company: false };
    expect(normalizeListColumns(catalog.columns, { columnVisibility: overrides }).columnVisibility)
      .toMatchObject({ company: true, 'storage-wasabi': true, 'license-desktop': false });
  });

  it('stores only columns set apart from their default and keeps choices for types not listed now', () => {
    const catalog = msp360CoverageColumnCatalog(columns, (column) => column.type);
    expect(msp360CoverageColumnOverrides(catalog, { 'license-gone': true, 'license-desktop': false }, {
      company: true,
      'license-desktop': true,
      'license-sql-server': false,
      'storage-wasabi': true,
    })).toEqual({ 'license-gone': true, 'storage-wasabi': true });
  });
});

describe('MSP360 coverage switches', () => {
  const desktop = { kind: 'license', type: 'Desktop' } as const;
  const local = { kind: 'storage', type: 'Local' } as const;

  it('changes only new companies when a master changes', () => {
    const next = setMsp360CoverageMaster(coverage, local, true);
    expect(msp360CoverageMaster(next, local)).toBe(true);
    expect(next.companies).toBe(coverage.companies);
    expect(msp360CoverageCell(next, 'c-1', desktop)).toBe(false);
    expect(msp360CoverageCell(next, 'c-new', local)).toBe(true);
  });

  it('gives a company without saved coverage its own copy of the masters when one switch changes', () => {
    const next = setMsp360CoverageCell(coverage, 'c-2', local, true);
    expect(next.companies['c-2']).toEqual({ license: { Desktop: true }, storage: { Local: true } });
    expect(next.defaults).toEqual(coverage.defaults);
    expect(msp360CoverageCell(next, 'c-2', { kind: 'license', type: 'Server' })).toBe(false);
  });

  it('compares coverage regardless of key order', () => {
    const reordered: Msp360Coverage = {
      autoBind: false,
      companies: { 'c-1': { storage: { Local: true }, license: { 'Retired Plan': true, Desktop: false } } },
      defaults: { storage: {}, license: { Desktop: true } },
      version: 1,
    };
    expect(msp360CoverageEqual(reordered, coverage)).toBe(true);
    expect(msp360CoverageEqual(setMsp360CoverageCell(coverage, 'c-1', local, false), coverage)).toBe(false);
  });
});

describe('MSP360 coverage rows', () => {
  it('sorts by company name, falls back to ids, and marks companies without a client as unmapped', () => {
    expect(msp360CoverageRows(discovery, {
      'c-1': { clientId: 'client-1', clientName: 'Alpha Client' },
      'c-2': { clientId: 'client-2', clientName: null },
    })).toEqual([
      { id: 'c-1', companyId: 'c-1', companyName: 'Alpha', clientName: 'Alpha Client', mapped: true },
      { id: 'c-2', companyId: 'c-2', companyName: 'Beta', clientName: 'client-2', mapped: true },
      { id: 'c-3', companyId: 'c-3', companyName: 'c-3', clientName: null, mapped: false },
    ]);
  });
});

describe('MSP360 sync counts', () => {
  it('does not count held, replayed or skipped lines as updates', () => {
    const pool = (status: string) => ({ status }) as Msp360MarketplaceSyncSummary['pools'][number];
    const quantity = (status: string) => ({ status, error: null }) as Msp360MarketplaceSyncSummary['quantities'][number];
    const summary = {
      pools: [pool('allocated'), pool('allocated'), pool('held'), pool('failed')],
      unmappedPools: [{ externalId: 'x', kind: 'license', type: 'Server', measure: 'seats' }],
      quantities: ['applied', 'held', 'already_applied', 'skipped_contracted', 'conflict', 'failed'].map(quantity),
    } as unknown as Msp360MarketplaceSyncSummary;

    expect(msp360SyncCounts(summary)).toEqual({
      allocated: 2,
      held: 1,
      skipped: 0,
      failed: 1,
      unmappedPools: 1,
      quantitiesApplied: 1,
      quantitiesFailed: 2,
    });
  });
});
