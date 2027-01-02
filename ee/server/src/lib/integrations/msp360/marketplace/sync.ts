import type { Knex } from 'knex';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { listSubjectMappings } from '../../marketplace/catalogMappingRepository';
import { listContractItemBindings } from '../../marketplace/contractBindingRepository';
import { marketplaceTables } from '../../marketplace/evidenceRepository';
import {
  applyIdentityPartitionResolver,
  listPoolAllocationShares,
  type ApplyPoolAllocationResult,
  type MarketplacePoolAllocationShareRow,
} from '../../marketplace/poolAllocationRepository';
import type { MarketplaceAllocationSubjectInput } from '../../marketplace/poolAllocationContracts';
import { MarketplaceAllocationError } from '../../marketplace/poolAllocationContracts';
import { applyMarketplaceContractItemQuantity } from '../../marketplace/quantityApplicationService';
import { MarketplaceQuantityApplicationError } from '../../marketplace/quantityApplicationContracts';
import { createMarketplaceProviderRegistry } from '../../marketplace/registry';
import { runMarketplaceReader } from '../../marketplace/runner';
import { listMsp360MappedCompanies } from '../companyResolution';
import { MSP360_PROVIDER } from '../contracts';
import { createMsp360MarketplaceProvider } from './adapter';
import { assertMsp360BindingApproval, autoBindMsp360 } from './autoBind';
import { registerMsp360MarketplaceProvider } from './bootstrap';
import {
  ensureMsp360MarketplaceConnection,
  findMsp360MarketplaceConnection,
  Msp360MarketplaceError,
  updateMsp360MarketplaceConfig,
} from './connectionRecord';
import { loadMsp360MarketplaceSession, type Msp360MarketplaceSession } from './consumption';
import {
  buildMsp360Discovery,
  mergeMsp360DiscoveredCoverage,
  msp360CoverageAllows,
  msp360CoverageVersion,
  MSP360_COVERAGE_CONFIG_KEY,
  MSP360_DISCOVERY_CONFIG_KEY,
  readMsp360Coverage,
  readMsp360Discovery,
  type Msp360Coverage,
} from './coverage';
import { createMsp360PartitionResolver, msp360AllocationSubjectKey, msp360CompanyIdFromSubjectKey } from './partitionResolver';
import { isMsp360CustomerLicense } from './licenseCatalog';
import { refreshMsp360Pricing } from './pricing';
import {
  MSP360_MARKETPLACE_STREAM_KEYS,
  MSP360_SEAT_UNIT,
  MSP360_STORAGE_UNIT,
  msp360AssignmentExternalId,
  msp360LicensePoolExternalId,
  msp360MonthBounds,
  msp360StoragePoolExternalId,
  msp360StorageUsageExternalId,
  parseMsp360PoolExternalId,
  type Msp360MarketplaceSnapshot,
  type Msp360LicenseTotals,
  type Msp360MarketplaceStreamKey,
  type Msp360PoolRef,
  type Msp360StorageMeasure,
} from './records';

/**
 * Sync now: runs the four MSP360 sources through the core runner, records what
 * was discovered next to coverage, allocates every mapped pool to the clients
 * its companies are mapped to, and applies the result to `assigned` contract
 * lines (PRD "Sync now"). One call is one complete cycle; the future
 * Marketplace scheduler calls the same function through `syncStrategy.ts`.
 */

export const MSP360_SYNC_PAGE_SIZE = 500;
export const MSP360_SYNC_MAX_PAGES = 50;
/** Long enough that the four streams of one sync always share one snapshot. */
export const MSP360_SYNC_SNAPSHOT_TTL_MS = 30 * 60_000;

export type Msp360SyncWarningCode =
  | 'no_rmm_integration'
  | 'run_truncated'
  | 'snapshot_changed_between_streams'
  | 'unknown_pool_mapping'
  | 'license_pool_held'
  | 'license_types_incomplete'
  | 'license_seats_unattributed'
  | 'storage_company_held'
  | 'storage_unclassified'
  | 'storage_unattributed'
  | 'monthly_storage_recorded'
  | 'pricing_refresh_failed'
  | 'pool_allocation_failed'
  | 'binding_review'
  | 'quantity_application_failed';

export interface Msp360SyncWarning {
  code: Msp360SyncWarningCode;
  params: Record<string, string | number>;
}

export interface Msp360SyncRun {
  streamKey: Msp360MarketplaceStreamKey;
  runId: string;
  status: string;
  recordsAccepted: number;
  recordsRejected: number;
  truncated: boolean;
  failureCode: string | null;
  failureMessage: string | null;
}

export interface Msp360SyncPool {
  subjectMappingId: string;
  externalId: string;
  kind: Msp360PoolRef['kind'];
  type: string;
  measure: 'seats' | Msp360StorageMeasure;
  /** The month recorded, for monthly storage. */
  period: string | null;
  status: 'allocated' | 'held' | 'skipped' | 'failed';
  subjects: number;
  created: number;
  transitioned: number;
  unchanged: number;
  error: string | null;
}

export interface Msp360SyncQuantity {
  bindingId: string;
  subjectMappingId: string;
  clientId: string;
  periodStart: string;
  periodEnd: string;
  status: string;
  totalAdjustmentCents: number | null;
  error: string | null;
}

export interface Msp360MarketplaceSyncSummary {
  connectionId: string;
  created: boolean;
  observedAt: string | null;
  /** True when every source run completed; nothing is allocated otherwise. */
  completed: boolean;
  runs: Msp360SyncRun[];
  discovery: { companies: number; newCompanies: number; licenseTypes: number; storageTypes: number } | null;
  pools: Msp360SyncPool[];
  /** Pools MSP360 reported that are not mapped to a product in Marketplace settings yet. */
  unmappedPools: { externalId: string; kind: Msp360PoolRef['kind']; type: string; measure: 'seats' | Msp360StorageMeasure }[];
  quantities: Msp360SyncQuantity[];
  automaticBindingsCreated?: number;
  warnings: Msp360SyncWarning[];
}

export interface Msp360PoolMapping {
  subjectMappingId: string;
  externalId: string;
  serviceId?: string;
}

export interface Msp360MarketplaceSyncDeps {
  refreshPricing?: typeof refreshMsp360Pricing;
  loadSession?: (tenant: string) => Promise<Msp360MarketplaceSession>;
  /** Puts MSP360 in the process-wide registry so the core Marketplace screens can read its runs. */
  registerDefault?: () => void;
  createRegistry?: typeof defaultRegistry;
  ensureConnection?: typeof ensureMsp360MarketplaceConnection;
  findConnection?: typeof findMsp360MarketplaceConnection;
  updateConfig?: typeof updateMsp360MarketplaceConfig;
  runReader?: typeof runMarketplaceReader;
  /** MSP360 company id → Alga client id; null when MSP360 RMM is not set up. */
  listCompanyClients?: (knex: Knex, tenant: string) => Promise<Map<string, string> | null>;
  listPoolMappings?: (knex: Knex, tenant: string, connectionId: string) => Promise<Msp360PoolMapping[]>;
  listShares?: typeof listPoolAllocationShares;
  applyResolver?: typeof applyIdentityPartitionResolver;
  listBindings?: typeof listContractItemBindings;
  applyQuantity?: typeof applyMarketplaceContractItemQuantity;
}

export interface Msp360MarketplaceSyncInput {
  knex: Knex;
  tenant: string;
  actorUserId?: string | null;
  scheduled?: boolean;
  deps?: Msp360MarketplaceSyncDeps;
}

function defaultRegistry(onSnapshot: (snapshot: Msp360MarketplaceSnapshot) => void, onRestart: () => void) {
  // A private registry gives each sync its own reader, so its snapshot cache
  // never outlives the sync and two syncs never share an observation time.
  const registry = createMarketplaceProviderRegistry();
  registry.register(createMsp360MarketplaceProvider({
    cacheTtlMs: MSP360_SYNC_SNAPSHOT_TTL_MS,
    onSnapshot,
    onRestart,
  }));
  return registry;
}

export async function listMsp360CompanyClients(knex: Knex, tenant: string): Promise<Map<string, string> | null> {
  const db = tenantDb(knex, tenant);
  const integration = await db.table('rmm_integrations').where({ provider: MSP360_PROVIDER }).first('integration_id');
  if (!integration) return null;
  const mappings = await listMsp360MappedCompanies(db, integration.integration_id);
  return new Map(mappings.map((mapping) => [mapping.external_organization_id, mapping.client_id]));
}

export async function listMsp360PoolMappings(knex: Knex, tenant: string, connectionId: string): Promise<Msp360PoolMapping[]> {
  const mappings = await listSubjectMappings(knex, tenant, { subjectFamily: 'pool', connectionId, mappingStatus: 'mapped' });
  if (mappings.length === 0) return [];
  const identities: { identity_id: string; external_id: string }[] = await marketplaceTables(knex, tenant)
    .externalIdentities()
    .whereIn('identity_id', mappings.map((mapping) => mapping.external_identity_id))
    .select('identity_id', 'external_id');
  const externalIds = new Map(identities.map((row) => [row.identity_id, row.external_id]));
  return mappings.flatMap((mapping) => {
    const externalId = externalIds.get(mapping.external_identity_id);
    return externalId ? [{ subjectMappingId: mapping.subject_mapping_id, externalId, serviceId: mapping.service_id ?? undefined }] : [];
  });
}

/** Open shares this provider wrote, by company id. */
function sharesByCompany(shares: readonly MarketplacePoolAllocationShareRow[]): Map<string, MarketplacePoolAllocationShareRow> {
  const byCompany = new Map<string, MarketplacePoolAllocationShareRow>();
  for (const share of shares) {
    const id = msp360CompanyIdFromSubjectKey(share.allocation_subject_key);
    if (byCompany.has(id)) throw new Error('Conflicting MSP360 allocation shares.');
    byCompany.set(id, share);
  }
  return byCompany;
}

/** `[first of month, first of next month)` as calendar dates. */
function calendarMonthOf(iso: string): { start: string; end: string } {
  const bounds = msp360MonthBounds(iso.slice(0, 7));
  return { start: bounds.start.slice(0, 10), end: bounds.end.slice(0, 10) };
}

function safeMessage(error: unknown): string {
  if (error instanceof MarketplaceAllocationError || error instanceof MarketplaceQuantityApplicationError || error instanceof Msp360MarketplaceError) return error.message;
  return 'An unexpected error occurred. Check the server log for details.';
}

// Core keeps the original share (including its metadata) on a same-count
// swap. Track only those replacements, without rewriting billing history.
const seatOverridesSchema = z.record(z.string(), z.record(z.string(), z.array(z.string())));
type ShareRefs = Record<string, string[]>;

function planSeatEvidence(
  totals: Msp360LicenseTotals,
  openShares: ReadonlyMap<string, MarketplacePoolAllocationShareRow>,
  previous: ShareRefs,
) {
  const replacements: ShareRefs = {};
  let reduced = false;
  for (const [id, share] of openShares) {
    const seats = totals.byCompany.get(id);
    if (seats === undefined) return null;
    const initial = share.metadata?.assignedRefs;
    const refs = previous[share.allocation_share_id] ?? initial;
    if (seats < Number(share.quantity) && Array.isArray(refs)) {
      if (refs.some(key => !totals.listedRefs.has(key))) return null;
      reduced = true;
    }
    if (seats === Number(share.quantity) && seats > 0 && Array.isArray(initial)) {
      const assigned = [...(totals.assignedRefs.get(id) ?? [])].sort();
      if (!isDeepStrictEqual(assigned, [...initial].sort())) replacements[share.allocation_share_id] = assigned;
    }
  }
  return { previous, replacements, needsLock: reduced || !isDeepStrictEqual(previous, replacements) };
}

async function allocateWithSeatEvidence(
  knex: Knex, tenant: string, connectionId: string, poolId: string, observedAt: string,
  evidence: NonNullable<ReturnType<typeof planSeatEvidence>>,
  allocate: (conn: Knex) => Promise<ApplyPoolAllocationResult>,
) {
  return knex.transaction(async trx => {
    const table = marketplaceTables(trx, tenant).connections().where({ connection_id: connectionId, status: 'active' });
    const locked = await table.clone().forUpdate().first('metadata', 'config');
    const overrides = seatOverridesSchema.parse(locked?.metadata.msp360SeatOverrides ?? {});
    if (!locked || readMsp360Discovery(locked.config)?.observedAt !== observedAt
      || !isDeepStrictEqual(overrides[poolId] ?? {}, evidence.previous)) {
      throw new Msp360MarketplaceError('coverage_conflict', 'MSP360 assignments changed during the sync. Select Sync now again.');
    }
    const allocation = await allocate(trx);
    if (!allocation.heldConflictCount && !isDeepStrictEqual(evidence.previous, evidence.replacements)) {
      if (Object.keys(evidence.replacements).length) overrides[poolId] = evidence.replacements;
      else delete overrides[poolId];
      await table.update({ metadata: { ...locked.metadata, msp360SeatOverrides: overrides } });
    }
    return allocation;
  });
}

interface PoolPlan {
  ref: Msp360PoolRef;
  measure: Msp360SyncPool['measure'];
  period: string | null;
  effectiveAt: string;
  effectiveEnd: string | null;
  effectiveDateBasis: 'first_observed' | 'source_effective';
  subjects: MarketplaceAllocationSubjectInput[];
  recordedClients?: Set<string>;
  recordedCompanies?: Set<string>;
  blockedClients?: Set<string>;
  quantityPeriod: { start: string; end: string };
}

export async function syncMsp360Marketplace(input: Msp360MarketplaceSyncInput): Promise<Msp360MarketplaceSyncSummary> {
  const { knex, tenant } = input;
  const deps = input.deps ?? {};
  const loadSession = deps.loadSession ?? loadMsp360MarketplaceSession;
  const ensureConnection = deps.ensureConnection ?? ensureMsp360MarketplaceConnection;
  const updateConfig = deps.updateConfig ?? updateMsp360MarketplaceConfig;
  const runReader = deps.runReader ?? runMarketplaceReader;
  const listCompanyClients = deps.listCompanyClients ?? listMsp360CompanyClients;
  const listPoolMappings = deps.listPoolMappings ?? listMsp360PoolMappings;
  const listShares = deps.listShares ?? listPoolAllocationShares;
  const applyResolver = deps.applyResolver ?? applyIdentityPartitionResolver;
  const listBindings = deps.listBindings ?? listContractItemBindings;
  const applyQuantity = deps.applyQuantity ?? applyMarketplaceContractItemQuantity;

  const session = await loadSession(tenant);
  // Test the login before first provisioning only. Existing sources must pass
  // scope and status checks before the reader contacts the vendor.
  const findConnection = deps.findConnection ?? findMsp360MarketplaceConnection;
  const existing = input.scheduled ? null : await findConnection(knex, tenant);
  const provision = !input.scheduled && !existing;
  if (provision) await session.backup.listCompanies();
  (deps.registerDefault ?? (() => { registerMsp360MarketplaceProvider(); }))();
  const snapshots: Msp360MarketplaceSnapshot[] = [];
  let restarted = false;
  const registry = (deps.createRegistry ?? defaultRegistry)((snapshot) => {
    if (!snapshots.includes(snapshot)) snapshots.push(snapshot);
  }, () => { restarted = true; });

  const { connection, sources, created } = await ensureConnection(knex, tenant, {
    accountScope: session.accountScope, registry, requireExisting: input.scheduled, expectedConnectionId: existing?.connection_id,
  });
  const connectionId = connection.connection_id;
  const initialCoverage = readMsp360Coverage(connection.config);
  const initialVersion = msp360CoverageVersion(initialCoverage);
  if (initialCoverage.autoBind) await assertMsp360BindingApproval(knex, tenant, connection, initialVersion);
  const warnings: Msp360SyncWarning[] = [];
  const summary: Msp360MarketplaceSyncSummary = {
    connectionId,
    created,
    observedAt: null,
    completed: false,
    runs: [],
    discovery: null,
    pools: [],
    unmappedPools: [],
    quantities: [],
    warnings,
  };

  for (const streamKey of MSP360_MARKETPLACE_STREAM_KEYS) {
    const run = await runReader({
      conn: knex,
      tenant,
      connectionId,
      sourceId: sources[streamKey].source_id,
      registry,
      pageSize: MSP360_SYNC_PAGE_SIZE,
      maxPages: MSP360_SYNC_MAX_PAGES,
      maxRetries: 0,
    });
    summary.runs.push({
      streamKey,
      runId: run.runId,
      status: run.status,
      recordsAccepted: run.recordsAccepted,
      recordsRejected: run.recordsRejected,
      truncated: run.truncatedByMaxPages,
      failureCode: run.failureCode,
      failureMessage: run.failureMessage,
    });
    if (run.status !== 'completed') return summary;
    if (run.truncatedByMaxPages || run.committedCheckpoint != null) {
      warnings.push({ code: 'run_truncated', params: { streamKey } });
      return summary;
    }
    if (restarted) {
      throw new Msp360MarketplaceError('incomplete_evidence', 'The saved MSP360 checkpoint changed. Select Sync now again before applying quantities.');
    }
    if (snapshots.length > 1) {
      warnings.push({ code: 'snapshot_changed_between_streams', params: { snapshots: snapshots.length } });
      return summary;
    }
    // Provider rejections are already held by the normalizer. Core may also reject a
    // normalized record, in which case the in-memory totals no longer match ingestion.
    const expectedRejections = run.startingCheckpoint ? 0 : snapshots[0]?.rowRejections[streamKey].length ?? 0;
    if (run.recordsRejected !== expectedRejections) {
      throw new Msp360MarketplaceError('incomplete_evidence', `Marketplace rejected MSP360 ${streamKey} records. Review the run before applying quantities.`);
    }
  }

  const snapshot = snapshots.at(-1);
  if (!snapshot) throw new Error('The MSP360 sources completed without reading a Backup API snapshot.');
  summary.completed = true;
  summary.observedAt = snapshot.observedAt;

  // ── Discovery and coverage ─────────────────────────────────────────────
  const discovery = buildMsp360Discovery(snapshot);
  const merge: { coverage?: Msp360Coverage; addedCompanyIds?: string[] } = {};
  await updateConfig(knex, tenant, {
    connectionId,
    update: async (config, locked, trx) => {
      const coverage = readMsp360Coverage(config);
      if (msp360CoverageVersion(coverage) !== initialVersion) {
        throw new Msp360MarketplaceError('coverage_conflict', 'MSP360 coverage changed during the sync. Select Sync now again.');
      }
      const merged = mergeMsp360DiscoveredCoverage(coverage, discovery.companies.map(({ companyId }) => companyId));
      // Discovery only copies already-approved defaults onto new companies.
      if (coverage.autoBind && merged.addedCompanyIds.length) {
        const actor = await assertMsp360BindingApproval(trx, tenant, locked, initialVersion);
        const approval = { actor, coverageVersion: msp360CoverageVersion(merged.coverage) };
        await marketplaceTables(trx, tenant).connections().where({ connection_id: connectionId })
          .update({ metadata: { ...locked.metadata, msp360BindingApproval: approval } });
      }
      merge.coverage = merged.coverage;
      merge.addedCompanyIds = merged.addedCompanyIds;
      return { ...config, [MSP360_COVERAGE_CONFIG_KEY]: merged.coverage, [MSP360_DISCOVERY_CONFIG_KEY]: discovery };
    },
  });
  if (!merge.coverage) throw new Error('The MSP360 coverage was not saved.');
  try {
    await (deps.refreshPricing ?? refreshMsp360Pricing)(knex, tenant, connectionId, session.accountScope, snapshot);
  } catch (error) {
    logger.error('[MSP360 Marketplace] Supplier pricing refresh failed', {
      tenant, connectionId, reason: error instanceof Msp360MarketplaceError ? error.code : error instanceof Error ? error.name : 'unknown',
    });
    warnings.push({ code: 'pricing_refresh_failed', params: {} });
  }
  const savedCoverage = merge.coverage;
  const coverageVersion = msp360CoverageVersion(savedCoverage);
  summary.discovery = {
    companies: discovery.companies.length,
    newCompanies: merge.addedCompanyIds?.length ?? 0,
    licenseTypes: discovery.licenseTypes.length,
    storageTypes: discovery.storageTypes.length,
  };

  const companyClients = await listCompanyClients(knex, tenant);
  if (!companyClients) warnings.push({ code: 'no_rmm_integration', params: {} });

  // ── Pools ──────────────────────────────────────────────────────────────
  const mappings = (await listPoolMappings(knex, tenant, connectionId))
    .slice()
    .sort((a, b) => (a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0));
  const mapped = new Set(mappings.map(({ externalId }) => externalId));
  for (const totals of snapshot.licenses) {
    if (!isMsp360CustomerLicense(totals.licenseType)) continue;
    const externalId = msp360LicensePoolExternalId(totals.licenseType);
    if (!mapped.has(externalId)) summary.unmappedPools.push({ externalId, kind: 'license', type: totals.licenseType, measure: 'seats' });
  }
  const seenStoragePools = new Set<string>();
  for (const totals of snapshot.storage) {
    const externalId = msp360StoragePoolExternalId(totals.storageType, totals.measure);
    if (mapped.has(externalId) || seenStoragePools.has(externalId)) continue;
    seenStoragePools.add(externalId);
    summary.unmappedPools.push({ externalId, kind: 'storage', type: totals.storageType, measure: totals.measure });
  }
  noteStorageGaps(snapshot, warnings);

  const observedAt = snapshot.observedAt;
  const currentMonth = calendarMonthOf(observedAt);
  const bindable = new Map<string, Set<string>>();
  const seatOverrides = seatOverridesSchema.parse(connection.metadata?.msp360SeatOverrides ?? {});

  for (const mapping of mappings) {
    const ref = parseMsp360PoolExternalId(mapping.externalId);
    if (ref?.kind === 'license' && !isMsp360CustomerLicense(ref.type)) continue;
    if (!ref) {
      warnings.push({ code: 'unknown_pool_mapping', params: { externalId: mapping.externalId } });
      continue;
    }
    const base = {
      subjectMappingId: mapping.subjectMappingId,
      externalId: mapping.externalId,
      kind: ref.kind,
      type: ref.type,
      subjects: 0,
      created: 0,
      transitioned: 0,
      unchanged: 0,
      error: null,
    };

    let plans: PoolPlan[];
    let seatEvidence: ReturnType<typeof planSeatEvidence> = null;
    try {
      const openShares = ref.kind === 'storage' && ref.measure === 'storage_monthly'
        ? new Map<string, MarketplacePoolAllocationShareRow>()
        : sharesByCompany(await listShares(knex, tenant, mapping.subjectMappingId, { asOf: observedAt }));
      for (const [id, existing] of openShares) {
        if (existing.client_id && existing.client_id !== companyClients?.get(id)) {
          throw new Msp360MarketplaceError('coverage_conflict', 'An MSP360 company changed clients. Review its previous allocation before reassigning it.');
        }
      }
      if (ref.kind === 'license') {
        const totals = snapshot.licenses.find(({ licenseType }) => licenseType === ref.type);
        if (totals && !totals.held && !totals.unattributed) {
          seatEvidence = planSeatEvidence(totals, openShares, seatOverrides[mapping.subjectMappingId] ?? {});
        }
        if (!totals || !seatEvidence) {
          if (totals && totals.unattributed > 0) {
            warnings.push({ code: 'license_seats_unattributed', params: { licenseType: ref.type, seats: totals.unattributed } });
          }
          warnings.push({ code: !totals && !snapshot.licenseTypesComplete ? 'license_types_incomplete' : 'license_pool_held', params: { licenseType: ref.type } });
          summary.pools.push({ ...base, measure: 'seats', period: null, status: 'held' });
          continue;
        }
        plans = [licensePlan(ref, totals, openShares, observedAt, snapshot.day, currentMonth)];
      } else if (ref.measure === 'storage_current') {
        const amounts = snapshot.storage.find(s => s.measure === ref.measure && s.storageType === ref.type);
        if (!amounts || amounts.unattributed?.status === 'held' || (amounts.unattributed?.bytes ?? 0n) > 0n) {
          summary.pools.push({ ...base, measure: ref.measure, period: null, status: 'held' });
          continue;
        }
        const blockedClients = new Set<string>();
        for (const id of new Set([...openShares.keys(), ...amounts.byCompany.keys()])) {
          const client = companyClients?.get(id);
          if (client && amounts.byCompany.get(id)?.status !== 'value' && msp360CoverageAllows(savedCoverage, id, ref.kind, ref.type)) {
            blockedClients.add(client);
          }
        }
        plans = [{ ...currentStoragePlan(ref, snapshot, openShares, warnings, currentMonth), blockedClients }];
      } else {
        plans = [];
        for (const totals of snapshot.storage) {
          if (totals.storageType !== ref.type || totals.measure !== 'storage_monthly') continue;
          const bounds = msp360MonthBounds(totals.period);
          const recorded = sharesByCompany(await listShares(knex, tenant, mapping.subjectMappingId, {
            periodStart: bounds.start,
            periodEnd: bounds.end,
          }));
          plans.push(monthlyStoragePlan(ref, snapshot, totals.period, recorded, warnings, companyClients, savedCoverage));
        }
        if (plans.length === 0) {
          summary.pools.push({ ...base, measure: ref.measure, period: null, status: 'skipped' });
          continue;
        }
      }
    } catch (error) {
      logger.error('[MSP360 Marketplace] Reading allocation shares failed', { tenant, subjectMappingId: mapping.subjectMappingId, message: safeMessage(error) });
      warnings.push({ code: 'pool_allocation_failed', params: { externalId: mapping.externalId } });
      summary.pools.push({ ...base, measure: ref.kind === 'license' ? 'seats' : ref.measure, period: null, status: 'failed', error: safeMessage(error) });
      continue;
    }

    for (const plan of plans) {
      const pool: Msp360SyncPool = { ...base, measure: plan.measure, period: plan.period, status: 'allocated', subjects: plan.subjects.length };
      summary.pools.push(pool);
      // Core can interpret a missing client in a nonempty pool as zero. Apply
      // only for clients with actual shares, including on a bounded-month replay.
      const eligible = new Set(plan.recordedClients);
      const companies = new Set(plan.recordedCompanies);
      try {
        const current = await findConnection(knex, tenant);
        if (current?.connection_id !== connectionId || current.status !== 'active'
          || msp360CoverageVersion(readMsp360Coverage(current.config)) !== coverageVersion) {
          throw new Msp360MarketplaceError('coverage_conflict', 'MSP360 coverage changed. Review the settings and sync again.');
        }
        const currentClients = await listCompanyClients(knex, tenant);
        if (companyClients?.size !== currentClients?.size
          || [...(companyClients ?? [])].some(([id, client]) => client !== currentClients?.get(id))) {
          throw new Msp360MarketplaceError('coverage_conflict', 'MSP360 company mappings changed during sync. Review the mapping and sync again.');
        }
        if (plan.subjects.length > 0) {
          const allocate = (conn: Knex) => applyResolver(conn, tenant, {
            poolSubjectMappingId: mapping.subjectMappingId,
            resolver: createMsp360PartitionResolver({
              coverage: savedCoverage,
              coverageVersion,
              companyClients: companyClients ?? new Map(),
              kind: plan.ref.kind,
              type: plan.ref.type,
            }),
            effectiveAt: plan.effectiveAt,
            effectiveEnd: plan.effectiveEnd,
            effectiveDateBasis: plan.effectiveDateBasis,
            observedAt,
            subjects: plan.subjects,
            metadata: { provider: MSP360_PROVIDER, coverageVersion },
          });
          const result = seatEvidence?.needsLock
            ? await allocateWithSeatEvidence(knex, tenant, connectionId, mapping.subjectMappingId, observedAt, seatEvidence, allocate)
            : await allocate(knex);
          pool.created = result.createdCount;
          pool.transitioned = result.transitionedCount;
          pool.unchanged = result.unchangedCount;
          if (result.heldConflictCount > 0) {
            pool.status = 'held';
            continue;
          }
          for (const share of result.shares) {
            if (share.allocation_status === 'unique' && share.client_id && !share.is_held) {
              eligible.add(share.client_id);
              if (savedCoverage.autoBind) companies.add(msp360CompanyIdFromSubjectKey(share.allocation_subject_key));
            }
          }
        }
      } catch (error) {
        logger.error('[MSP360 Marketplace] Allocating a pool failed', { tenant, subjectMappingId: mapping.subjectMappingId, message: safeMessage(error) });
        pool.status = 'failed';
        pool.error = safeMessage(error);
        warnings.push({ code: 'pool_allocation_failed', params: { externalId: mapping.externalId } });
        continue;
      }
      for (const id of plan.blockedClients ?? []) eligible.delete(id);
      if (savedCoverage.autoBind && companyClients) {
        const allowed = [...companies].filter(id => eligible.has(companyClients.get(id) ?? ''));
        bindable.set(mapping.subjectMappingId, new Set(allowed));
      }
      if (eligible.size > 0) await applyBindings(plan, mapping.subjectMappingId, eligible);
      else if (plan.subjects.length === 0 || plan.blockedClients?.size) pool.status = 'held';
    }
  }

  async function applyBindings(plan: PoolPlan, subjectMappingId: string, eligible: Set<string>) {
    const period = plan.quantityPeriod;
    let bindings: Awaited<ReturnType<typeof listContractItemBindings>>;
    try {
      bindings = await listBindings(knex, tenant, {
        subjectMappingId,
        status: 'active',
        periodStart: period.start,
        periodEnd: period.end,
      });
    } catch (error) {
      logger.error('[MSP360 Marketplace] Listing contract line bindings failed', { tenant, subjectMappingId, message: safeMessage(error) });
      warnings.push({ code: 'quantity_application_failed', params: { subjectMappingId } });
      return;
    }
    for (const binding of bindings) {
      const row: Msp360SyncQuantity = {
        bindingId: binding.binding_id,
        subjectMappingId,
        clientId: binding.client_id,
        periodStart: period.start,
        periodEnd: period.end,
        status: `skipped_${binding.quantity_authority}`,
        totalAdjustmentCents: null,
        error: null,
      };
      summary.quantities.push(row);
      // Only `assigned` lines follow what each client uses; the others are
      // priced from contract or procurement data MSP360 does not report.
      if (binding.quantity_authority !== 'assigned') continue;
      if (!eligible.has(binding.client_id)) {
        row.status = 'held';
        continue;
      }
      try {
        if (plan.ref.kind === 'storage') {
          const siblings = await listBindings(knex, tenant, {
            clientContractId: binding.client_contract_id, contractLineId: binding.contract_line_id,
            serviceId: binding.service_id, status: 'active', periodStart: period.start, periodEnd: period.end,
          });
          if (binding.measure !== plan.measure || binding.unit_of_measure !== MSP360_STORAGE_UNIT
            || siblings.some(other => other.binding_id !== binding.binding_id && other.quantity_authority === 'assigned'
              && (!binding.config_id || !other.config_id || binding.config_id === other.config_id))) {
            row.status = 'conflict';
            warnings.push({ code: 'quantity_application_failed', params: { subjectMappingId } });
            continue;
          }
        }
        const result = await applyQuantity(knex, tenant, {
          bindingId: binding.binding_id,
          periodStart: period.start,
          periodEnd: period.end,
          actorUserId: input.actorUserId ?? null,
          metadata: { provider: MSP360_PROVIDER, observedAt },
        });
        row.status = result.status;
        row.totalAdjustmentCents = result.totalAdjustmentCents;
      } catch (error) {
        logger.error('[MSP360 Marketplace] Applying a contract line quantity failed', { tenant, bindingId: binding.binding_id, message: safeMessage(error) });
        row.status = 'failed';
        row.error = safeMessage(error);
        warnings.push({ code: 'quantity_application_failed', params: { subjectMappingId } });
      }
    }
  }

  if (savedCoverage.autoBind && companyClients && !summary.pools.some(p => p.status === 'failed')
    && !summary.quantities.some(q => q.status === 'conflict' || q.status === 'failed')
    && !warnings.some(w => w.code === 'quantity_application_failed')) {
    const result = await autoBindMsp360(knex, tenant, {
      connectionId, accountScope: session.accountScope, coverage: savedCoverage, coverageVersion,
      snapshot, companyClients, mappings, eligible: bindable,
    });
    summary.automaticBindingsCreated = result.created;
    for (const params of result.review) warnings.push({ code: 'binding_review', params });
  }
  return summary;
}

function noteStorageGaps(snapshot: Msp360MarketplaceSnapshot, warnings: Msp360SyncWarning[]) {
  for (const entry of snapshot.unclassifiedStorage) {
    warnings.push({
      code: 'storage_unclassified',
      params: { measure: entry.measure, period: entry.period, ...(entry.companyId ? { companyId: entry.companyId } : {}) },
    });
  }
  for (const totals of snapshot.storage) {
    if (totals.unattributed && (totals.unattributed.status === 'held' || totals.unattributed.bytes > 0n)) {
      warnings.push({ code: 'storage_unattributed', params: { storageType: totals.storageType, measure: totals.measure, period: totals.period } });
    }
  }
}

/**
 * Only a reported zero can close a previous share. Missing companies and
 * types are not proof of a release.
 */
function licensePlan(
  ref: Msp360PoolRef,
  totals: Msp360LicenseTotals,
  openShares: ReadonlyMap<string, MarketplacePoolAllocationShareRow>,
  observedAt: string,
  day: string,
  quantityPeriod: { start: string; end: string },
): PoolPlan {
  const subjects: MarketplaceAllocationSubjectInput[] = [];
  for (const [companyId, seats] of totals.byCompany) {
    if (seats === 0 && !openShares.has(companyId)) continue;
    subjects.push(subject(companyId, String(seats), MSP360_SEAT_UNIT, `msp360:${msp360AssignmentExternalId(companyId, ref.type)}:${day}`,
      { assignedRefs: totals.assignedRefs.get(companyId) ?? [] }));
  }
  return {
    ref,
    measure: 'seats',
    period: null,
    effectiveAt: observedAt,
    effectiveEnd: null,
    effectiveDateBasis: 'first_observed',
    subjects: sortSubjects(subjects),
    quantityPeriod,
  };
}

/**
 * Only classified destinations contribute. An omitted destination is not a zero.
 */
function currentStoragePlan(
  ref: Extract<Msp360PoolRef, { kind: 'storage' }>,
  snapshot: Msp360MarketplaceSnapshot,
  openShares: ReadonlyMap<string, MarketplacePoolAllocationShareRow>,
  warnings: Msp360SyncWarning[],
  quantityPeriod: { start: string; end: string },
): PoolPlan {
  const totals = snapshot.storage.find(({ storageType, measure }) => storageType === ref.type && measure === 'storage_current');
  const subjects: MarketplaceAllocationSubjectInput[] = [];
  for (const [companyId, amount] of totals?.byCompany ?? []) {
    if (amount.status === 'held') {
      warnings.push({ code: 'storage_company_held', params: { storageType: ref.type, measure: ref.measure, companyId } });
      continue;
    }
    if (amount.wholeGb === '0' && !openShares.has(companyId)) continue;
    subjects.push(subject(
      companyId,
      amount.wholeGb,
      MSP360_STORAGE_UNIT,
      `msp360:${msp360StorageUsageExternalId(companyId, ref.type, ref.measure, snapshot.day)}`,
      { bytes: amount.bytes.toString(), gb: amount.gb },
    ));
  }
  return {
    ref,
    measure: ref.measure,
    period: null,
    effectiveAt: snapshot.observedAt,
    effectiveEnd: null,
    effectiveDateBasis: 'first_observed',
    subjects: sortSubjects(subjects),
    quantityPeriod,
  };
}

/**
 * One closed month as a bounded share per company. The first reading of a
 * month is the one billed: a company already recorded for that month is left
 * alone, and a later different reading is only reported.
 */
function monthlyStoragePlan(
  ref: Extract<Msp360PoolRef, { kind: 'storage' }>,
  snapshot: Msp360MarketplaceSnapshot,
  month: string,
  recorded: ReadonlyMap<string, MarketplacePoolAllocationShareRow>,
  warnings: Msp360SyncWarning[],
  companyClients: ReadonlyMap<string, string> | null,
  coverage: Msp360Coverage,
): PoolPlan {
  const totals = snapshot.storage.find(({ storageType, measure, period }) =>
    storageType === ref.type && measure === 'storage_monthly' && period === month)!;
  const subjects: MarketplaceAllocationSubjectInput[] = [];
  const recordedClients = new Set<string>();
  const recordedCompanies = new Set<string>();
  const blockedClients = new Set<string>();
  for (const [companyId, existing] of recorded) {
    if (existing.client_id && (existing.client_id !== companyClients?.get(companyId)
      || !msp360CoverageAllows(coverage, companyId, ref.kind, ref.type) || !totals.byCompany.has(companyId))) {
      blockedClients.add(existing.client_id);
    }
  }
  for (const [companyId, amount] of totals.byCompany) {
    if (amount.status === 'held') {
      const client = companyClients?.get(companyId);
      if (client) blockedClients.add(client);
      warnings.push({ code: 'storage_company_held', params: { storageType: ref.type, measure: ref.measure, companyId, period: month } });
      continue;
    }
    const existing = recorded.get(companyId);
    if (existing) {
      if (existing.allocation_status === 'unique' && existing.client_id && existing.client_id === companyClients?.get(companyId) && !existing.is_held) {
        recordedClients.add(existing.client_id);
        recordedCompanies.add(companyId);
      }
      if (Number(existing.quantity) !== Number(amount.wholeGb)) {
        warnings.push({
          code: 'monthly_storage_recorded',
          params: { storageType: ref.type, companyId, period: month, recorded: String(Number(existing.quantity)), observed: amount.wholeGb },
        });
      }
      continue;
    }
    subjects.push(subject(
      companyId,
      amount.wholeGb,
      MSP360_STORAGE_UNIT,
      `msp360:${msp360StorageUsageExternalId(companyId, ref.type, ref.measure, month)}`,
      { bytes: amount.bytes.toString(), gb: amount.gb },
    ));
  }
  const bounds = msp360MonthBounds(month);
  return {
    ref,
    measure: ref.measure,
    period: month,
    effectiveAt: bounds.start,
    effectiveEnd: bounds.end,
    effectiveDateBasis: 'source_effective',
    recordedClients,
    recordedCompanies,
    blockedClients,
    subjects: sortSubjects(subjects),
    quantityPeriod: { start: bounds.start.slice(0, 10), end: bounds.end.slice(0, 10) },
  };
}

function subject(
  companyId: string,
  quantity: string,
  unit: string,
  sourceEvidenceRef: string,
  metadata: Record<string, unknown> = {},
): MarketplaceAllocationSubjectInput {
  const key = msp360AllocationSubjectKey(companyId);
  return { allocationSubjectKey: key, assigneeExternalId: key, sourceEvidenceRef, quantity, unit, metadata: { companyId, ...metadata } };
}

function sortSubjects(subjects: MarketplaceAllocationSubjectInput[]) {
  return subjects.sort((a, b) => (a.allocationSubjectKey < b.allocationSubjectKey ? -1 : a.allocationSubjectKey > b.allocationSubjectKey ? 1 : 0));
}
