import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  queries: [] as Array<{ tenant: string; table: string; filters: Record<string, unknown>[]; patch?: any }>,
  integration: {} as any,
  mappings: [] as any[],
  clients: [] as Array<{ client_id: string; client_name: string; is_inactive: boolean }>,
  identities: [] as any[],
  assets: [] as any[],
  secrets: new Map<string, string>(),
  rmm: {} as any,
  backup: {} as any,
  rmmConstructor: vi.fn(),
  backupConstructor: vi.fn(),
  ingest: vi.fn(),
  syncSoftware: vi.fn(),
}));

vi.mock('@alga-psa/db', () => {
  const rowsFor = (table: string): any[] => ({
    rmm_integrations: [h.integration],
    rmm_organization_mappings: h.mappings,
    clients: h.clients,
    tenant_external_entity_mappings: h.identities,
    assets: h.assets,
  }[table] ?? []);
  const knex: any = {
    transaction: (fn: any) => fn(trx),
    fn: { now: () => 'now' },
    raw: vi.fn((sql: string) => sql),
  };
  const trx: any = { fn: knex.fn, raw: vi.fn() };
  const tenantDb = (_conn: unknown, tenant: string) => ({
    table: (table: string) => {
      const record = { tenant, table, filters: [] as Record<string, unknown>[], patch: undefined as any };
      h.queries.push(record);
      const notNull: string[] = [];
      const isNull: string[] = [];
      const excluded: Record<string, unknown>[] = [];
      const matches = () => rowsFor(table).filter((row) =>
        record.filters.every((filter) => Object.entries(filter).every(([key, value]) => row[key] === value)) &&
        excluded.every((filter) => !Object.entries(filter).every(([key, value]) => row[key] === value)) &&
        notNull.every((column) => row[column] != null) &&
        isNull.every((column) => row[column] == null));
      const query: any = {
        where: (filter: Record<string, unknown>) => { record.filters.push(filter); return query; },
        whereNot: (filter: Record<string, unknown>) => { excluded.push(filter); return query; },
        whereRaw: () => query,
        whereNotNull: (column: string) => { notNull.push(column); return query; },
        whereNull: (column: string) => { isNull.push(column); return query; },
        forUpdate: () => query,
        select: async () => matches().map((row) => ({ ...row })),
        first: async () => { const [row] = matches(); return row ? { ...row } : undefined; },
        update: async (patch: unknown) => {
          record.patch = patch;
          for (const row of matches()) Object.assign(row, patch);
          return matches().length || 1;
        },
        insert: (patch: unknown) => { record.patch = patch; return query; },
        onConflict: () => query,
        merge: (patch: unknown) => {
          record.patch = { insert: record.patch, merge: patch };
          return query;
        },
        returning: async () => {
          const { insert, merge } = record.patch;
          const prior = h.mappings.find(row => row.integration_id === insert.integration_id &&
            row.external_organization_id === insert.external_organization_id);
          if (prior) return [Object.assign(prior, merge)];
          const added = { ...insert, client_id: null, mapping_id: `new-${h.mappings.length}` };
          h.mappings.push(added);
          return [added];
        },
      };
      return query;
    },
  });
  return {
    createTenantKnex: async () => ({ knex }),
    tenantDb,
  };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: async (_tenant: string, name: string) => h.secrets.get(name) ?? null,
  }),
}));

vi.mock('../../../../lib/integrations/msp360/rmmApiClient', () => ({
  Msp360RmmApiClient: class {
    constructor(input: unknown) {
      h.rmmConstructor(input);
      return { ...h.rmm };
    }
  },
}));

vi.mock('../../../../lib/integrations/msp360/backupApiClient', () => ({
  Msp360BackupApiClient: class {
    constructor(input: unknown) {
      h.backupConstructor(input);
      return { ...h.backup };
    }
  },
}));

vi.mock('@alga-psa/shared/rmm/sharedAssetIngestionService', () => ({
  ingestNormalizedRmmDeviceSnapshot: h.ingest,
}));

vi.mock('@alga-psa/shared/rmm/softwareInventory', () => ({
  syncAssetSoftwareList: h.syncSoftware,
}));

import {
  buildMsp360Client,
  clearMsp360ClientCache,
  discoverMsp360Organizations,
  refreshMsp360Host,
  runMsp360DeviceSync,
} from '../../../../lib/integrations/msp360/service';
import {
  MSP360_BACKUP_AUTH_HEADER_SECRET,
  MSP360_BACKUP_PASSWORD_SECRET,
  MSP360_BACKUP_USERNAME_SECRET,
  MSP360_CONNECTION_VERSION_SECRET,
  MSP360_REQUESTS_PER_MINUTE_SECRET,
  MSP360_RMM_TOKEN_SECRET,
} from '../../../../lib/integrations/msp360/contracts';

const HID_A = '00000000-0000-4000-800a-000000000001';
const HID_B = '00000000-0000-4000-800a-000000000002';
const HID_C = '00000000-0000-4000-800a-000000000003';
const HID_D = '00000000-0000-4000-800a-000000000004';
const HID_E = '00000000-0000-4000-800a-000000000005';
const COMPANY_A = '00000000-0000-4000-8000-000000000001';
const COMPANY_B = '00000000-0000-4000-8000-000000000002';
const COMPANY_C = '00000000-0000-4000-8000-000000000003';
const host = (hid: string, computerName: string) => ({
  id: 1,
  time: '2026-12-01T00:00:00.000Z',
  hid,
  data: [{ computerName, osName: 'Windows 11', computerState: 1 }],
});

beforeEach(() => {
  vi.clearAllMocks();
  clearMsp360ClientCache();
  h.queries = [];
  h.clients = [];
  h.integration = {
    integration_id: 'integration-1',
    provider: 'msp360',
    is_active: true,
    settings: JSON.stringify({ msp360: { softwarePerRun: 1, connectionVersion: 'version-1' } }),
    configuration_version: '2026-12-01 09:00:00.123456+00',
  };
  h.mappings = [
    {
      mapping_id: 'mapping-a', integration_id: 'integration-1', external_organization_id: COMPANY_A,
      external_organization_name: 'Fixture A', client_id: 'client-a', auto_sync_assets: true,
      contact_assignment_mode: 'off',
    },
    {
      mapping_id: 'mapping-b', integration_id: 'integration-1', external_organization_id: COMPANY_B,
      external_organization_name: 'Fixture B', client_id: 'client-b', auto_sync_assets: false,
      contact_assignment_mode: 'off',
    },
  ];
  h.identities = [];
  h.assets = [];
  h.secrets = new Map([
    [MSP360_RMM_TOKEN_SECRET, 'synthetic-rmm-token'],
    [MSP360_BACKUP_USERNAME_SECRET, 'synthetic-backup-user'],
    [MSP360_BACKUP_PASSWORD_SECRET, 'synthetic-backup-password'],
    [MSP360_BACKUP_AUTH_HEADER_SECRET, 'Bearer'],
    [MSP360_REQUESTS_PER_MINUTE_SECRET, '42'],
    [MSP360_CONNECTION_VERSION_SECRET, 'version-1'],
  ]);
  h.rmm = {
    probe: vi.fn().mockResolvedValue(undefined),
    listHostStats: vi.fn().mockResolvedValue([host(HID_A, 'H01'), host(HID_B, 'H02')]),
    listDiskStats: vi.fn().mockResolvedValue([host(HID_A, 'H01'), host(HID_B, 'H02')]),
    listSoftwareStats: vi.fn().mockResolvedValue([
      { hid: HID_A, data: [{ name: 'Chrome', version: '1', vendor: 'Google' }] },
      { hid: HID_B, data: [{ name: 'Firefox', version: '2', vendor: 'Mozilla' }] },
    ]),
  };
  h.backup = {
    listCompanies: vi.fn().mockResolvedValue([
      { id: COMPANY_A, name: 'Fixture A' }, { id: COMPANY_B, name: 'Fixture B' },
    ]),
    listComputers: vi.fn().mockResolvedValue([
      { hid: HID_A, companyName: 'Fixture A' }, { hid: HID_B, companyName: 'Fixture B' },
    ]),
  };
  h.ingest.mockImplementation(async ({ snapshot }: any) => ({
    action: 'created',
    assetId: `asset-${snapshot.externalDeviceId}`,
  }));
  h.syncSoftware.mockResolvedValue(undefined);
});

describe('MSP360 service', () => {
  it('creates one shared client pair per tenant and rebuilds it when the connection changes', async () => {
    const first = await buildMsp360Client('tenant-a');
    const second = await buildMsp360Client('tenant-a');
    expect(second.rmm).toBe(first.rmm);
    expect(second.backup).toBe(first.backup);
    expect(h.rmmConstructor).toHaveBeenCalledTimes(1);
    expect(h.backupConstructor).toHaveBeenCalledTimes(1);
    expect(h.backupConstructor).toHaveBeenCalledWith({
      username: 'synthetic-backup-user',
      password: 'synthetic-backup-password',
      authHeader: 'Bearer',
      throttle: expect.anything(),
    });
    expect(h.rmmConstructor.mock.calls[0][0].throttle).toBe(h.backupConstructor.mock.calls[0][0].throttle);

    h.secrets.set(MSP360_BACKUP_PASSWORD_SECRET, 'rotated-backup-password');
    h.secrets.set(MSP360_CONNECTION_VERSION_SECRET, 'version-2');
    h.integration.settings = JSON.stringify({ msp360: { softwarePerRun: 1, connectionVersion: 'version-2' } });
    const rotated = await buildMsp360Client('tenant-a');
    expect(rotated.rmm).not.toBe(first.rmm);
    expect(rotated.backup).not.toBe(first.backup);
    expect(h.rmmConstructor).toHaveBeenCalledTimes(2);
  });

  it('stops an active integration after a credential change until it is tested again', async () => {
    h.secrets.set(MSP360_CONNECTION_VERSION_SECRET, 'version-2');
    await expect(buildMsp360Client('tenant-a')).rejects.toThrow('Test the MSP360 connection again');
    await expect(discoverMsp360Organizations('tenant-a')).rejects.toThrow('Test the MSP360 connection again');
    expect(h.rmmConstructor).not.toHaveBeenCalled();
    expect(h.backup.listCompanies).not.toHaveBeenCalled();
  });

  it('discovers companies with only the Backup credentials saved', async () => {
    h.secrets.delete(MSP360_RMM_TOKEN_SECRET);
    await expect(discoverMsp360Organizations('tenant-a')).resolves.toBe(2);
    expect(h.rmmConstructor).not.toHaveBeenCalled();
  });

  it('discovers companies without enabling sync or replacing existing mapping state', async () => {
    const count = await discoverMsp360Organizations('tenant-a', true);
    expect(count).toBe(2);
    expect(h.queries.some(query => query.table === 'clients')).toBe(false);
    const mappingWrites = h.queries.filter((query) => query.table === 'rmm_organization_mappings' && query.patch);
    expect(mappingWrites).toHaveLength(2);
    for (const query of mappingWrites) {
      expect(query.patch.insert).toMatchObject({ auto_sync_assets: false, auto_create_tickets: false });
      expect(query.patch.insert).not.toHaveProperty('client_id');
      expect(query.patch.merge).toHaveProperty('external_organization_name');
      expect(query.patch.merge).not.toHaveProperty('client_id');
      expect(query.patch.merge).not.toHaveProperty('auto_sync_assets');
    }
  });

  it('discovers and syncs new exact active matches in the same scheduled run without creating clients', async () => {
    h.integration.settings = { msp360: { connectionVersion: 'version-1', autoMapCompanies: true } };
    h.mappings = [];
    h.clients = [
      { client_id: 'match', client_name: 'FIXTURE a', is_inactive: false },
      { client_id: 'retired', client_name: 'Fixture A', is_inactive: true },
      { client_id: 'wrong', client_name: 'Fixture  B', is_inactive: false },
    ];
    const result = await runMsp360DeviceSync('tenant-a', { since: new Date() });
    expect(result.devicesProcessed).toBe(1);
    expect(h.backup.listCompanies).toHaveBeenCalledTimes(1);
    expect(h.mappings[0]).toMatchObject({ client_id: 'match', auto_sync_assets: true });
    expect(h.mappings[1]).toMatchObject({ client_id: null, auto_sync_assets: false });
    expect(h.ingest.mock.calls[0][0].resolvedClientId).toBe('match');
    expect(h.queries.some(query => query.table === 'clients' && query.patch)).toBe(false);
  });

  it('keeps ambiguous, inactive and manually cleared rows blank and never changes a paused mapping', async () => {
    h.integration.settings = { msp360: { connectionVersion: 'version-1', autoMapCompanies: true } };
    h.mappings[0].client_id = null;
    h.clients = [
      { client_id: 'a1', client_name: 'Fixture A', is_inactive: false },
      { client_id: 'a2', client_name: 'fixture A', is_inactive: false },
      { client_id: 'b', client_name: 'Fixture B', is_inactive: false },
    ];
    await discoverMsp360Organizations('tenant-a', true);
    expect(h.mappings[0].client_id).toBeNull();
    expect(h.mappings[1]).toMatchObject({ client_id: 'client-b', auto_sync_assets: false });
    h.clients[0].is_inactive = h.clients[1].is_inactive = true;
    await discoverMsp360Organizations('tenant-a', true);
    expect(h.mappings[0].client_id).toBeNull();
    h.clients[0].is_inactive = false;
    h.mappings[0].metadata = { manuallyUnmapped: true };
    await discoverMsp360Organizations('tenant-a', true);
    expect(h.mappings[0].client_id).toBeNull();
    h.mappings[0].metadata = {};
    await discoverMsp360Organizations('tenant-a', false);
    expect(h.mappings[0].client_id).toBeNull();
    await discoverMsp360Organizations('tenant-a', true);
    expect(h.mappings[0].client_id).toBe('a1');
  });

  it('does not read the fleet when every company is unmapped or paused, even on a schedule', async () => {
    h.mappings[0].client_id = null;
    const result = await runMsp360DeviceSync('tenant-a', { since: new Date() });
    expect(result.devicesProcessed).toBe(0);
    expect(h.backup.listCompanies).not.toHaveBeenCalled();
    expect(h.backup.listComputers).not.toHaveBeenCalled();
    expect(h.rmm.listHostStats).not.toHaveBeenCalled();
    expect(h.ingest).not.toHaveBeenCalled();
  });

  it('syncs only enabled, attributed companies and rotates software after a complete host walk', async () => {
    const result = await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    expect(result).toMatchObject({
      organizations: 2,
      devicesProcessed: 1,
      created: 1,
      failed: 0,
      unmapped: 1,
      softwareSynced: 1,
      softwareFailed: 0,
    });
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({
      externalDeviceId: HID_A,
      externalScopeId: COMPANY_A,
      displayName: 'H01',
    });
    expect(h.syncSoftware).toHaveBeenCalledWith(expect.anything(), 'tenant-a', 'asset-' + HID_A, [
      { name: 'Chrome', version: '1', publisher: 'Google', installPath: null },
    ]);
  });

  it('performs no writes if any required listing fails validation', async () => {
    h.backup.listComputers.mockRejectedValue(new Error('private vendor payload'));
    await expect(runMsp360DeviceSync('tenant-a')).rejects.toBeInstanceOf(Error);
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.syncSoftware).not.toHaveBeenCalled();
  });

  it('attributes by company id, falls back to a unique name, and reports the rest with reasons', async () => {
    h.rmm.listHostStats.mockResolvedValue([
      host(HID_A, 'H01'), host(HID_B, 'H02'),
      host(HID_C, 'H03'), host(HID_D, 'H04'), host(HID_E, 'H05'),
    ]);
    h.backup.listComputers.mockResolvedValue([
      { hid: HID_A, companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
      // No company id: the unique directory name still attributes the host.
      { hid: HID_E, companyId: null, companyName: 'Fixture A', backupInstalled: false },
      { hid: HID_B, companyId: COMPANY_B, companyName: 'Fixture B', backupInstalled: null, remoteManagementAvailable: false },
      { hid: HID_D, companyId: COMPANY_C, companyName: 'Gone', backupInstalled: true },
    ]);

    const result = await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    expect(result.created).toBe(2);
    expect(result.unmapped).toBe(3);
    expect(result.unmappedReportTruncated).toBe(false);
    expect(result.unmappedHosts).toEqual([
      expect.objectContaining({ hid: HID_B, name: 'H02', available: false, reason: 'client_not_enabled' }),
      expect.objectContaining({ hid: HID_C, name: 'H03', available: null, reason: 'no_backup_record' }),
      expect.objectContaining({ hid: HID_D, name: 'H04', reason: 'unresolved_company' }),
    ]);

    const details = await runMsp360DeviceSync('tenant-a', {
      integrationId: 'integration-1', includeUnattributedReport: false,
    });
    expect(details.unmapped).toBe(3);
    expect(details.unmappedHosts).toEqual([]);
  });

  it('stores Backup installation only when the Backup signals agree', async () => {
    const published = `{${HID_A.toUpperCase()}}`;
    h.backup.listComputers.mockResolvedValue([
      { hid: HID_A, vendorHid: published, companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
      { hid: HID_B, companyId: COMPANY_B, companyName: 'Fixture B', backupInstalled: null },
    ]);
    await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    const snapshot = h.ingest.mock.calls[0][0].snapshot;
    expect(snapshot.metadata.isBackupAgent).toBe(true);
    // The console opens a computer only by the HID exactly as MSP360 published it.
    expect(snapshot.metadata.vendorHid).toBe(published);
    expect(snapshot.metadata.softwareSyncedAt ?? null).toBeNull();
  });

  it('rechecks console evidence on scheduled sync even when the RMM report has not changed', async () => {
    const computer = { hid: HID_A, vendorHid: HID_A, companyId: COMPANY_A, backupInstalled: true };
    h.backup.listComputers.mockResolvedValue([computer]);
    const schedule = { since: new Date('2026-12-02T00:00:00Z'), softwareLimit: 0 };
    await runMsp360DeviceSync('tenant-a', schedule);
    h.identities = [{
      integration_type: 'msp360', alga_entity_type: 'asset', alga_entity_id: `asset-${HID_A}`,
      external_entity_id: HID_A, metadata: h.ingest.mock.calls[0][0].snapshot.metadata,
    }];

    h.backup.listComputers.mockResolvedValue([{ ...computer, backupInstalled: null }]);
    expect(await runMsp360DeviceSync('tenant-a', schedule)).toMatchObject({ skipped: 1, failed: 0 });
    expect(h.ingest).toHaveBeenCalledTimes(1);

    h.backup.listComputers.mockResolvedValue([{ ...computer, backupInstalled: false }]);
    expect(await runMsp360DeviceSync('tenant-a', schedule)).toMatchObject({ skipped: 0, failed: 0 });
    expect(h.ingest.mock.calls[1][0].snapshot.metadata).toMatchObject({ isBackupAgent: false, isRmmAgent: true });
    h.identities[0].metadata = h.ingest.mock.calls[1][0].snapshot.metadata;

    const vendorHid = `{${HID_A.toUpperCase()}}`;
    h.backup.listComputers.mockResolvedValue([{ ...computer, backupInstalled: false, vendorHid }]);
    await runMsp360DeviceSync('tenant-a', schedule);
    expect(h.ingest.mock.calls[2][0].snapshot.metadata.vendorHid).toBe(vendorHid);
  });

  it('re-ingests an unchanged computer whose mapping was unlinked instead of skipping it', async () => {
    h.backup.listComputers.mockResolvedValue([{ hid: HID_A, vendorHid: HID_A, companyId: COMPANY_A, backupInstalled: true }]);
    const schedule = { since: new Date('2026-12-02T00:00:00Z'), softwareLimit: 0 };
    await runMsp360DeviceSync('tenant-a', schedule);
    h.identities = [{
      integration_type: 'msp360', alga_entity_type: 'asset', alga_entity_id: `asset-${HID_A}`,
      external_entity_id: HID_A, metadata: h.ingest.mock.calls[0][0].snapshot.metadata,
    }];
    expect(await runMsp360DeviceSync('tenant-a', schedule)).toMatchObject({ skipped: 1, failed: 0 });
    expect(h.ingest).toHaveBeenCalledTimes(1);

    h.identities[0].deleted_at = '2027-01-01T00:00:00Z';
    expect(await runMsp360DeviceSync('tenant-a', schedule)).toMatchObject({ skipped: 0, failed: 0 });
    expect(h.ingest).toHaveBeenCalledTimes(2);
  });

  it('retires only confirmed Backup evidence without an RMM report and reuses the mapping on reinstall', async () => {
    h.secrets.delete(MSP360_RMM_TOKEN_SECRET);
    h.identities = [HID_A, HID_B, HID_C, HID_D].map(hid => ({
      id: `mapping-${hid}`, integration_type: 'msp360', alga_entity_type: 'asset',
      alga_entity_id: `asset-${hid}`, external_entity_id: hid, external_realm_id: COMPANY_A,
      metadata: { isBackupAgent: true, isRmmAgent: false, vendorHid: hid, backupMatch: 'hostname' },
    }));
    h.assets = h.identities.map(({ alga_entity_id, external_entity_id }) => ({
      asset_id: alga_entity_id, client_id: 'client-a', name: 'Existing inventory',
      rmm_provider: 'ninjaone', rmm_device_id: '42',
      backup_provider: 'msp360', backup_device_id: external_entity_id, backup_organization_id: COMPANY_A,
    }));
    h.assets[3].client_id = 'client-b';
    const removed = { hid: HID_A, vendorHid: HID_A, companyId: COMPANY_A, backupInstalled: false };
    h.backup.listComputers.mockResolvedValue([
      removed,
      { ...removed, hid: HID_B, vendorHid: HID_B, backupInstalled: null },
      { ...removed, hid: HID_D, vendorHid: HID_D },
      { ...removed, hid: HID_E, vendorHid: HID_E },
    ]);

    expect(await runMsp360DeviceSync('tenant-a')).toMatchObject({ created: 0, updated: 1, failed: 0 });
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.identities.map(identity => identity.metadata.isBackupAgent)).toEqual([false, true, true, true]);
    expect(h.identities[0].metadata).toMatchObject({ isRmmAgent: false, backupMatch: 'hostname', vendorHid: HID_A });
    expect(h.assets[0]).toMatchObject({
      name: 'Existing inventory', rmm_provider: 'ninjaone', rmm_device_id: '42',
      backup_provider: null, backup_device_id: null, backup_organization_id: null,
    });
    expect(h.assets.slice(1).map(asset => asset.backup_device_id)).toEqual([HID_B, HID_C, HID_D]);
    expect(await runMsp360DeviceSync('tenant-a')).toMatchObject({ updated: 0, failed: 0 });

    h.backup.listComputers.mockResolvedValue([{ ...removed, backupInstalled: true }]);
    h.ingest.mockResolvedValueOnce({ action: 'updated', assetId: `asset-${HID_A}` });
    await runMsp360DeviceSync('tenant-a');
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls[0][0]).toMatchObject({ writeRmmLink: false });
    expect(h.assets[0]).toMatchObject({ backup_device_id: HID_A, rmm_provider: 'ninjaone', rmm_device_id: '42' });
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({
      externalDeviceId: HID_A, metadata: { isBackupAgent: true },
    });
  });

  it('syncs computers with MSP360 Backup from the Backup listing when no RMM token is saved', async () => {
    h.secrets.delete(MSP360_RMM_TOKEN_SECRET);
    const published = `{${HID_A.toUpperCase()}}`;
    h.backup.listComputers.mockResolvedValue([
      {
        hid: HID_A, vendorHid: published, name: 'H01', os: 'windows', companyId: COMPANY_A,
        companyName: 'Fixture A', backupInstalled: true, lastActivity: '2026-12-01T00:00:00',
      },
      // RMM only: without the token nothing reports it.
      { hid: HID_C, vendorHid: HID_C, name: 'H03', companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: false },
      { hid: HID_B, vendorHid: HID_B, name: 'H02', companyId: COMPANY_B, companyName: 'Fixture B', backupInstalled: true },
    ]);

    const result = await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    expect(h.rmmConstructor).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: 1, failed: 0, softwareSynced: 0, softwareFailed: 0, unmapped: 1 });
    expect(result.unmappedHosts).toEqual([expect.objectContaining({ hid: HID_B, name: 'H02', reason: 'client_not_enabled' })]);
    expect(h.ingest).toHaveBeenCalledTimes(1);
    const { snapshot } = h.ingest.mock.calls[0][0];
    expect(snapshot).toMatchObject({
      externalDeviceId: HID_A, displayName: 'H01', assetType: 'unknown', extension: { osType: 'windows' },
      metadata: { isBackupAgent: true, isRmmAgent: false, vendorHid: published, statTime: '2026-12-01T00:00:00' },
    });
    // The Backup listing's last activity carries no offset, so it is not shown as an instant.
    expect(snapshot.lastSeenAt).toBeUndefined();
    expect(h.syncSoftware).not.toHaveBeenCalled();
  });

  it('imports a Backup-only computer alongside RMM hosts and marks which agents were detected', async () => {
    h.rmm.listHostStats.mockResolvedValue([host(HID_A, 'H01')]);
    h.backup.listComputers.mockResolvedValue([
      { hid: HID_A, vendorHid: HID_A, companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
      { hid: HID_C, vendorHid: HID_C, name: 'H03', companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
    ]);

    const result = await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    expect(result).toMatchObject({ created: 2, softwareSynced: 1, softwareFailed: 0 });
    const metadata = Object.fromEntries(h.ingest.mock.calls.map(([{ snapshot }]: any) =>
      [snapshot.externalDeviceId, snapshot.metadata]));
    expect(metadata[HID_A]).toMatchObject({ isRmmAgent: true, isBackupAgent: true });
    expect(metadata[HID_C]).toMatchObject({ isRmmAgent: false, isBackupAgent: true });
    expect(h.syncSoftware).toHaveBeenCalledWith(expect.anything(), 'tenant-a', 'asset-' + HID_A, expect.any(Array));
  });

  it('hands Backup-only computers to the shared client-scoped matcher by their computer name', async () => {
    h.rmm.listHostStats.mockResolvedValue([host(HID_A, 'H01')]);
    h.backup.listComputers.mockResolvedValue([
      { hid: HID_A, vendorHid: HID_A, name: 'H01', companyId: COMPANY_A, backupInstalled: true },
      { hid: HID_C, vendorHid: HID_C, name: 'H03', companyId: COMPANY_A, backupInstalled: true },
      // Without a name the display name falls back to the HID, which is never a hostname.
      { hid: HID_E, vendorHid: HID_E, companyId: COMPANY_A, backupInstalled: true },
    ]);
    expect(await runMsp360DeviceSync('tenant-a')).toMatchObject({ created: 3, failed: 0 });
    expect(h.ingest.mock.calls.map(([input]) => [input.snapshot.externalDeviceId, input.writeRmmLink, input.backupHostname]))
      .toEqual([[HID_A, true, 'H01'], [HID_C, false, 'H03'], [HID_E, false, undefined]]);
    expect(h.ingest.mock.calls[2][0].snapshot.displayName).toBe(HID_E);
    for (const [input] of h.ingest.mock.calls) expect(input).not.toHaveProperty('matchedBackupAssetId');
  });

  it('moves the Backup link to the RMM-reported asset once a Backup-only attach is released', async () => {
    h.rmm.listHostStats.mockResolvedValue([host(HID_C, 'H03')]);
    h.backup.listComputers.mockResolvedValue([
      { hid: HID_C, vendorHid: HID_C, name: 'H03', companyId: COMPANY_A, backupInstalled: null },
    ]);
    h.identities = [{
      id: 'mapping-c', integration_type: 'msp360', alga_entity_type: 'asset', alga_entity_id: 'ninja-pc',
      external_entity_id: HID_C, external_realm_id: COMPANY_A,
      metadata: { isBackupAgent: true, isRmmAgent: false, vendorHid: HID_C, backupMatch: 'hostname', syncHash: 'old' },
    }];
    h.assets = [{
      asset_id: 'ninja-pc', client_id: 'client-a', name: 'Front desk', asset_type: 'workstation',
      serial_number: 'SN-NINJA', location: 'Office', rmm_provider: 'ninjaone', rmm_device_id: '42',
      backup_provider: 'msp360', backup_device_id: HID_C, backup_organization_id: COMPANY_A,
    }];
    h.ingest.mockImplementationOnce(async () => {
      h.assets.push({ asset_id: `asset-${HID_C}`, client_id: 'client-a', rmm_provider: 'msp360', rmm_device_id: HID_C });
      return { action: 'created', assetId: `asset-${HID_C}` };
    });

    expect(await runMsp360DeviceSync('tenant-a')).toMatchObject({ created: 1, failed: 0 });
    const [[input]] = h.ingest.mock.calls;
    expect(input).toMatchObject({ writeRmmLink: true, backupHostname: 'H03' });
    // The attached asset's serial would turn a hostname attach into a strong-key match.
    expect(input.snapshot.serialNumber).toBeUndefined();
    expect(input.snapshot.location).toBeUndefined();
    expect(h.assets[0]).toMatchObject({
      name: 'Front desk', serial_number: 'SN-NINJA', rmm_provider: 'ninjaone', rmm_device_id: '42',
      backup_provider: null, backup_device_id: null, backup_organization_id: null,
    });
    expect(h.assets[1]).toMatchObject({
      rmm_provider: 'msp360', backup_provider: 'msp360', backup_device_id: HID_C, backup_organization_id: COMPANY_A,
    });
  });
  it('leaves the RMM link to RMM-reported computers and links MSP360 Backup through backup_*', async () => {
    h.rmm.listHostStats.mockResolvedValue([host(HID_A, 'H01')]);
    h.backup.listComputers.mockResolvedValue([
      { hid: HID_A, vendorHid: HID_A, companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
      { hid: HID_C, vendorHid: HID_C, name: 'H03', companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
    ]);

    await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    const writeRmmLink = Object.fromEntries(h.ingest.mock.calls.map(([input]: any) =>
      [input.snapshot.externalDeviceId, input.writeRmmLink]));
    expect(writeRmmLink).toEqual({ [HID_A]: true, [HID_C]: false });
    const backupLinks = h.queries.filter((query) => query.table === 'assets' && query.patch?.backup_provider);
    expect(backupLinks.map(({ filters, patch }) => ({ filters, patch }))).toEqual([
      { filters: [{ asset_id: `asset-${HID_A}` }], patch: { backup_provider: 'msp360', backup_device_id: HID_A, backup_organization_id: COMPANY_A } },
      { filters: [{ asset_id: `asset-${HID_C}` }], patch: { backup_provider: 'msp360', backup_device_id: HID_C, backup_organization_id: COMPANY_A } },
    ]);
  });

  it('clears only MSP360 links whose agent is gone, and rewrites nothing that is unchanged', async () => {
    const linked = (assetId: string, hid: string, rmm: boolean) => ({
      asset_id: assetId, asset_type: 'workstation', serial_number: null, location: '',
      rmm_provider: rmm ? 'msp360' : null, rmm_device_id: rmm ? hid : null, rmm_organization_id: rmm ? COMPANY_A : null,
      backup_provider: 'msp360', backup_device_id: hid, backup_organization_id: COMPANY_A,
    });
    h.assets = [linked('asset-rmm-gone', HID_C, true), linked('asset-backup-gone', HID_A, false), linked('asset-same', HID_E, false)];
    h.ingest.mockImplementation(async ({ snapshot }: any) => ({
      action: 'updated',
      assetId: h.assets.find((row) => row.backup_device_id === snapshot.externalDeviceId)?.asset_id,
    }));
    h.rmm.listHostStats.mockResolvedValue([host(HID_A, 'H01')]);
    h.backup.listComputers.mockResolvedValue([
      // The RMM agent was installed and Backup removed.
      { hid: HID_A, vendorHid: HID_A, companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: false },
      // The RMM agent was removed; Backup stays.
      { hid: HID_C, vendorHid: HID_C, companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
      { hid: HID_E, vendorHid: HID_E, companyId: COMPANY_A, companyName: 'Fixture A', backupInstalled: true },
    ]);

    await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    const byId = Object.fromEntries(h.assets.map((row) => [row.asset_id, row]));
    expect(byId['asset-rmm-gone']).toMatchObject({
      rmm_provider: null, rmm_device_id: null, rmm_organization_id: null, backup_provider: 'msp360', backup_device_id: HID_C,
    });
    expect(byId['asset-backup-gone']).toMatchObject({ backup_provider: null, backup_device_id: null, backup_organization_id: null });
    const assetWrites = h.queries.filter((query) => query.table === 'assets' && query.patch);
    expect(assetWrites.every(({ filters }) => filters.some((filter) =>
      filter.rmm_provider === 'msp360' || filter.backup_provider === 'msp360'))).toBe(true);
    expect(assetWrites.some(({ filters }) => filters.some((filter) => filter.asset_id === 'asset-same'))).toBe(false);
  });

  it('refreshes a Backup-only computer, and refuses a computer neither API can describe', async () => {
    h.secrets.delete(MSP360_RMM_TOKEN_SECRET);
    const computer = {
      hid: HID_A, vendorHid: HID_A, name: 'H01', os: 'linux', companyId: COMPANY_A,
      companyName: 'Fixture A', backupInstalled: true,
    };
    h.backup.listComputers.mockResolvedValue([computer]);
    const input = { mappingId: 'mapping-a', hid: HID_A, assetId: 'asset-a', clientId: 'client-a' };

    await expect(refreshMsp360Host('tenant-a', input)).resolves.toEqual({ refreshed: true, softwareFailed: 0 });
    expect(h.rmmConstructor).not.toHaveBeenCalled();
    expect(h.ingest.mock.calls[0][0]).toMatchObject({ writeRmmLink: false });
    expect(h.queries.find((query) => query.table === 'assets' && query.patch?.backup_provider)).toMatchObject({
      filters: [{ asset_id: 'asset-' + HID_A }],
      patch: { backup_provider: 'msp360', backup_device_id: HID_A, backup_organization_id: COMPANY_A },
    });
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({
      displayName: 'H01', extension: { osType: 'linux' }, metadata: { isRmmAgent: false, isBackupAgent: true },
    });
    expect(h.syncSoftware).not.toHaveBeenCalled();

    h.backup.listComputers.mockResolvedValue([{ ...computer, backupInstalled: false }]);
    await expect(refreshMsp360Host('tenant-a', input)).rejects.toThrow('MSP360 returned no host details for this asset.');
  });

  it('rolls a later company back when the integration stops being active mid-run', async () => {
    h.mappings[1].auto_sync_assets = true;
    h.ingest.mockImplementation(async ({ snapshot }: any) => {
      h.integration.is_active = false;
      return { action: 'created', assetId: `asset-${snapshot.externalDeviceId}` };
    });

    const result = await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    expect(result.created).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors).toContain('The MSP360 integration changed during sync. This company was rolled back.');
    const syncStamps = h.queries.filter(query =>
      query.table === 'rmm_organization_mappings' && query.patch?.last_synced_at);
    expect(syncStamps).toHaveLength(1);
    const status = h.queries.find(query => query.table === 'rmm_integrations' && query.patch?.sync_status);
    expect(status?.patch).toMatchObject({ sync_status: 'failed', sync_error: result.errors[0] });
  });

  it('rolls a later company back when the configuration changes mid-run', async () => {
    h.mappings[1].auto_sync_assets = true;
    h.ingest.mockImplementation(async ({ snapshot }: any) => {
      h.integration.configuration_version = '2026-12-02 10:00:00.000000+00';
      return { action: 'created', assetId: `asset-${snapshot.externalDeviceId}` };
    });

    const result = await runMsp360DeviceSync('tenant-a', { integrationId: 'integration-1' });
    expect(result.created).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors).toContain('The MSP360 integration changed during sync. This company was rolled back.');
  });

});
