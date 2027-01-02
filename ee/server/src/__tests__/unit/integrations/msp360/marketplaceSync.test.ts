import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../lib/integrations/marketplace/quantityApplicationService', () => ({
  applyMarketplaceContractItemQuantity: vi.fn(),
}));

import { MarketplaceAllocationError } from '../../../../lib/integrations/marketplace/poolAllocationContracts';
import { MarketplaceQuantityApplicationError } from '../../../../lib/integrations/marketplace/quantityApplicationContracts';
import {
  buildMsp360Discovery,
  emptyMsp360Coverage,
  mergeMsp360DiscoveredCoverage,
  msp360CoverageVersion,
  readMsp360Coverage,
  readMsp360Discovery,
  type Msp360Coverage,
} from '../../../../lib/integrations/msp360/marketplace/coverage';
import {
  createMsp360PartitionResolver,
  MSP360_EXCLUDED_BY_COVERAGE,
  MSP360_NO_CLIENT_MAPPING,
} from '../../../../lib/integrations/msp360/marketplace/partitionResolver';
import {
  msp360LicensePoolExternalId,
  msp360StoragePoolExternalId,
  parseMsp360PoolExternalId,
  type Msp360MarketplaceSnapshot,
  type Msp360StorageAmount,
} from '../../../../lib/integrations/msp360/marketplace/records';
import {
  syncMsp360Marketplace,
  type Msp360MarketplaceSyncDeps,
} from '../../../../lib/integrations/msp360/marketplace/sync';

const A = 'company-a';
const B = 'company-b';
const C = 'company-c';
const OBSERVED = '2027-02-10T09:30:00.000Z';
const LICENSE = 'Desktop Pro';
const CLOUD = 'Amazon S3';

const gb = (whole: number): Msp360StorageAmount => ({
  status: 'value',
  bytes: BigInt(whole) * 1_000_000_000n,
  gb: `${whole}.000000`,
  wholeGb: String(whole),
});
const HELD: Msp360StorageAmount = { status: 'held' };

function snapshot(overrides: Partial<Msp360MarketplaceSnapshot> = {}): Msp360MarketplaceSnapshot {
  return {
    observedAt: OBSERVED,
    day: OBSERVED.slice(0, 10),
    records: { balances: [], assignments: [], usage: [], storage_pools: [] },
    rowRejections: { balances: [], assignments: [], usage: [], storage_pools: [] },
    licenses: [],
    storage: [],
    unclassifiedStorage: [],
    companies: [],
    directory: [{ companyId: A, companyName: 'Alpha' }, { companyId: B, companyName: 'Beta' }, { companyId: C, companyName: 'Gamma' }],
    licenseTypesComplete: true,
    licenseTypes: [LICENSE],
    storageTypes: [CLOUD],
    userCompanies: new Map(),
    ...overrides,
  };
}

const coverageAllOn = (): Msp360Coverage => ({
  version: 1,
  defaults: { license: { [LICENSE]: true }, storage: { [CLOUD]: true } },
  companies: {},
  autoBind: false,
});

const share = (companyId: string, quantity: string) => ({ allocation_subject_key: `company:${companyId}`, quantity }) as never;

interface Harness {
  deps: Msp360MarketplaceSyncDeps;
  config: Record<string, unknown>;
  resolverCalls: { poolSubjectMappingId: string; subjects: { allocationSubjectKey: string; quantity: string }[]; outcomes: unknown[]; input: Record<string, unknown> }[];
  applyQuantity: ReturnType<typeof vi.fn>;
  applyResolver: ReturnType<typeof vi.fn>;
  updateConfig: ReturnType<typeof vi.fn>;
  listShares: ReturnType<typeof vi.fn>;
  signIn: ReturnType<typeof vi.fn>;
  ensureConnection: ReturnType<typeof vi.fn>;
}

function harness(options: {
  snapshots?: Msp360MarketplaceSnapshot[];
  runStatuses?: string[];
  truncated?: boolean;
  restarted?: boolean;
  rejected?: number;
  changedCoverage?: boolean;
  coverage?: Msp360Coverage;
  companyClients?: Map<string, string> | null;
  mappings?: { subjectMappingId: string; externalId: string }[];
  shares?: Record<string, unknown[]>;
  bindings?: Record<string, { binding_id: string; client_id: string; quantity_authority: string; measure?: string; unit_of_measure?: string }[]>;
} = {}): Harness {
  const snapshots = options.snapshots ?? [snapshot()];
  const config: Record<string, unknown> = { msp360Coverage: options.coverage ?? coverageAllOn() };
  let onSnapshot: (s: Msp360MarketplaceSnapshot) => void = () => undefined;
  let runIndex = 0;
  const resolverCalls: Harness['resolverCalls'] = [];
  const applyResolver = vi.fn(async (_knex: unknown, _tenant: string, input: Record<string, any>) => {
    const outcomes = await input.resolver.resolvePartition({ subjects: input.subjects });
    resolverCalls.push({ poolSubjectMappingId: input.poolSubjectMappingId, subjects: input.subjects, outcomes, input });
    const shares = outcomes.map((outcome: { status: string; clientId: string | null }) => ({
      allocation_status: outcome.status, client_id: outcome.clientId,
    }));
    return { createdCount: input.subjects.length, transitionedCount: 0, unchangedCount: 0, heldConflictCount: 0, shares, closedShares: [] };
  });
  const applyQuantity = vi.fn(async () => ({ status: 'applied', totalAdjustmentCents: 1250 }));
  const updateConfig = vi.fn(async (_knex: unknown, _tenant: string, input: { update: (c: Record<string, unknown>) => Promise<Record<string, unknown>> }) => {
    Object.assign(config, await input.update({ ...config }));
    return { connection_id: 'conn-1', updated_at: new Date(), config };
  });
  const listShares = vi.fn(async (_knex: unknown, _tenant: string, poolId: string, window: Record<string, string>) =>
    options.shares?.[`${poolId}:${'asOf' in window ? 'open' : window.periodStart.slice(0, 7)}`] ?? []);
  const signIn = vi.fn(async () => [{ id: A, name: 'Alpha' }]);
  const ensureConnection = vi.fn(async () => ({
    connection: { connection_id: 'conn-1', config: { ...config } } as never,
    sources: Object.fromEntries(['balances', 'assignments', 'usage', 'storage_pools'].map((key) => [key, { source_id: `src-${key}` }])) as never,
    created: false,
  }));
  const deps: Msp360MarketplaceSyncDeps = {
    refreshPricing: vi.fn(),
    loadSession: async () => ({ accountScope: 'login-1', backup: { listCompanies: signIn } }) as never,
    registerDefault: vi.fn(),
    findConnection: async () => runIndex === 0 ? null : { connection_id: 'conn-1', status: 'active', config } as never,
    createRegistry: (callback, restart) => {
      onSnapshot = callback;
      if (options.restarted) restart();
      return {} as never;
    },
    ensureConnection: ensureConnection as never,
    updateConfig: updateConfig as never,
    runReader: (async () => {
      const index = runIndex++;
      if (options.changedCoverage) config.msp360Coverage = emptyMsp360Coverage();
      onSnapshot(snapshots[Math.min(index, snapshots.length - 1)]);
      const status = options.runStatuses?.[index] ?? 'completed';
      return {
        runId: `run-${index}`,
        status,
        recordsAccepted: 1,
        recordsRejected: options.rejected ?? 0,
        truncatedByMaxPages: options.truncated ?? false,
        failureCode: status === 'completed' ? null : 'provider_error',
        failureMessage: status === 'completed' ? null : 'MSP360 is unavailable.',
      };
    }) as never,
    listCompanyClients: async () => (options.companyClients === undefined ? new Map([[A, 'client-a'], [B, 'client-b']]) : options.companyClients),
    listPoolMappings: async () => options.mappings ?? [],
    listShares: listShares as never,
    applyResolver: applyResolver as never,
    listBindings: (async (_knex: unknown, _tenant: string, filter: { subjectMappingId: string }) => options.bindings?.[filter.subjectMappingId] ?? []) as never,
    applyQuantity: applyQuantity as never,
  };
  return { deps, config, resolverCalls, applyQuantity, applyResolver, updateConfig, listShares, signIn, ensureConnection };
}

const run = (h: Harness) => syncMsp360Marketplace({ knex: {} as Knex, tenant: 'tenant-1', actorUserId: 'user-1', deps: h.deps });

const licenseTotals = (byCompany: [string, number][], extra: Record<string, unknown> = {}) => ({
  licenseType: LICENSE, held: false, paidTaken: 0, available: 0, trial: 0, byCompany: new Map(byCompany),
  listedRefs: new Set<string>(), paidRefs: new Set<string>(), assignedRefs: new Map<string, string[]>(), unattributed: 0, ...extra,
});

afterEach(() => vi.clearAllMocks());

describe('MSP360 coverage and discovery', () => {
  it('gives only newly detected companies a copy of the master toggles', () => {
    const coverage: Msp360Coverage = { ...coverageAllOn(), companies: { [A]: { license: { [LICENSE]: false }, storage: {} } } };
    const { coverage: merged, addedCompanyIds } = mergeMsp360DiscoveredCoverage(coverage, [A, B, B]);
    expect(addedCompanyIds).toEqual([B]);
    expect(merged.companies[A]).toEqual({ license: { [LICENSE]: false }, storage: {} });
    expect(merged.companies[B]).toEqual(coverage.defaults);
    merged.companies[B].license[LICENSE] = false;
    expect(coverage.defaults.license[LICENSE]).toBe(true);
  });

  it('versions coverage by content, not key order', () => {
    const a: Msp360Coverage = { version: 1, defaults: { license: { x: true, y: false }, storage: {} }, companies: {}, autoBind: false };
    const b: Msp360Coverage = { autoBind: false, companies: {}, defaults: { storage: {}, license: { y: false, x: true } }, version: 1 };
    expect(msp360CoverageVersion(a)).toBe(msp360CoverageVersion(b));
    expect(msp360CoverageVersion(a)).not.toBe(msp360CoverageVersion({ ...a, autoBind: true }));
  });

  it('lists directory companies without activity and fails on unreadable saved data', () => {
    const discovery = buildMsp360Discovery({
      observedAt: OBSERVED,
      directory: [{ companyId: B, companyName: 'Beta' }, { companyId: A, companyName: 'Alpha' }],
      companies: [{ companyId: A, companyName: 'Alpha', licenseTypes: [LICENSE], storageTypes: [] }],
      licenseTypes: [LICENSE],
      storageTypes: [CLOUD],
    });
    expect(discovery.companies).toEqual([
      { companyId: A, companyName: 'Alpha', licenseTypes: [LICENSE], storageTypes: [] },
      { companyId: B, companyName: 'Beta', licenseTypes: [], storageTypes: [] },
    ]);
    expect(readMsp360Discovery({ msp360Discovery: discovery })).toEqual(discovery);
    expect(readMsp360Discovery({})).toBeNull();
    expect(() => readMsp360Discovery({ msp360Discovery: { version: 9 } })).toThrow(/Sync now/);
    expect(readMsp360Coverage(undefined)).toEqual(emptyMsp360Coverage());
  });

  it('reads back only pool ids this provider wrote', () => {
    expect(parseMsp360PoolExternalId(msp360LicensePoolExternalId('Server: SQL'))).toEqual({ kind: 'license', type: 'Server: SQL' });
    expect(parseMsp360PoolExternalId(msp360StoragePoolExternalId('Wasabi/EU', 'storage_monthly')))
      .toEqual({ kind: 'storage', type: 'Wasabi/EU', measure: 'storage_monthly' });
    expect(parseMsp360PoolExternalId('pool:a%2f')).toBeNull();
    expect(parseMsp360PoolExternalId('storage_pool:x:storage_daily')).toBeNull();
    expect(parseMsp360PoolExternalId('assignment:a:b')).toBeNull();
  });
});

describe('MSP360 partition resolver', () => {
  it('attributes to the mapped client only when the company covers the type', async () => {
    const coverage: Msp360Coverage = { ...coverageAllOn(), companies: { [B]: { license: { [LICENSE]: false }, storage: {} } } };
    const resolver = createMsp360PartitionResolver({
      coverage,
      coverageVersion: 'v1',
      companyClients: new Map([[A, 'client-a'], [B, 'client-b']]),
      kind: 'license',
      type: LICENSE,
    });
    const outcomes = await resolver.resolvePartition({
      subjects: [A, B, C].map((id) => ({ allocationSubjectKey: `company:${id}`, quantity: '1', unit: 'seat' })),
    } as never);
    expect(outcomes.map((o) => [o.status, o.clientId, o.reasonCode ?? null])).toEqual([
      ['unique', 'client-a', null],
      ['unallocated', null, MSP360_EXCLUDED_BY_COVERAGE],
      ['unallocated', null, MSP360_NO_CLIENT_MAPPING],
    ]);
    expect(outcomes[0].metadata).toEqual({ coverageVersion: 'v1', kind: 'license', type: LICENSE, companyId: A });
  });
});

describe('MSP360 Marketplace sync', () => {
  it.each([
    [{ restarted: true }, 'incomplete_evidence'],
    [{ rejected: 1 }, 'incomplete_evidence'],
    [{ changedCoverage: true }, 'coverage_conflict'],
  ] as const)('rejects a changed or incomplete run: %j', async (options, code) => {
    const h = harness(options);
    await expect(run(h)).rejects.toMatchObject({ code });
    expect(h.deps.refreshPricing).not.toHaveBeenCalled();
    expect(h.applyResolver).not.toHaveBeenCalled();
  });

  it('reports a supplier cost failure without dropping the base allocation', async () => {
    const h = harness({
      snapshots: [snapshot({ licenses: [licenseTotals([[A, 2]])] })],
      mappings: [{ subjectMappingId: 's', externalId: msp360LicensePoolExternalId(LICENSE) }],
    });
    h.deps.refreshPricing = vi.fn().mockRejectedValue(new Error('private pricing diagnostic'));
    const result = await run(h);
    expect(result.warnings.map(w => w.code)).toContain('pricing_refresh_failed');
    expect(JSON.stringify(result)).not.toContain('private pricing diagnostic');
    expect(h.applyResolver).toHaveBeenCalledOnce();
  });

  it('holds a shared client when a second company has unreadable usage', async () => {
    const h = harness({
      snapshots: [snapshot({ storage: [{
        storageType: CLOUD, measure: 'storage_current', period: OBSERVED.slice(0, 10),
        byCompany: new Map([[A, gb(2)], [B, HELD]]), unattributed: null, total: HELD,
      }] })],
      companyClients: new Map([[A, 'shared'], [B, 'shared']]),
      mappings: [{ subjectMappingId: 's', externalId: msp360StoragePoolExternalId(CLOUD, 'storage_current') }],
      bindings: { s: [{ binding_id: 'one', client_id: 'shared', quantity_authority: 'assigned', measure: 'storage_current', unit_of_measure: 'GB' }] },
    });
    expect((await run(h)).pools[0].status).toBe('held');
    expect(h.applyQuantity).not.toHaveBeenCalled();
  });

  it('holds an apparent release when a previously assigned license disappeared from the list', async () => {
    const h = harness({
      snapshots: [snapshot({ licenses: [licenseTotals([[A, 1]], { listedRefs: new Set(['present']) })] })],
      mappings: [{ subjectMappingId: 'pool', externalId: msp360LicensePoolExternalId(LICENSE) }],
      shares: { 'pool:open': [{ allocation_subject_key: `company:${A}`, quantity: '2', metadata: { assignedRefs: ['present', 'missing'] } }] },
    });
    expect((await run(h)).pools[0].status).toBe('held');
    expect(h.applyResolver).not.toHaveBeenCalled();
  });

  it('creates no marketplace record when the shared Backup login is refused', async () => {
    const h = harness();
    h.signIn.mockRejectedValueOnce(new Error('MSP360 rejected the Backup API username or password.'));
    await expect(run(h)).rejects.toThrow(/username or password/);
    expect(h.ensureConnection).not.toHaveBeenCalled();
    expect(h.updateConfig).not.toHaveBeenCalled();
  });

  it('stops before discovery and allocation when a source run does not complete', async () => {
    const h = harness({ runStatuses: ['completed', 'failed'], mappings: [{ subjectMappingId: 'pool-l', externalId: msp360LicensePoolExternalId(LICENSE) }] });
    const summary = await run(h);
    expect(summary.completed).toBe(false);
    expect(summary.runs.map((r) => r.status)).toEqual(['completed', 'failed']);
    expect(h.updateConfig).not.toHaveBeenCalled();
    expect(h.applyResolver).not.toHaveBeenCalled();
  });

  it.each(['truncated', 'changed'] as const)('does not allocate or apply a %s snapshot', async (reason) => {
    const h = harness({
      truncated: reason === 'truncated',
      snapshots: reason === 'changed' ? [snapshot(), snapshot()] : [snapshot()],
      mappings: [{ subjectMappingId: 'pool-l', externalId: msp360LicensePoolExternalId(LICENSE) }],
      bindings: { 'pool-l': [{ binding_id: 'bind', client_id: 'client-a', quantity_authority: 'assigned' }] },
    });
    const summary = await run(h);
    expect(summary.completed).toBe(false);
    expect(summary.warnings.map(w => w.code)).toContain(reason === 'truncated' ? 'run_truncated' : 'snapshot_changed_between_streams');
    expect(h.deps.refreshPricing).not.toHaveBeenCalled();
    expect(h.updateConfig).not.toHaveBeenCalled();
    expect(h.applyResolver).not.toHaveBeenCalled();
    expect(h.applyQuantity).not.toHaveBeenCalled();
  });

  it('records discovery, allocates seats, honors explicit zero and applies only assigned lines', async () => {
    const snap = snapshot({
      licenses: [licenseTotals([[A, 3], [B, 0], [C, 1]])],
      companies: [{ companyId: A, companyName: 'Alpha', licenseTypes: [LICENSE], storageTypes: [] }],
    });
    const h = harness({
      snapshots: [snap],
      coverage: { ...coverageAllOn(), companies: { [A]: { license: { [LICENSE]: true }, storage: {} } } },
      mappings: [{ subjectMappingId: 'pool-l', externalId: msp360LicensePoolExternalId(LICENSE) }],
      shares: { 'pool-l:open': [share(B, '2.000000'), share(A, '1.000000')] },
      bindings: {
        'pool-l': [
          { binding_id: 'bind-assigned', client_id: 'client-a', quantity_authority: 'assigned' },
          { binding_id: 'bind-contracted', client_id: 'client-b', quantity_authority: 'contracted' },
        ],
      },
    });
    const summary = await run(h);

    expect(summary.completed).toBe(true);
    expect(summary.discovery).toEqual({ companies: 3, newCompanies: 2, licenseTypes: 1, storageTypes: 1 });
    expect(Object.keys((h.config.msp360Coverage as Msp360Coverage).companies).sort()).toEqual([A, B, C]);
    expect((h.config.msp360Discovery as { observedAt: string }).observedAt).toBe(OBSERVED);

    const [call] = h.resolverCalls;
    expect(call.subjects.map((s) => [s.allocationSubjectKey, s.quantity])).toEqual([
      [`company:${A}`, '3'], [`company:${B}`, '0'], [`company:${C}`, '1'],
    ]);
    expect(call.input).toMatchObject({ effectiveAt: OBSERVED, effectiveEnd: null, effectiveDateBasis: 'first_observed' });
    expect((call.outcomes as { status: string; reasonCode?: string }[]).map((o) => o.reasonCode ?? o.status))
      .toEqual(['unique', 'unique', MSP360_NO_CLIENT_MAPPING]);

    expect(h.applyQuantity).toHaveBeenCalledTimes(1);
    expect(h.applyQuantity).toHaveBeenCalledWith({}, 'tenant-1', expect.objectContaining({
      bindingId: 'bind-assigned', periodStart: '2027-02-01', periodEnd: '2027-03-01', actorUserId: 'user-1',
    }));
    expect(summary.quantities.map((q) => [q.bindingId, q.status])).toEqual([
      ['bind-assigned', 'applied'], ['bind-contracted', 'skipped_contracted'],
    ]);
  });

  it('holds a license pool whose rows were unreadable or whose type may be missing', async () => {
    const h = harness({
      snapshots: [snapshot({ licenses: [licenseTotals([[A, 3]], { held: true })], licenseTypesComplete: false })],
      mappings: [
        { subjectMappingId: 'pool-held', externalId: msp360LicensePoolExternalId(LICENSE) },
        { subjectMappingId: 'pool-missing', externalId: msp360LicensePoolExternalId('Other') },
      ],
      shares: { 'pool-missing:open': [share(A, '4.000000')] },
    });
    const summary = await run(h);
    expect(summary.pools.map((p) => [p.subjectMappingId, p.status])).toEqual([['pool-held', 'held'], ['pool-missing', 'held']]);
    expect(summary.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['license_pool_held', 'license_types_incomplete']));
    expect(h.applyResolver).not.toHaveBeenCalled();
  });

  it('never zeroes current storage it could not read or classify', async () => {
    const snap = snapshot({
      storage: [{
        storageType: CLOUD, measure: 'storage_current', period: OBSERVED.slice(0, 10),
        byCompany: new Map([[A, gb(0)], [B, HELD]]), unattributed: null, total: HELD,
      }],
      unclassifiedStorage: [{ companyId: C, accountId: null, measure: 'storage_current', period: OBSERVED.slice(0, 10), amount: gb(1) }],
    });
    const h = harness({
      snapshots: [snap],
      companyClients: new Map([[A, 'client-a'], [B, 'client-b'], [C, 'client-c'], ['company-d', 'client-d']]),
      mappings: [{ subjectMappingId: 'pool-s', externalId: msp360StoragePoolExternalId(CLOUD, 'storage_current') }],
      shares: { 'pool-s:open': [share(A, '7.000000'), share(B, '5.000000'), share(C, '3.000000'), share('company-d', '2.000000')] },
    });
    const summary = await run(h);
    expect(h.resolverCalls[0].subjects.map((s) => [s.allocationSubjectKey, s.quantity])).toEqual([[`company:${A}`, '0']]);
    expect(summary.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['storage_company_held', 'storage_unclassified']));
  });

  it('does not convert an absent type or unresolved license owner into a release', async () => {
    const h = harness({
      snapshots: [snapshot({ licenses: [licenseTotals([[A, 0]], { unattributed: 1 })] })],
      mappings: [
        { subjectMappingId: 'present', externalId: msp360LicensePoolExternalId(LICENSE) },
        { subjectMappingId: 'missing', externalId: msp360LicensePoolExternalId('Server') },
      ],
      shares: { 'present:open': [share(A, '1')], 'missing:open': [share(B, '3')] },
    });
    const result = await run(h);
    expect(result.pools.map(p => p.status)).toEqual(['held', 'held']);
    expect(h.applyResolver).not.toHaveBeenCalled();
  });

  it('allocates classified monthly storage alongside an unlisted account and reports revisions to zero', async () => {
    const snap = snapshot({
      storage: [{
        storageType: CLOUD, measure: 'storage_monthly', period: '2027-01',
        byCompany: new Map([[A, gb(2)], [B, gb(0)]]), unattributed: null, total: gb(2),
      }],
      unclassifiedStorage: [{ companyId: A, accountId: 'x', measure: 'storage_monthly', period: '2027-01', amount: gb(5) }],
    });
    const h = harness({
      snapshots: [snap],
      mappings: [{ subjectMappingId: 'pool-m', externalId: msp360StoragePoolExternalId(CLOUD, 'storage_monthly') }],
      shares: { 'pool-m:2027-01': [share(B, '1.000000')] },
    });
    const result = await run(h);
    expect(h.resolverCalls[0]?.subjects).toMatchObject([{ allocationSubjectKey: `company:${A}`, quantity: '2' }]);
    expect(result.warnings.map(w => w.code)).toEqual(['storage_unclassified', 'monthly_storage_recorded']);
  });

  it('replays a saved monthly share without allocating it twice or summing a second measure on that item', async () => {
    const h = harness({
      snapshots: [snapshot({ storage: [{
        storageType: CLOUD, measure: 'storage_monthly', period: '2027-01',
        byCompany: new Map([[A, gb(2)]]), unattributed: null, total: gb(2),
      }] })],
      mappings: [{ subjectMappingId: 'm', externalId: msp360StoragePoolExternalId(CLOUD, 'storage_monthly') }],
      shares: { 'm:2027-01': [{ allocation_subject_key: `company:${A}`, quantity: '2', allocation_status: 'unique', client_id: 'client-a' }] },
    });
    const binding = { binding_id: 'm', client_id: 'client-a', measure: 'storage_monthly', quantity_authority: 'assigned', unit_of_measure: 'GB' };
    h.deps.listBindings = vi.fn().mockResolvedValueOnce([binding]).mockResolvedValueOnce([
      binding, { ...binding, binding_id: 'c', measure: 'storage_current' },
    ]);
    expect((await run(h)).quantities[0].status).toBe('conflict');
    expect(h.applyResolver).not.toHaveBeenCalled();
    expect(h.applyQuantity).not.toHaveBeenCalled();
  });

  it('records a closed month once, bounded to the month, and only reports a later different reading', async () => {
    const snap = snapshot({
      storage: [{
        storageType: CLOUD, measure: 'storage_monthly', period: '2027-01',
        byCompany: new Map([[A, gb(12)], [B, gb(9)]]), unattributed: null, total: gb(21),
      }],
    });
    const h = harness({
      snapshots: [snap],
      mappings: [{ subjectMappingId: 'pool-m', externalId: msp360StoragePoolExternalId(CLOUD, 'storage_monthly') }],
      shares: { 'pool-m:2027-01': [share(B, '8.000000')] },
      bindings: { 'pool-m': [{ binding_id: 'bind-m', client_id: 'client-a', quantity_authority: 'assigned', measure: 'storage_monthly', unit_of_measure: 'GB' }] },
    });
    const summary = await run(h);
    expect(h.listShares).toHaveBeenCalledWith({}, 'tenant-1', 'pool-m', {
      periodStart: '2027-01-01T00:00:00.000Z', periodEnd: '2027-02-01T00:00:00.000Z',
    });
    const [call] = h.resolverCalls;
    expect(call.subjects.map((s) => [s.allocationSubjectKey, s.quantity])).toEqual([[`company:${A}`, '12']]);
    expect(call.input).toMatchObject({
      effectiveAt: '2027-01-01T00:00:00.000Z', effectiveEnd: '2027-02-01T00:00:00.000Z', effectiveDateBasis: 'source_effective',
    });
    expect(summary.pools[0]).toMatchObject({ period: '2027-01', status: 'allocated' });
    expect(summary.warnings).toContainEqual({
      code: 'monthly_storage_recorded',
      params: { storageType: CLOUD, companyId: B, period: '2027-01', recorded: '8', observed: '9' },
    });
    expect(h.applyQuantity).toHaveBeenCalledWith({}, 'tenant-1', expect.objectContaining({ periodStart: '2027-01-01', periodEnd: '2027-02-01' }));
  });

  it('keeps going past a failed pool or contract line and shows only safe messages', async () => {
    const snap = snapshot({ licenses: [licenseTotals([[A, 2]]), { ...licenseTotals([[A, 1]]), licenseType: 'Server' }] });
    const coverage = coverageAllOn();
    coverage.defaults.license.Server = true;
    const h = harness({
      coverage,
      snapshots: [snap],
      mappings: [
        { subjectMappingId: 'pool-a', externalId: msp360LicensePoolExternalId(LICENSE) },
        { subjectMappingId: 'pool-b', externalId: msp360LicensePoolExternalId('Server') },
      ],
      bindings: { 'pool-b': [{ binding_id: 'bind-b', client_id: 'client-a', quantity_authority: 'assigned' }] },
    });

    h.applyResolver.mockImplementationOnce(async () => { throw new Error('secret connection string'); });
    h.applyQuantity.mockRejectedValueOnce(new MarketplaceQuantityApplicationError('invalid_period', 'The period is already invoiced.'));
    const summary = await run(h);
    expect(summary.pools.map((p) => [p.subjectMappingId, p.status, p.error])).toEqual([
      ['pool-a', 'failed', 'An unexpected error occurred. Check the server log for details.'],
      ['pool-b', 'allocated', null],
    ]);
    expect(summary.quantities).toEqual([expect.objectContaining({ bindingId: 'bind-b', status: 'failed', error: 'The period is already invoiced.' })]);
    expect(summary.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['pool_allocation_failed', 'quantity_application_failed']));
  });

  it('does not apply an implicit zero to an excluded client in a partly covered pool', async () => {
    const coverage = coverageAllOn();
    coverage.companies[B] = { license: {}, storage: {} };
    const h = harness({
      coverage, snapshots: [snapshot({ licenses: [licenseTotals([[A, 2], [B, 1]])] })],
      mappings: [{ subjectMappingId: 'pool', externalId: msp360LicensePoolExternalId(LICENSE) }],
      bindings: { pool: [
        { binding_id: 'one', client_id: 'client-a', quantity_authority: 'assigned' },
        { binding_id: 'two', client_id: 'client-b', quantity_authority: 'assigned' },
      ] },
    });
    expect((await run(h)).quantities.map(q => q.status)).toEqual(['applied', 'held']);
    expect(h.applyQuantity).toHaveBeenCalledTimes(1);
  });

  it('surfaces a core allocation error message as is', async () => {
    const h = harness({
      snapshots: [snapshot({ licenses: [licenseTotals([[A, 2]])] })],
      mappings: [{ subjectMappingId: 'pool-a', externalId: msp360LicensePoolExternalId(LICENSE) }],
    });
    h.applyResolver.mockRejectedValueOnce(new MarketplaceAllocationError('invalid_quantity', 'Quantity must be whole seats.'));
    const summary = await run(h);
    expect(summary.pools[0]).toMatchObject({ status: 'failed', error: 'Quantity must be whole seats.' });
  });

  it('leaves every company unallocated and says why when MSP360 RMM is not set up', async () => {
    const h = harness({
      companyClients: null,
      snapshots: [snapshot({ licenses: [licenseTotals([[A, 2]])] })],
      mappings: [{ subjectMappingId: 'pool-l', externalId: msp360LicensePoolExternalId(LICENSE) }],
    });
    const summary = await run(h);
    expect(summary.warnings).toContainEqual({ code: 'no_rmm_integration', params: {} });
    expect((h.resolverCalls[0].outcomes as { reasonCode?: string }[]).map((o) => o.reasonCode)).toEqual([MSP360_NO_CLIENT_MAPPING]);
  });

  it('lists pools waiting for a product and flags unknown mappings', async () => {
    const second = snapshot({
      licenses: [licenseTotals([[A, 1]])],
      storage: [
        { storageType: CLOUD, measure: 'storage_current', period: OBSERVED.slice(0, 10), byCompany: new Map(), unattributed: null, total: gb(0) },
        { storageType: CLOUD, measure: 'storage_monthly', period: '2027-01', byCompany: new Map(), unattributed: null, total: gb(0) },
      ],
    });
    const h = harness({ snapshots: [second], mappings: [{ subjectMappingId: 'pool-x', externalId: 'pool:%zz' }] });
    const summary = await run(h);
    expect(summary.unmappedPools.map((p) => p.externalId)).toEqual([
      msp360LicensePoolExternalId(LICENSE),
      msp360StoragePoolExternalId(CLOUD, 'storage_current'),
      msp360StoragePoolExternalId(CLOUD, 'storage_monthly'),
    ]);
    expect(summary.warnings.map((w) => w.code)).toEqual(['unknown_pool_mapping']);
    expect(summary.observedAt).toBe(OBSERVED);
  });
});
