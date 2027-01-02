import { createHash } from 'node:crypto';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { backupMatchOf } from '@alga-psa/shared/rmm/backupAssetMatcher';
import { ingestNormalizedRmmDeviceSnapshot } from '@alga-psa/shared/rmm/sharedAssetIngestionService';
import { syncAssetSoftwareList } from '@alga-psa/shared/rmm/softwareInventory';
import type {
  NormalizedRmmDeviceType,
  NormalizedRmmExternalDeviceSnapshot,
} from '@alga-psa/shared/rmm/contracts';
import { MSP360_PROVIDER, Msp360Error, normalizeMsp360Hid } from './contracts';
import {
  msp360OwnSettings, msp360TestedConnectionVersion, parseMsp360Settings, parseStoredRmmSettings,
  type Msp360Settings,
} from './rmmSettings';
import type { Msp360BackupApiClient, Msp360BackupComputer } from './backupApiClient';
import {
  listMsp360MappedCompanies, resolveMsp360CompanyAttribution,
  type Msp360Company, type Msp360CompanyMapping,
} from './companyResolution';
import { buildMsp360BackupClient, buildMsp360RmmClient, clearMsp360ConnectionCache } from './connection';
import { lockMsp360Connection, readMsp360Connection } from './credentials';
import {
  mapMsp360BackupComputer, mapMsp360DiskUsage, mapMsp360Host, mapMsp360Software, msp360HostDisplayIdentity, msp360Timestamp,
} from './mappers';
import type { Msp360RmmApiClient } from './rmmApiClient';
import type { Msp360StatReport } from './rmmApiClient';
import type { Msp360VerifiedVocabulary } from './vocabulary';
import { MSP360_VERIFIED_VOCABULARY } from './vocabulary';

export type Msp360TenantKnex = Awaited<ReturnType<typeof createTenantKnex>>['knex'];

export interface Msp360IntegrationRow {
  integration_id: string;
  is_active: boolean;
  settings: unknown;
  /** `updated_at` as text; a guarded write fails if the row changed since it was read. */
  configuration_version: string;
}

export interface Msp360DeviceState {
  assetId: string | null;
  syncHash: string | null;
  statTime: string | null;
  softwareSyncedAt: string | null;
  /** Last confirmed Backup installation evidence; null when the vendor was inconclusive. */
  isBackupAgent: boolean | null;
  metadata: Record<string, unknown>;
}

/** Why a host in the RMM fleet did not become an asset in this run. */
export type Msp360UnmappedReason = 'no_backup_record' | 'unresolved_company' | 'client_not_enabled';

export interface Msp360UnmappedHost {
  hid: string;
  name: string | null;
  os: string | null;
  available: boolean | null;
  lastSeenAt: string | null;
  reason: Msp360UnmappedReason;
}

/** The report is bounded; `unmapped` stays the authoritative count. */
export const MSP360_UNMAPPED_REPORT_LIMIT = 50;

export interface Msp360SyncResult {
  organizations: number;
  devicesProcessed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  softwareSynced: number;
  softwareFailed: number;
  unmapped: number;
  unmappedHosts: Msp360UnmappedHost[];
  unmappedReportTruncated: boolean;
  errors: string[];
}

interface Msp360AssetRow {
  asset_id: string;
  rmm_provider: string | null;
  rmm_device_id: string | null;
  backup_provider: string | null;
  backup_device_id: string | null;
  backup_organization_id: string | null;
  asset_type: NormalizedRmmDeviceType;
  serial_number: string | null;
  location: string | null;
}

interface Msp360AssetLinks {
  /** Keyed by HID; when both links name a computer, the RMM link wins. */
  byHid: Map<string, Msp360AssetRow>;
  /** Every asset carrying a computer's MSP360 Backup link, keyed by HID. */
  backupHolders: Map<string, Msp360AssetRow[]>;
}

export function clearMsp360ClientCache(tenant?: string): void {
  clearMsp360ConnectionCache(tenant);
}

export async function loadMsp360Integration(tenant: string): Promise<{
  knex: Msp360TenantKnex;
  integration: Msp360IntegrationRow;
}> {
  const { knex } = await createTenantKnex();
  const integration: Msp360IntegrationRow | undefined = await tenantDb(knex, tenant).table('rmm_integrations')
    .where({ provider: MSP360_PROVIDER })
    .first('integration_id', 'is_active', 'settings', knex.raw('updated_at::text AS configuration_version'));
  if (!integration) {
    throw new Msp360Error('rmm', 'configuration', 'Save the MSP360 Backup credentials first.');
  }
  return { knex, integration };
}

/** An active integration only runs against the connection version it last tested. */
function assertTestedConnection(integration: Msp360IntegrationRow, version: string | null): void {
  if (integration.is_active && msp360TestedConnectionVersion(integration.settings) !== version) {
    throw new Msp360Error('rmm', 'configuration', 'The MSP360 credentials changed. Test the MSP360 connection again.');
  }
}

/**
 * Build the RMM integration's client pair from the shared MSP360 connection.
 * Credentials changed from any MSP360 settings surface stop RMM work until
 * the RMM connection is tested again. Without a saved RMM token the RMM client
 * is null: assets come from the Backup listing alone, with no RMM console link,
 * software inventory or condition alerts.
 */
export async function buildMsp360Client(tenant: string, options: { untested?: boolean } = {}): Promise<{
  knex: Msp360TenantKnex;
  integration: Msp360IntegrationRow;
  settings: Msp360Settings;
  rmm: Msp360RmmApiClient | null;
  backup: Msp360BackupApiClient;
  connectionVersion: string | null;
}> {
  const { knex, integration } = await loadMsp360Integration(tenant);
  const connection = await readMsp360Connection(tenant);
  if (!options.untested) assertTestedConnection(integration, connection.version);
  const rmm = connection.rmmToken ? (await buildMsp360RmmClient(tenant, connection)).rmm : null;
  const { backup } = await buildMsp360BackupClient(tenant, connection);
  return {
    knex,
    integration,
    settings: parseMsp360Settings(integration.settings),
    rmm,
    backup,
    connectionVersion: connection.version,
  };
}

export async function testMsp360Connection(tenant: string): Promise<{ reachable: true; companies: number }> {
  const { knex, integration, rmm, backup, connectionVersion } = await buildMsp360Client(tenant, { untested: true });
  const [, companies] = await Promise.all([rmm?.probe(), backup.listCompanies()]);
  const activated = await knex.transaction(async (trx) => {
    await lockMsp360Connection(trx, tenant);
    if ((await readMsp360Connection(tenant)).version !== connectionVersion) return 0;
    const stored = parseStoredRmmSettings(integration.settings);
    return tenantDb(trx, tenant).table('rmm_integrations')
      .where({ integration_id: integration.integration_id })
      .whereRaw('updated_at::text = ?', [integration.configuration_version])
      .update({
        is_active: true,
        connected_at: trx.fn.now(),
        settings: JSON.stringify({
          ...stored,
          msp360: { ...msp360OwnSettings(integration.settings), connectionVersion },
        }),
        updated_at: trx.fn.now(),
      });
  });
  if (!activated) {
    throw new Msp360Error('rmm', 'configuration', 'The MSP360 configuration changed during the connection test. Please test again.');
  }
  return { reachable: true, companies: companies.length };
}

/** The company directory comes from the Backup API, so discovery needs only the Backup credentials. */
export async function discoverMsp360Organizations(tenant: string, allowAutoMapping = false): Promise<number> {
  const { knex, integration } = await loadMsp360Integration(tenant);
  const connection = await readMsp360Connection(tenant);
  assertTestedConnection(integration, connection.version);
  const { backup } = await buildMsp360BackupClient(tenant, connection);
  const companies = await backup.listCompanies();
  await storeMsp360Companies(knex, tenant, integration, companies, allowAutoMapping);
  return companies.length;
}

async function storeMsp360Companies(
  knex: Msp360TenantKnex, tenant: string, integration: Msp360IntegrationRow,
  companies: Msp360Company[], allowAutoMapping: boolean,
): Promise<void> {
  await knex.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:msp360:configuration`]);
    const db = tenantDb(trx, tenant);
    const current = await db.table('rmm_integrations').where({ provider: MSP360_PROVIDER })
      .first('integration_id', trx.raw('updated_at::text AS configuration_version'));
    if (current?.integration_id !== integration.integration_id ||
      current?.configuration_version !== integration.configuration_version) {
      throw new Msp360Error('backup', 'configuration', 'The MSP360 configuration changed during company discovery. Please retry.');
    }
    const uniqueClients = new Map<string, string | null>();
    if (allowAutoMapping && integration.is_active && parseMsp360Settings(integration.settings).autoMapCompanies) {
      const clients: Array<{ client_id: string; client_name: string }> = await db.table('clients')
        .where({ is_inactive: false }).select('client_id', 'client_name');
      for (const client of clients) {
        const key = client.client_name.toLowerCase();
        uniqueClients.set(key, uniqueClients.has(key) ? null : client.client_id);
      }
    }
    const now = trx.fn.now();
    for (const company of companies) {
      const [mapping] = await db.table('rmm_organization_mappings').insert({
        tenant,
        integration_id: integration.integration_id,
        external_organization_id: company.id,
        external_organization_name: company.name,
        auto_sync_assets: false,
        auto_create_tickets: false,
        contact_assignment_mode: 'off',
      }).onConflict(['tenant', 'integration_id', 'external_organization_id'])
        .merge({ external_organization_name: company.name, updated_at: now })
        .returning(['mapping_id', 'client_id', 'metadata']);
      // The upsert holds the row lock until commit. Never override a technician's choice.
      const clientId = uniqueClients.get(company.name.toLowerCase());
      if (clientId && !mapping.client_id && !mapping.metadata?.manuallyUnmapped) {
        await db.table('rmm_organization_mappings')
          .where({ integration_id: integration.integration_id, mapping_id: mapping.mapping_id })
          .update({ client_id: clientId, auto_sync_assets: true, updated_at: now });
      }
    }
  });
}

export async function runMsp360DeviceSync(
  tenant: string,
  options: {
    integrationId?: string;
    since?: Date;
    softwareLimit?: number;
    vocabulary?: Msp360VerifiedVocabulary | null;
    /** False for operators without account-wide access: they get the count, not host details. */
    includeUnattributedReport?: boolean;
  } = {},
): Promise<Msp360SyncResult> {
  const { knex, integration, settings, rmm, backup } = await buildMsp360Client(tenant);
  if (!integration.is_active) {
    throw new Msp360Error('rmm', 'configuration', 'Test the MSP360 connection before syncing devices.');
  }
  if (options.integrationId && options.integrationId !== integration.integration_id) {
    throw new Msp360Error('rmm', 'configuration', 'The MSP360 integration changed. Please retry the sync.');
  }
  const db = tenantDb(knex, tenant);
  // Scheduled runs must discover new companies even before the first client is mapped.
  const directory = options.since && settings.autoMapCompanies ? await backup.listCompanies() : undefined;
  if (directory) await storeMsp360Companies(knex, tenant, integration, directory, true);
  const mappings = await listMsp360MappedCompanies(db, integration.integration_id);
  const enabledMappings = mappings.filter(({ auto_sync_assets }) => auto_sync_assets === true);
  const result: Msp360SyncResult = {
    organizations: mappings.length, devicesProcessed: 0, created: 0, updated: 0, skipped: 0,
    failed: 0, softwareSynced: 0, softwareFailed: 0, unmapped: 0,
    unmappedHosts: [], unmappedReportTruncated: false, errors: [],
  };
  if (enabledMappings.length === 0) return result;

  // Every required read completes before the first asset or mapping write.
  const noReports: Msp360StatReport[] = [];
  const [hostStats, diskStats, companies, backupComputers] = await Promise.all([
    rmm ? rmm.listHostStats() : noReports,
    rmm ? rmm.listDiskStats() : noReports,
    directory ?? backup.listCompanies(),
    backup.listComputers(),
  ]);
  const hostByHid = new Map(hostStats.map((row) => [row.hid, row]));
  const diskByHid = new Map(diskStats.map((row) => [row.hid, row]));
  const backupByHid = new Map(backupComputers.map((computer) => [computer.hid, computer]));
  const attribution = resolveMsp360CompanyAttribution(companies, backupComputers);
  const mappedByCompany = new Map<string, Msp360BackupComputer[]>();
  for (const computer of backupComputers) {
    const resolution = attribution.get(computer.hid);
    if (!resolution || resolution.status !== 'resolved') continue;
    const rows = mappedByCompany.get(resolution.companyId) ?? [];
    rows.push(computer);
    mappedByCompany.set(resolution.companyId, rows);
  }
  const syncableCompanyIds = new Set(enabledMappings.map(({ external_organization_id }) => external_organization_id));
  // A computer becomes an asset when the RMM API reports it or MSP360 Backup is installed on it.
  const candidates = [
    ...hostStats.map((report) => ({ hid: report.hid, report })),
    ...backupComputers.filter((computer) => computer.backupInstalled === true && !hostByHid.has(computer.hid))
      .map((computer) => ({ hid: computer.hid, report: undefined })),
  ];
  const unresolvedHosts = candidates.filter(({ hid }) => {
    const resolution = attribution.get(hid);
    return !resolution || resolution.status !== 'resolved' || !syncableCompanyIds.has(resolution.companyId);
  });
  result.unmapped = unresolvedHosts.length;
  if (options.includeUnattributedReport !== false) {
    result.unmappedHosts = unresolvedHosts.slice(0, MSP360_UNMAPPED_REPORT_LIMIT).map(({ hid, report }): Msp360UnmappedHost => {
      const resolution = attribution.get(hid);
      const computer = backupByHid.get(hid);
      const identity = msp360HostDisplayIdentity(report);
      return {
        hid,
        name: identity.name ?? computer?.name ?? null,
        os: computer?.os ?? identity.os ?? null,
        available: computer?.remoteManagementAvailable ?? null,
        lastSeenAt: identity.seenAt ?? msp360Timestamp(computer?.lastActivity),
        reason: !resolution
          ? 'no_backup_record'
          : resolution.status !== 'resolved'
            ? 'unresolved_company'
            : 'client_not_enabled',
      };
    });
    result.unmappedReportTruncated = unresolvedHosts.length > result.unmappedHosts.length;
  }

  const state = await loadMsp360DeviceState(db);
  const assets = await loadMsp360Assets(db);
  const vocabulary = options.vocabulary === undefined ? MSP360_VERIFIED_VOCABULARY : options.vocabulary;
  const staged: Array<{ report: Msp360StatReport; mapping: Msp360CompanyMapping; assetId: string }> = [];
  for (const mapping of enabledMappings) {
    const computers = mappedByCompany.get(mapping.external_organization_id) ?? [];
    const companyHosts = computers.flatMap((computer) => {
      const report = hostByHid.get(computer.hid);
      const previous = state.get(computer.hid);
      const removedAssetId = !report && computer.backupInstalled === false && previous?.isBackupAgent
        ? previous.assetId : null;
      return report || computer.backupInstalled === true || removedAssetId ? [{ computer, report, removedAssetId }] : [];
    });
    if (!companyHosts.length) continue;
    try {
      const outcome = await knex.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:msp360:mapping:${mapping.mapping_id}`]);
        const scoped = tenantDb(trx, tenant);
        const current = await scoped.table('rmm_organization_mappings')
          .where({ integration_id: integration.integration_id, mapping_id: mapping.mapping_id }).forUpdate().first();
        if (!current?.client_id || current.client_id !== mapping.client_id || current.auto_sync_assets !== true) {
          throw new Msp360Error('rmm', 'configuration', 'An MSP360 company mapping changed during sync. Please retry.');
        }
        // A company is only written while the integration that queued it is still
        // the active one on the configuration it was read from.
        const active = await scoped.table('rmm_integrations')
          .where({ integration_id: integration.integration_id })
          .first('integration_id', 'is_active', trx.raw('updated_at::text AS configuration_version'));
        if (active?.integration_id !== integration.integration_id || active?.is_active !== true ||
          active?.configuration_version !== integration.configuration_version) {
          throw new Msp360Error('rmm', 'configuration', 'The MSP360 integration changed during sync. This company was rolled back.');
        }
        const written: Array<{ report: Msp360StatReport; assetId: string }> = [];
        let created = 0;
        let updated = 0;
        let skipped = 0;
        for (const { computer, report, removedAssetId } of companyHosts) {
          if (removedAssetId) {
            if (await retireMsp360Backup(scoped, mapping, removedAssetId, computer.hid)) updated += 1;
            else skipped += 1;
            continue;
          }
          const previous = state.get(computer.hid);
          const existing = ownMsp360Asset(assets.byHid.get(computer.hid), previous);
          const existingAssetType = existing?.asset_type;
          const snapshot = report
            ? mapMsp360Host(report, {
              integrationId: integration.integration_id,
              companyId: mapping.external_organization_id,
              vocabulary,
              includePatchCounts: settings.includePatchCounts,
              existingAssetType,
            })
            : mapMsp360BackupComputer(computer, {
              integrationId: integration.integration_id,
              companyId: mapping.external_organization_id,
              existingAssetType,
            });
          const diskUsage = mapMsp360DiskUsage(diskByHid.get(computer.hid) ?? null, vocabulary);
          if (diskUsage?.length) snapshot.extension = { ...snapshot.extension, diskUsage };
          const sourceTime = report?.time ?? computer.lastActivity ?? undefined;
          const syncHash = msp360SnapshotSyncHash(snapshot, sourceTime, mapping);
          snapshot.metadata = {
            syncHash,
            statTime: sourceTime ?? null,
            isBackupAgent: computer.backupInstalled ?? previous?.isBackupAgent ?? null,
            isRmmAgent: Boolean(report),
            vendorHid: computer.vendorHid,
            ...(previous?.softwareSyncedAt ? { softwareSyncedAt: previous.softwareSyncedAt } : {}),
          };
          if (shouldSkipMsp360Host({ sourceTime, snapshot, previous, syncHash, since: options.since })) {
            skipped += 1;
            const assetId = previous?.assetId ?? assets.byHid.get(computer.hid)?.asset_id;
            if (assetId) {
              await linkMsp360Backup(scoped, {
                assetId, hid: computer.hid, companyId: mapping.external_organization_id,
                backupInstalled: computer.backupInstalled, rmmReported: Boolean(report),
                current: assets.byHid.get(computer.hid), backupHolders: assets.backupHolders.get(computer.hid) ?? [],
              });
            }
            if (assetId && report) written.push({ report, assetId });
            continue;
          }
          if (existing) {
            snapshot.serialNumber ??= existing.serial_number;
            snapshot.location = existing.location;
            if (snapshot.assetType === 'unknown' && existing.asset_type) snapshot.assetType = existing.asset_type;
          }
          const ingested = await ingestNormalizedRmmDeviceSnapshot({
            tenant, knex: trx, resolvedClientId: mapping.client_id, snapshot, writeRmmLink: Boolean(report),
            backupHostname: computer.name, // The display name can fall back to the vendor HID.
          });
          if (ingested.action === 'failed') {
            throw new Msp360Error('rmm', 'request', 'An MSP360 computer could not be imported. This company was rolled back.');
          }
          if (ingested.action === 'created') created += 1;
          if (ingested.action === 'updated') updated += 1;
          const assetId = ingested.assetId ?? existing?.asset_id;
          if (assetId) {
            await linkMsp360Backup(scoped, {
              assetId, hid: computer.hid, companyId: mapping.external_organization_id,
              backupInstalled: computer.backupInstalled, rmmReported: Boolean(report),
              current: assets.byHid.get(computer.hid), backupHolders: assets.backupHolders.get(computer.hid) ?? [],
            });
          }
          if (assetId && report) written.push({ report, assetId });
        }
        await scoped.table('rmm_organization_mappings').where({ mapping_id: mapping.mapping_id })
          .update({ last_synced_at: trx.fn.now(), updated_at: trx.fn.now() });
        return { created, updated, skipped, written };
      });
      result.created += outcome.created;
      result.updated += outcome.updated;
      result.skipped += outcome.skipped;
      result.devicesProcessed += outcome.created + outcome.updated;
      staged.push(...outcome.written.map(({ report, assetId }) => ({ report, assetId, mapping })));
    } catch (error) {
      result.failed += companyHosts.length;
      result.errors.push(error instanceof Msp360Error ? error.message : 'An MSP360 company failed to sync.');
    }
  }

  if (rmm) {
    await syncMsp360SoftwareRotation({
      tenant, knex, settings, rmm, state, staged, limit: options.softwareLimit ?? settings.softwarePerRun, result,
    });
  }
  const incomplete = result.failed > 0 || result.softwareFailed > 0;
  await db.table('rmm_integrations')
    .where({ integration_id: integration.integration_id })
    .whereRaw('updated_at::text = ?', [integration.configuration_version])
    .update({
      last_sync_at: knex.fn.now(),
      sync_status: incomplete ? 'failed' : 'completed',
      sync_error: incomplete ? result.errors[0] ?? 'MSP360 software sync was incomplete.' : null,
    });
  return result;
}

export async function refreshMsp360Host(
  tenant: string,
  input: { mappingId: string; hid: string; assetId: string; clientId: string },
  vocabulary: Msp360VerifiedVocabulary | null = MSP360_VERIFIED_VOCABULARY,
): Promise<{ refreshed: boolean; softwareFailed: number }> {
  const { knex, integration, rmm, backup, settings } = await buildMsp360Client(tenant);
  if (!integration.is_active) {
    throw new Msp360Error('rmm', 'configuration', 'Test the MSP360 connection before refreshing an asset.');
  }
  const hid = normalizeMsp360Hid(input.hid);
  const db = tenantDb(knex, tenant);
  const mapping = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id, mapping_id: input.mappingId }).first();
  if (!mapping || mapping.client_id !== input.clientId || mapping.auto_sync_assets !== true) {
    throw new Msp360Error('rmm', 'configuration', 'The MSP360 company mapping changed. Reload the asset and retry.');
  }
  const [companies, computers] = await Promise.all([backup.listCompanies(), backup.listComputers()]);
  const computer = computers.find((candidate) => candidate.hid === hid);
  const resolved = resolveMsp360CompanyAttribution(companies, computers).get(hid);
  if (!computer || !resolved || resolved.status !== 'resolved' || resolved.companyId !== mapping.external_organization_id) {
    throw new Msp360Error('backup', 'invalid-response', 'This computer is no longer attributed to the mapped MSP360 company.');
  }
  const [hostReport, diskReport] = rmm
    ? await Promise.all([
      rmm.getStatForHid('host', computer.vendorHid),
      rmm.getStatForHid('hdd', computer.vendorHid),
    ])
    : [null, null];
  if (!hostReport && computer.backupInstalled !== true) {
    throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned no host details for this asset.');
  }
  const previous = (await loadMsp360DeviceState(db, hid)).get(hid);
  const assets = await loadMsp360Assets(db, hid);
  const current = assets.byHid.get(hid);
  const existing = ownMsp360Asset(current, previous);
  const snapshot = hostReport
    ? mapMsp360Host(hostReport, {
      integrationId: integration.integration_id,
      companyId: mapping.external_organization_id,
      vocabulary,
      includePatchCounts: settings.includePatchCounts,
      existingAssetType: existing?.asset_type,
    })
    : mapMsp360BackupComputer(computer, {
      integrationId: integration.integration_id,
      companyId: mapping.external_organization_id,
      existingAssetType: existing?.asset_type,
    });
  const diskUsage = mapMsp360DiskUsage(diskReport, vocabulary);
  if (diskUsage?.length) snapshot.extension = { ...snapshot.extension, diskUsage };
  if (existing) {
    snapshot.serialNumber ??= existing.serial_number;
    snapshot.location = existing.location;
    if (snapshot.assetType === 'unknown' && existing.asset_type) snapshot.assetType = existing.asset_type;
  }
  const sourceTime = hostReport?.time ?? computer.lastActivity ?? undefined;
  const syncHash = msp360SnapshotSyncHash(snapshot, sourceTime, mapping);
  snapshot.metadata = {
    syncHash,
    statTime: sourceTime ?? null,
    isBackupAgent: computer.backupInstalled ?? previous?.isBackupAgent ?? null,
    isRmmAgent: Boolean(hostReport),
    vendorHid: computer.vendorHid,
    ...(previous?.softwareSyncedAt ? { softwareSyncedAt: previous.softwareSyncedAt } : {}),
  };
  const outcome = await knex.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:msp360:mapping:${mapping.mapping_id}`]);
    const scoped = tenantDb(trx, tenant);
    const current = await scoped.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id, mapping_id: mapping.mapping_id }).forUpdate().first();
    if (!current || current.client_id !== input.clientId || current.auto_sync_assets !== true ||
      current.external_organization_id !== mapping.external_organization_id) {
      throw new Msp360Error('rmm', 'configuration', 'The MSP360 company mapping changed during refresh. Please retry.');
    }
    const active = await scoped.table('rmm_integrations')
      .where({ integration_id: integration.integration_id })
      .first('integration_id', 'is_active', trx.raw('updated_at::text AS configuration_version'));
    if (active?.integration_id !== integration.integration_id || active?.is_active !== true ||
      active?.configuration_version !== integration.configuration_version) {
      throw new Msp360Error('rmm', 'configuration', 'The MSP360 integration changed during refresh. Please retry.');
    }
    const ingested = await ingestNormalizedRmmDeviceSnapshot({
      tenant, knex: trx, resolvedClientId: input.clientId, snapshot, writeRmmLink: Boolean(hostReport),
      backupHostname: computer.name,
    });
    if (ingested.action === 'failed') {
      throw new Msp360Error('rmm', 'request', 'MSP360 could not refresh this asset. Please try again.');
    }
    await linkMsp360Backup(scoped, {
      assetId: ingested.assetId ?? input.assetId, hid, companyId: mapping.external_organization_id,
      backupInstalled: computer.backupInstalled, rmmReported: Boolean(hostReport),
      current, backupHolders: assets.backupHolders.get(hid) ?? [],
    });
    return ingested;
  });

  let softwareFailed = 0;
  const assetId = outcome.assetId ?? input.assetId;
  try {
    const softwareReport = rmm && hostReport ? await rmm.getStatForHid('software', computer.vendorHid) : null;
    if (softwareReport) {
      const software = mapMsp360Software(softwareReport).map((row) => ({
        name: String(row.name),
        version: typeof row.version === 'string' ? row.version : null,
        publisher: typeof row.vendor === 'string' ? row.vendor : null,
        installPath: typeof row.installPath === 'string' ? row.installPath : null,
      }));
      await knex.transaction(async (trx) => {
        const scoped = tenantDb(trx, tenant);
        await syncAssetSoftwareList(trx, tenant, assetId, software);
        const externalMapping = await scoped.table('tenant_external_entity_mappings').where({
          integration_type: MSP360_PROVIDER,
          alga_entity_type: 'asset',
          alga_entity_id: assetId,
          external_entity_id: hid,
        }).whereNull('deleted_at').first('id', 'metadata');
        if (!externalMapping) return;
        const metadata = externalMapping.metadata && typeof externalMapping.metadata === 'object'
          ? externalMapping.metadata as Record<string, unknown>
          : {};
        await scoped.table('tenant_external_entity_mappings').where({ id: externalMapping.id })
          .update({ metadata: { ...metadata, softwareSyncedAt: new Date().toISOString() }, updated_at: trx.fn.now() });
      });
    }
  } catch {
    softwareFailed = 1;
  }
  return { refreshed: outcome.action !== 'skipped', softwareFailed };
}

export function shouldSkipMsp360Host(input: {
  /** The RMM report time, or the Backup last activity for a computer without one. */
  sourceTime: string | null | undefined;
  snapshot: NormalizedRmmExternalDeviceSnapshot;
  previous: Msp360DeviceState | undefined;
  syncHash: string;
  since?: Date;
}): boolean {
  if (!input.since || !input.previous?.assetId || input.previous.syncHash !== input.syncHash) return false;
  // Console links depend on evidence that can change independently of the inventory report.
  const metadata = input.snapshot.metadata;
  if (metadata?.isBackupAgent !== input.previous.isBackupAgent ||
    metadata?.isRmmAgent !== input.previous.metadata.isRmmAgent ||
    metadata?.vendorHid !== input.previous.metadata.vendorHid) return false;
  const sourceTime = input.sourceTime ? Date.parse(input.sourceTime) : NaN;
  const previousTime = input.previous.statTime ? Date.parse(input.previous.statTime) : NaN;
  return Number.isFinite(sourceTime) && Number.isFinite(previousTime) &&
    sourceTime === previousTime && sourceTime < input.since.getTime();
}

export function msp360SnapshotSyncHash(
  snapshot: NormalizedRmmExternalDeviceSnapshot,
  statTime: string | undefined,
  mapping: Pick<Msp360CompanyMapping, 'client_id' | 'contact_assignment_mode'>,
): string {
  const stable = Object.fromEntries(
    Object.entries(snapshot).filter(([key]) => key !== 'metadata' && key !== 'lastSeenAt'),
  );
  return createHash('sha256')
    .update(JSON.stringify([stable, statTime ?? null, mapping.client_id, mapping.contact_assignment_mode]))
    .digest('hex')
    .slice(0, 32);
}

/** Without a host report, retire only the confirmed Backup evidence, never ingest an empty snapshot. */
async function retireMsp360Backup(
  db: ReturnType<typeof tenantDb>,
  mapping: Msp360CompanyMapping,
  assetId: string,
  hid: string,
): Promise<boolean> {
  const asset = await db.table('assets')
    .where({ asset_id: assetId, client_id: mapping.client_id }).forUpdate().first('asset_id');
  if (!asset) return false;
  const identity = await db.table('tenant_external_entity_mappings').where({
    integration_type: MSP360_PROVIDER, alga_entity_type: 'asset', alga_entity_id: assetId,
    external_entity_id: hid, external_realm_id: mapping.external_organization_id,
  }).whereNull('deleted_at').forUpdate().first('id', 'metadata');
  if (identity?.metadata?.isBackupAgent !== true) return false;
  await db.table('tenant_external_entity_mappings').where({ id: identity.id }).update({
    metadata: { ...identity.metadata, isBackupAgent: false },
  });
  await clearMsp360BackupLink(db, hid);
  return true;
}

async function loadMsp360DeviceState(
  db: ReturnType<typeof tenantDb>,
  externalEntityId?: string,
): Promise<Map<string, Msp360DeviceState>> {
  const rows: Array<{ alga_entity_id: string | null; external_entity_id: string; metadata: unknown }> = await db
    .table('tenant_external_entity_mappings')
    .where({
      integration_type: MSP360_PROVIDER,
      alga_entity_type: 'asset',
      ...(externalEntityId ? { external_entity_id: externalEntityId } : {}),
    })
    // An unlinked (tombstoned) identity is not a previous state; the shared pipeline re-links it.
    .whereNull('deleted_at')
    .select('alga_entity_id', 'external_entity_id', 'metadata');
  return new Map(rows.map((row) => {
    const metadata = row.metadata && typeof row.metadata === 'object'
      ? row.metadata as Record<string, unknown>
      : {};
    return [row.external_entity_id, {
      assetId: row.alga_entity_id ?? null,
      syncHash: typeof metadata.syncHash === 'string' ? metadata.syncHash : null,
      statTime: typeof metadata.statTime === 'string' ? metadata.statTime : null,
      softwareSyncedAt: typeof metadata.softwareSyncedAt === 'string' ? metadata.softwareSyncedAt : null,
      isBackupAgent: typeof metadata.isBackupAgent === 'boolean' ? metadata.isBackupAgent : null,
      metadata,
    }];
  }));
}

async function loadMsp360Assets(
  db: ReturnType<typeof tenantDb>,
  deviceId?: string,
): Promise<Msp360AssetLinks> {
  const columns = [
    'asset_id', 'rmm_provider', 'rmm_device_id', 'backup_provider', 'backup_device_id', 'backup_organization_id',
    'asset_type', 'serial_number', 'location',
  ];
  const byRmm: Msp360AssetRow[] = await db.table('assets')
    .where({ rmm_provider: MSP360_PROVIDER, ...(deviceId ? { rmm_device_id: deviceId } : {}) })
    .select(columns);
  const byBackup: Msp360AssetRow[] = await db.table('assets')
    .where({ backup_provider: MSP360_PROVIDER, ...(deviceId ? { backup_device_id: deviceId } : {}) })
    .select(columns);
  const backupHolders = new Map<string, Msp360AssetRow[]>();
  for (const row of byBackup) {
    const hid = String(row.backup_device_id);
    backupHolders.set(hid, [...(backupHolders.get(hid) ?? []), row]);
  }
  return {
    byHid: new Map([
      ...byBackup.map((row) => [String(row.backup_device_id), row] as const),
      ...byRmm.map((row) => [String(row.rmm_device_id), row] as const),
    ]),
    backupHolders,
  };
}

/**
 * The asset a snapshot may borrow serial, location and type from. An asset a Backup-only computer
 * was attached to belongs to someone else: borrowing its serial would let a hostname attach pass
 * itself off as a serial match once the RMM API reports the computer.
 */
function ownMsp360Asset(
  row: Msp360AssetRow | undefined,
  previous: Msp360DeviceState | undefined,
): Msp360AssetRow | undefined {
  return row && backupMatchOf(previous?.metadata) && previous?.assetId === row.asset_id ? undefined : row;
}

const MSP360_BACKUP_LINK_CLEARED = { backup_provider: null, backup_device_id: null, backup_organization_id: null };

/** Clears a computer's MSP360 Backup link from every asset, or from every asset but `exceptAssetId`. */
async function clearMsp360BackupLink(
  db: ReturnType<typeof tenantDb>, hid: string, exceptAssetId?: string,
): Promise<void> {
  const query = db.table('assets').where({ backup_provider: MSP360_PROVIDER, backup_device_id: hid });
  if (exceptAssetId) query.whereNot({ asset_id: exceptAssetId });
  await query.update(MSP360_BACKUP_LINK_CLEARED);
}

/**
 * The Backup leg, run after the shared pipeline has matched and written the asset. The pipeline
 * links the RMM agent through `rmm_*` only when the RMM API reported the computer; MSP360 Backup
 * is linked here through `backup_*`, on exactly one asset per computer. Confirmed Backup evidence
 * links `assetId` and clears the link from any other asset; inconclusive evidence keeps an
 * existing link but moves it to `assetId` when another asset holds it, such as after a released
 * Backup attach; removed Backup clears it everywhere. Only a change is written and only MSP360's
 * own values are ever cleared. An `rmm_*` link left by an earlier sync of a computer the RMM API
 * no longer reports is cleared as well.
 */
async function linkMsp360Backup(
  db: ReturnType<typeof tenantDb>,
  input: {
    assetId: string;
    hid: string;
    companyId: string;
    backupInstalled: boolean | null | undefined;
    rmmReported: boolean;
    current: Msp360AssetRow | undefined;
    backupHolders: Msp360AssetRow[];
  },
): Promise<void> {
  const { assetId, hid, backupHolders } = input;
  const current = input.current?.asset_id === assetId ? input.current : undefined;
  const held = backupHolders.find((row) => row.asset_id === assetId);
  const heldElsewhere = backupHolders.some((row) => row.asset_id !== assetId);
  if (input.backupInstalled === true || (input.backupInstalled == null && backupHolders.length > 0)) {
    if (heldElsewhere) await clearMsp360BackupLink(db, hid, assetId);
    if (held?.backup_organization_id !== input.companyId) {
      await db.table('assets').where({ asset_id: assetId }).update({
        backup_provider: MSP360_PROVIDER,
        backup_device_id: hid,
        backup_organization_id: input.companyId,
      });
    }
  } else if (input.backupInstalled === false && backupHolders.length > 0) {
    await clearMsp360BackupLink(db, hid);
  }
  if (!input.rmmReported && current?.rmm_provider === MSP360_PROVIDER) {
    await db.table('assets').where({ asset_id: assetId, rmm_provider: MSP360_PROVIDER })
      .update({ rmm_provider: null, rmm_device_id: null, rmm_organization_id: null });
  }
}

async function syncMsp360SoftwareRotation(input: {
  tenant: string;
  knex: Msp360TenantKnex;
  settings: Msp360Settings;
  rmm: Msp360RmmApiClient;
  state: Map<string, Msp360DeviceState>;
  staged: Array<{ report: Msp360StatReport; mapping: Msp360CompanyMapping; assetId: string }>;
  limit: number;
  result: Msp360SyncResult;
}): Promise<void> {
  const perRun = Math.min(input.settings.softwarePerRun, Math.max(0, Math.round(input.limit)));
  if (perRun === 0 || input.staged.length === 0) return;
  const candidates = [...input.staged].sort((left, right) => {
    const leftAt = input.state.get(left.report.hid)?.softwareSyncedAt ?? null;
    const rightAt = input.state.get(right.report.hid)?.softwareSyncedAt ?? null;
    if (leftAt === rightAt) return left.report.hid.localeCompare(right.report.hid);
    if (!leftAt) return -1;
    if (!rightAt) return 1;
    return leftAt.localeCompare(rightAt);
  }).slice(0, perRun);

  let softwareByHid: Map<string, Msp360StatReport>;
  try {
    softwareByHid = new Map((await input.rmm.listSoftwareStats()).map((report) => [report.hid, report]));
  } catch {
    input.result.softwareFailed += candidates.length;
    input.result.errors.push('MSP360 software inventory was incomplete; previous software lists were retained.');
    return;
  }

  for (const candidate of candidates) {
    const report = softwareByHid.get(candidate.report.hid);
    if (!report) {
      input.result.softwareFailed += 1;
      continue;
    }
    try {
      const software = mapMsp360Software(report).map((row) => ({
        name: String(row.name),
        version: typeof row.version === 'string' ? row.version : null,
        publisher: typeof row.vendor === 'string' ? row.vendor : null,
        installPath: typeof row.installPath === 'string' ? row.installPath : null,
      }));
      await input.knex.transaction(async (trx) => {
        const scoped = tenantDb(trx, input.tenant);
        await syncAssetSoftwareList(trx, input.tenant, candidate.assetId, software);
        const mapping = await scoped.table('tenant_external_entity_mappings').where({
          integration_type: MSP360_PROVIDER,
          alga_entity_type: 'asset',
          alga_entity_id: candidate.assetId,
          external_entity_id: candidate.report.hid,
        }).whereNull('deleted_at').first('id', 'metadata');
        if (!mapping) return;
        const metadata = mapping.metadata && typeof mapping.metadata === 'object'
          ? mapping.metadata as Record<string, unknown>
          : {};
        await scoped.table('tenant_external_entity_mappings').where({ id: mapping.id })
          .update({ metadata: { ...metadata, softwareSyncedAt: new Date().toISOString() }, updated_at: trx.fn.now() });
      });
      input.result.softwareSynced += 1;
    } catch {
      input.result.softwareFailed += 1;
      input.result.errors.push('MSP360 software inventory could not be updated for a computer; its previous list was retained.');
    }
  }
}
