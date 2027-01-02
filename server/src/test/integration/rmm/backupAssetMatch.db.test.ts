/**
 * Real PostgreSQL tests for matching a device known only to a backup agent to an
 * existing asset: client-scoped serial, asset tag and hostname keys, eligibility,
 * and the link-only attach the shared pipeline releases once an RMM agent reports
 * the device.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { getAdminConnection } from '@alga-psa/db/admin';
import { withTransaction } from '@alga-psa/db';
import { findBackupAssetMatch } from '@alga-psa/shared/rmm/backupAssetMatcher';
import { ingestNormalizedRmmDeviceSnapshot } from '@alga-psa/shared/rmm/sharedAssetIngestionService';
import type { NormalizedRmmExternalDeviceSnapshot } from '@alga-psa/shared/rmm/contracts';

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const PROVIDER = 'msp360';

let db: Knex;
let admin: Knex;
let clientA1: string;
let clientA2: string;
let clientB1: string;

async function insertAsset(args: {
  tenant?: string;
  clientId?: string;
  name: string;
  status?: string;
  serialNumber?: string;
  assetTag?: string;
  attributes?: Record<string, unknown>;
  rmmProvider?: string | null;
  rmmDeviceId?: string | null;
  backupProvider?: string | null;
  backupDeviceId?: string | null;
  systemInfo?: Record<string, unknown>;
}): Promise<string> {
  const assetId = randomUUID();
  const tenant = args.tenant ?? TENANT_A;
  const tag = args.assetTag ?? `BK-${assetId.slice(0, 8).toUpperCase()}`;
  await admin('assets').insert({
    tenant,
    asset_id: assetId,
    client_id: args.clientId ?? clientA1,
    asset_type: 'workstation',
    name: args.name,
    status: args.status ?? 'active',
    ownership: 'client',
    serial_number: args.serialNumber ?? '',
    asset_tag: tag,
    asset_tag_normalized: null,
    asset_tag_managed: false,
    asset_tag_legacy_exempt: false,
    location: '',
    attributes: args.attributes ? JSON.stringify(args.attributes) : null,
    rmm_provider: args.rmmProvider ?? null,
    rmm_device_id: args.rmmDeviceId ?? null,
    backup_provider: args.backupProvider ?? null,
    backup_device_id: args.backupDeviceId ?? null,
  });
  if (args.systemInfo) {
    await admin('workstation_assets').insert({ tenant, asset_id: assetId, system_info: JSON.stringify(args.systemInfo) });
  }
  return assetId;
}

async function insertMapping(assetId: string, externalId: string, deletedAt: Date | null = null) {
  await admin('tenant_external_entity_mappings').insert({
    tenant: TENANT_A,
    integration_type: PROVIDER,
    alga_entity_type: 'asset',
    alga_entity_id: assetId,
    external_entity_id: externalId,
    external_realm_id: 'company-1',
    deleted_at: deletedAt,
  });
}

function match(input: { clientId?: string; serialNumber?: string; assetTag?: string; hostname?: string }) {
  return withTransaction(admin, (trx) => findBackupAssetMatch(trx, {
    tenant: TENANT_A,
    clientId: input.clientId ?? clientA1,
    integrationType: PROVIDER,
    serialNumber: input.serialNumber,
    assetTag: input.assetTag,
    hostname: input.hostname,
    forUpdate: true,
  }));
}

function backupSnapshot(overrides: Partial<NormalizedRmmExternalDeviceSnapshot> = {}): NormalizedRmmExternalDeviceSnapshot {
  return {
    provider: PROVIDER,
    integrationId: randomUUID(),
    externalDeviceId: 'hid-1',
    externalScopeId: 'company-1',
    lifecycleState: 'active',
    assetType: 'workstation',
    displayName: 'hid-1',
    metadata: { isBackupAgent: true },
    ...overrides,
  };
}

async function assetRow(assetId: string) {
  return admin('assets').where({ tenant: TENANT_A, asset_id: assetId })
    .first('name', 'status', 'serial_number', 'rmm_provider', 'rmm_device_id', 'backup_provider');
}

async function mappings(externalId: string) {
  return admin('tenant_external_entity_mappings')
    .where({ tenant: TENANT_A, integration_type: PROVIDER, external_entity_id: externalId })
    .orderBy('created_at', 'asc')
    .select('alga_entity_id', 'deleted_at', 'sync_status', 'metadata');
}

beforeAll(async () => {
  db = await createTestDbConnection({ runSeeds: false });
  admin = await getAdminConnection();

  for (const [tenant, name, email] of [
    [TENANT_A, 'Backup Match Tenant A', 'backup-match-a@example.test'],
    [TENANT_B, 'Backup Match Tenant B', 'backup-match-b@example.test'],
  ] as const) {
    await admin('tenants').insert({ tenant, client_name: name, email, asset_tag_claims_required: false });
  }
  await admin('asset_statuses')
    .insert([
      { tenant: TENANT_A, slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0 },
      { tenant: TENANT_A, slug: 'inactive', label: 'Inactive', kind: 'undeployable', is_builtin: true, is_active: true, display_order: 1 },
      { tenant: TENANT_A, slug: 'retired', label: 'Retired', kind: 'archived', is_builtin: true, is_active: true, display_order: 2 },
      { tenant: TENANT_A, slug: 'disposed_custom', label: 'Disposed', kind: 'archived', is_builtin: false, is_active: true, display_order: 3 },
    ])
    .onConflict(['tenant', 'slug'])
    .ignore();
  await admin('next_number')
    .insert({ tenant: TENANT_A, entity_type: 'ASSET', prefix: 'AST-', last_number: 0, padding_length: 5 })
    .onConflict(['tenant', 'entity_type'])
    .ignore();

  const client = async (tenant: string, name: string) => {
    const [row] = await admin('clients').insert({ tenant, client_name: name }).returning('client_id');
    return String(row.client_id ?? row);
  };
  clientA1 = await client(TENANT_A, 'Mapped Client');
  clientA2 = await client(TENANT_A, 'Other Client');
  clientB1 = await client(TENANT_B, 'Other Tenant Client');
}, 300_000);

afterAll(async () => {
  await admin?.destroy();
  await db?.destroy();
});

beforeEach(async () => {
  await admin('tenant_external_entity_mappings').whereIn('tenant', [TENANT_A, TENANT_B]).delete();
  await admin('workstation_assets').whereIn('tenant', [TENANT_A, TENANT_B]).delete();
  await admin('assets')
    .whereIn('tenant', [TENANT_A, TENANT_B])
    .whereNotExists(function hasCustody() {
      this.select(admin.raw('1'))
        .from('asset_custody as ac')
        .whereRaw('ac.tenant = assets.tenant')
        .andWhereRaw('ac.asset_id = assets.asset_id');
    })
    .delete();
});

describe('findBackupAssetMatch against real PostgreSQL', () => {
  it('tries serial, then asset tag, then hostname across the name, attributes and system_info', async () => {
    const serialId = await insertAsset({ name: 'Serial PC', serialNumber: ' BK-SER-1 ' });
    const tagId = await insertAsset({ name: 'Tagged PC', assetTag: 'bk-tag-7' });
    const systemInfoId = await insertAsset({ name: 'Renamed', systemInfo: { hostname: 'PC-Host.' } });
    const attributeId = await insertAsset({ name: 'Inventory entry', attributes: { hostname: 'Attr-Host' } });
    const namedId = await insertAsset({ name: '  Reception   PC  ' });

    expect(await match({ serialNumber: 'bk-ser-1', hostname: 'reception pc' })).toEqual({
      outcome: 'matched', matchKey: 'serial', assetId: serialId, normalizedKey: 'bk-ser-1',
    });
    expect(await match({ serialNumber: 'To Be Filled By O.E.M.', assetTag: 'BK-TAG-7' })).toMatchObject({
      outcome: 'matched', matchKey: 'asset_tag', assetId: tagId,
    });
    expect(await match({ hostname: 'pc-host' })).toMatchObject({ outcome: 'matched', matchKey: 'hostname', assetId: systemInfoId });
    expect(await match({ hostname: 'ATTR-HOST' })).toMatchObject({ outcome: 'matched', assetId: attributeId });
    expect(await match({ hostname: 'Reception PC.' })).toMatchObject({ outcome: 'matched', assetId: namedId });
  });

  it('never leaves the mapped client or tenant', async () => {
    await insertAsset({ clientId: clientA2, name: 'Shared-Name', serialNumber: 'BK-CROSS' });
    await insertAsset({ tenant: TENANT_B, clientId: clientB1, name: 'Shared-Name', serialNumber: 'BK-CROSS' });

    expect(await match({ serialNumber: 'BK-CROSS', hostname: 'shared-name' })).toEqual({ outcome: 'none' });
    expect(await match({ clientId: '', hostname: 'shared-name' })).toEqual({ outcome: 'none' });
    expect(await match({ clientId: clientA2, hostname: 'shared-name' })).toMatchObject({ outcome: 'matched' });
  });

  it('skips retired, archived and already linked assets but keeps assets another RMM manages', async () => {
    await insertAsset({ name: 'retired-host', status: 'retired' });
    await insertAsset({ name: 'archived-host', status: 'disposed_custom' });
    await insertAsset({ name: 'backed-up-host', backupProvider: PROVIDER, backupDeviceId: 'hid-other' });
    await insertAsset({ name: 'own-rmm-host', rmmProvider: PROVIDER, rmmDeviceId: 'hid-rmm' });
    await insertMapping(await insertAsset({ name: 'mapped-host' }), 'hid-mapped');
    const tombstonedId = await insertAsset({ name: 'released-host' });
    await insertMapping(tombstonedId, 'hid-released', new Date());
    const ninjaId = await insertAsset({ name: 'ninja-host', rmmProvider: 'ninjaone', rmmDeviceId: 'n-1' });

    for (const hostname of ['retired-host', 'archived-host', 'backed-up-host', 'own-rmm-host', 'mapped-host']) {
      expect(await match({ hostname })).toEqual({ outcome: 'none' });
    }
    expect(await match({ hostname: 'released-host' })).toMatchObject({ outcome: 'matched', assetId: tombstonedId });
    expect(await match({ hostname: 'ninja-host' })).toMatchObject({ outcome: 'matched', assetId: ninjaId });
  });

  it('stops at an ambiguous key instead of falling back to the next one', async () => {
    const first = await insertAsset({ name: 'dup-host', serialNumber: 'BK-DUP' });
    const second = await insertAsset({ name: 'Other', serialNumber: 'bk-dup' });
    await insertAsset({ name: 'unique-host' });

    expect(await match({ serialNumber: 'BK-DUP', hostname: 'unique-host' })).toEqual({
      outcome: 'ambiguous', matchKey: 'serial', normalizedKey: 'bk-dup', candidateAssetIds: [first, second].sort(),
    });
    await insertAsset({ name: 'DUP-HOST' });
    expect(await match({ hostname: 'dup-host' })).toMatchObject({ outcome: 'ambiguous', matchKey: 'hostname' });
  });
});

describe('backup-only ingestion against real PostgreSQL', () => {
  it('attaches by link only, keeps the attach on replay, and releases it once the RMM API reports the device', async () => {
    const assetId = await insertAsset({
      name: 'Front Desk', serialNumber: 'NINJA-SN', rmmProvider: 'ninjaone', rmmDeviceId: 'n-1',
      systemInfo: { hostname: 'FRONTDESK' },
    });
    const before = await assetRow(assetId);
    const backupOnly = {
      tenant: TENANT_A, knex: db, resolvedClientId: clientA1, snapshot: backupSnapshot(),
      writeRmmLink: false, backupHostname: 'frontdesk',
    };

    for (let run = 0; run < 2; run++) {
      await expect(ingestNormalizedRmmDeviceSnapshot(backupOnly)).resolves.toMatchObject({ action: 'updated', assetId });
    }
    expect(await assetRow(assetId)).toEqual(before);
    expect(await mappings('hid-1')).toEqual([expect.objectContaining({
      alga_entity_id: assetId, deleted_at: null, metadata: expect.objectContaining({ backupMatch: 'hostname' }),
    })]);

    const reported = await ingestNormalizedRmmDeviceSnapshot({
      ...backupOnly, writeRmmLink: true, snapshot: backupSnapshot({ displayName: 'FRONTDESK', serialNumber: 'MSP-SN' }),
    });
    expect(reported.action).toBe('created');
    expect(reported.assetId).not.toBe(assetId);
    expect(await assetRow(assetId)).toEqual(before);
    expect(await assetRow(reported.assetId!)).toMatchObject({ rmm_provider: PROVIDER, rmm_device_id: 'hid-1' });
    const [released, current] = await mappings('hid-1');
    expect(released).toMatchObject({ alga_entity_id: assetId, sync_status: 'unlinked' });
    expect(released.deleted_at).not.toBeNull();
    expect(current).toMatchObject({ alga_entity_id: reported.assetId, deleted_at: null });
    expect(current.metadata.backupMatch).toBeUndefined();
  });

  it('releases an attach on a deleted device without retiring the asset', async () => {
    const assetId = await insertAsset({ name: 'Archive Server', serialNumber: 'ARCH-1' });
    const input = {
      tenant: TENANT_A, knex: db, resolvedClientId: clientA1, writeRmmLink: false,
      snapshot: backupSnapshot({ serialNumber: 'arch-1' }),
    };
    await expect(ingestNormalizedRmmDeviceSnapshot(input)).resolves.toMatchObject({ action: 'updated', assetId });
    expect((await mappings('hid-1'))[0].metadata.backupMatch).toBe('serial');

    await expect(ingestNormalizedRmmDeviceSnapshot({
      ...input, snapshot: backupSnapshot({ serialNumber: 'arch-1', lifecycleState: 'deleted' }),
    })).resolves.toMatchObject({ action: 'skipped' });
    expect(await assetRow(assetId)).toMatchObject({ status: 'active', name: 'Archive Server' });
    expect((await mappings('hid-1'))[0].deleted_at).not.toBeNull();
  });
});
