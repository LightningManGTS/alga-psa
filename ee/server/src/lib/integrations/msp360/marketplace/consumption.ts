import { createHash } from 'node:crypto';
import logger from '@alga-psa/core/logger';
import {
  MarketplaceReaderError,
  type MarketplaceReader,
  type MarketplaceReaderRequest,
  type MarketplaceReaderResponse,
} from '../../marketplace/contracts';
import type { Msp360BackupApiClient } from '../backupApiClient';
import type { Msp360Company } from '../companyResolution';
import { Msp360Error } from '../contracts';
import {
  listLicenses,
  listMarketplaceUsers,
  listStorageAccounts,
  readBillingDetails,
  type Msp360BillingDetails,
} from './client';
import { msp360CompanyHasStorageCoverage, readMsp360Coverage, type Msp360Coverage } from './coverage';
import { hasMsp360SecretRefs, MSP360_MARKETPLACE_NAMESPACE, msp360MarketplaceAccountScope } from './identity';
import {
  attributeMsp360Users,
  buildMsp360MarketplaceSnapshot,
  MSP360_MARKETPLACE_STREAM_KEYS,
  type Msp360MarketplaceSnapshot,
  type Msp360MarketplaceStreamKey,
} from './records';

/**
 * The MSP360 consumption reader. Each page re-derives the login scope from the
 * shared connection, reads one Backup API snapshot (cached briefly so the four
 * streams of one sync share it) and returns a bounded slice of one stream.
 * PRD "Pagination, checkpoints and failures" defines the cursor rules.
 */

export type Msp360MarketplaceBackup = Pick<Msp360BackupApiClient, 'read' | 'listCompanies'>;

export interface Msp360MarketplaceSession {
  accountScope: string;
  /** Changes whenever the shared connection is saved, so a rotated login never reuses a cached snapshot. */
  connectionVersion: string | null;
  backup: Msp360MarketplaceBackup;
}

export interface Msp360SnapshotContext {
  tenant: string;
  connectionId: string;
  streamKey: Msp360MarketplaceStreamKey;
}

export interface Msp360ConsumptionReaderDeps {
  now?: () => Date;
  cacheTtlMs?: number;
  loadSession?: (tenant: string) => Promise<Msp360MarketplaceSession>;
  assertAccess?: (tenant: string) => Promise<void>;
  /** Sees the snapshot each page was cut from, so Sync now allocates exactly what the runs ingested. */
  onSnapshot?: (snapshot: Msp360MarketplaceSnapshot, context: Msp360SnapshotContext) => void;
  onRestart?: () => void;
}

export const MSP360_SNAPSHOT_CACHE_TTL_MS = 5 * 60_000;
/** Syncs during the first days of a month also finalize the month before (PRD "Finalize window"). */
export const MSP360_MONTHLY_FINALIZE_LAST_DAY = 5;
const CURSOR_PATTERN = /^msp360\.v1:([0-9a-f]{16}):([1-9]\d{0,8})$/;
const MAX_CACHED_SNAPSHOTS = 64;

const sha16 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** Signs in through the shared MSP360 connection and derives the login scope. */
export async function loadMsp360MarketplaceSession(tenant: string): Promise<Msp360MarketplaceSession> {
  const [{ readMsp360Connection }, { buildMsp360BackupClient }] = await Promise.all([
    import('../credentials'),
    import('../connection'),
  ]);
  const stored = await readMsp360Connection(tenant);
  const { backup, version } = await buildMsp360BackupClient(tenant, stored);
  return { accountScope: msp360MarketplaceAccountScope(stored.backupUsername ?? ''), connectionVersion: version, backup };
}

export async function assertMsp360MarketplaceAccess(tenant: string): Promise<void> {
  const [{ assertTenantTierAccess }, { msp360ConnectionConsumer }, bridge] = await Promise.all([
    import('server/src/lib/tier-gating/assertTierAccess'),
    import('../connectionConsumers'),
    import('@alga-psa/billing/services/enterpriseMarketplaceBridge'),
  ]);
  if (!bridge.isEnterpriseMarketplaceBuild() || !await bridge.isMarketplaceCoreFlagEnabled({ tenantId: tenant })) {
    throw new Error('Marketplace is not enabled for this workspace.');
  }
  await assertTenantTierAccess(tenant, msp360ConnectionConsumer('marketplace')!.tier);
}

export function previousMsp360Month(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

/** The completed month a sync on this day finalizes, if any. */
export function msp360MonthsToFinalize(now: Date): string[] {
  if (now.getUTCDate() > MSP360_MONTHLY_FINALIZE_LAST_DAY) return [];
  return [previousMsp360Month(now)];
}

/** Turns an MSP360 transport failure into the reader error the core runner classifies; anything else propagates. */
export function toMarketplaceReaderError(error: unknown): unknown {
  if (!(error instanceof Msp360Error)) return error;
  if (error.kind === 'authentication' || error.kind === 'configuration') {
    return new MarketplaceReaderError({ code: 'invalid_credentials', message: error.message }, { cause: error });
  }
  if (error.kind === 'rate-limited' || (error.kind === 'request' && (error.status === undefined || error.status >= 500))) {
    return new MarketplaceReaderError(
      { code: 'retryable', message: error.message, causeCode: error.kind === 'rate-limited' ? 'rate_limited' : 'upstream_unavailable' },
      { cause: error },
    );
  }
  return error;
}

async function readSnapshot(
  session: Msp360MarketplaceSession,
  coverage: Msp360Coverage,
  months: readonly string[],
  observedAt: string,
): Promise<Msp360MarketplaceSnapshot> {
  const companies: Msp360Company[] = await session.backup.listCompanies();
  const users = await listMarketplaceUsers(session.backup);
  const storageAccounts = await listStorageAccounts(session.backup);
  const licenses = await listLicenses(session.backup);

  const attribution = attributeMsp360Users(companies, users);
  const coveredUserIds = users
    .map(({ id }) => id)
    .filter((id) => {
      const resolved = attribution.get(id);
      return resolved?.status === 'resolved' && msp360CompanyHasStorageCoverage(coverage, resolved.companyId);
    })
    .sort();
  const monthReports: { month: string; reports: Msp360BillingDetails[] }[] = [];
  for (const month of months) {
    const reports: Msp360BillingDetails[] = [];
    for (const userId of coveredUserIds) reports.push(await readBillingDetails(session.backup, userId, month));
    monthReports.push({ month, reports });
  }

  return buildMsp360MarketplaceSnapshot(
    { companies, users, storageAccounts, licenses, months: monthReports },
    { accountScope: session.accountScope, providerNamespace: MSP360_MARKETPLACE_NAMESPACE, observedAt },
  );
}

function streamDigest(
  snapshot: Msp360MarketplaceSnapshot,
  request: MarketplaceReaderRequest,
  months: readonly string[],
): string {
  const streamKey = request.streamKey as Msp360MarketplaceStreamKey;
  return sha16([
    request.accountScope,
    request.providerNamespace,
    streamKey,
    months,
    snapshot.records[streamKey].map((record) => [record.subject.externalId, record.measure, record.contentFingerprint]),
    snapshot.rowRejections[streamKey].map((rejection) => [rejection.sourceEvidenceRef, rejection.field, rejection.reason]),
  ]);
}

export function createMsp360ConsumptionReader(deps: Msp360ConsumptionReaderDeps = {}): MarketplaceReader {
  const now = deps.now ?? (() => new Date());
  const ttlMs = deps.cacheTtlMs ?? MSP360_SNAPSHOT_CACHE_TTL_MS;
  const loadSession = deps.loadSession ?? loadMsp360MarketplaceSession;
  const assertAccess = deps.assertAccess ?? assertMsp360MarketplaceAccess;
  const cache = new Map<string, { expiresAt: number; snapshot: Promise<Msp360MarketplaceSnapshot> }>();

  const cachedSnapshot = (key: string, read: () => Promise<Msp360MarketplaceSnapshot>) => {
    const nowMs = now().getTime();
    for (const [entryKey, entry] of cache) if (entry.expiresAt <= nowMs) cache.delete(entryKey);
    const hit = cache.get(key);
    if (hit) return hit.snapshot;
    if (cache.size >= MAX_CACHED_SNAPSHOTS) cache.delete(cache.keys().next().value!);
    const snapshot = read();
    cache.set(key, { expiresAt: nowMs + ttlMs, snapshot });
    // A failed read is never served to the next page; the retry reads again.
    snapshot.catch(() => { if (cache.get(key)?.snapshot === snapshot) cache.delete(key); });
    return snapshot;
  };

  async function readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
    if (!(MSP360_MARKETPLACE_STREAM_KEYS as readonly string[]).includes(request.streamKey)) {
      throw new MarketplaceReaderError({
        code: 'unsupported_measure',
        message: `MSP360 has no Marketplace stream "${request.streamKey}".`,
        measure: request.streamKey,
        streamKey: request.streamKey,
      });
    }
    if (request.providerNamespace !== MSP360_MARKETPLACE_NAMESPACE) {
      throw new Error(`MSP360 Marketplace sources must use namespace ${MSP360_MARKETPLACE_NAMESPACE}.`);
    }
    if (!hasMsp360SecretRefs(request.connection.credentialSecretRefs)) {
      throw new MarketplaceReaderError({ code: 'invalid_credentials', message: 'MSP360 requires the shared Backup connection references.' });
    }
    await assertAccess(request.tenant);
    const coverage = readMsp360Coverage(request.connection.config);

    let snapshot: Msp360MarketplaceSnapshot;
    const readAt = now();
    const months = msp360MonthsToFinalize(readAt);
    try {
      const session = await loadSession(request.tenant);
      if (session.accountScope !== request.accountScope) {
        throw new MarketplaceReaderError({
          code: 'invalid_credentials',
          message: 'The MSP360 Backup login changed since this Marketplace connection was set up. '
            + 'Disconnect MSP360 in Marketplace settings, then select Sync now to start over with the new login.',
        });
      }
      const key = sha16([
        request.tenant,
        request.connection.connectionId,
        request.accountScope,
        request.providerNamespace,
        session.connectionVersion,
        months,
        coverage,
      ]);
      snapshot = await cachedSnapshot(key, () => readSnapshot(session, coverage, months, readAt.toISOString()));
    } catch (error) {
      throw toMarketplaceReaderError(error);
    }

    const streamKey = request.streamKey as Msp360MarketplaceStreamKey;
    deps.onSnapshot?.(snapshot, { tenant: request.tenant, connectionId: request.connection.connectionId, streamKey });
    const records = snapshot.records[streamKey];
    const digest = streamDigest(snapshot, request, months);
    const pageSize = Math.max(1, Math.floor(request.pageSize));

    let offset = 0;
    let restarted = false;
    if (request.checkpoint !== null) {
      const match = CURSOR_PATTERN.exec(request.checkpoint);
      const resumeAt = match ? Number(match[2]) : NaN;
      if (match && match[1] === digest && resumeAt < records.length) {
        offset = resumeAt;
      } else {
        // Core has no checkpoint reset, so an index into a list that changed is never
        // applied; the walk starts over and this cycle stays non-authoritative.
        restarted = true;
        deps.onRestart?.();
        logger.warn('[MSP360 Marketplace] Snapshot changed during a paged walk; restarting the stream from the beginning.', {
          tenant: request.tenant,
          connectionId: request.connection.connectionId,
          streamKey,
        });
      }
    }

    const end = Math.min(offset + pageSize, records.length);
    const nextCheckpoint = end < records.length ? `msp360.v1:${digest}:${end}` : null;
    return {
      records: records.slice(offset, end),
      nextCheckpoint,
      coverage: {
        accountScope: request.accountScope,
        providerNamespace: request.providerNamespace,
        streamKey,
        authoritative: !restarted,
      },
      mode: 'snapshot',
      completeness: restarted ? 'unknown' : nextCheckpoint ? 'partial' : 'complete',
      rowRejections: offset === 0 ? snapshot.rowRejections[streamKey] : [],
    };
  }

  return { kind: 'consumption', readPage };
}
