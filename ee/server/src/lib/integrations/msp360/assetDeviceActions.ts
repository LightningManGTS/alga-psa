import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type {
  RmmAssetDeviceActions, RmmAssetDeviceRef, RmmRemoteConnectionType,
} from '@alga-psa/integrations/lib/rmm/assetDeviceActions';
import { isSafeRemoteSessionUrl, orderRmmConnectionTypes, TIER_FEATURES } from '@alga-psa/types';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { MSP360_PROVIDER, Msp360Error, normalizeMsp360Hid } from './contracts';
import { buildMsp360Client, refreshMsp360Host } from './service';

/**
 * The asset as an MSP360 computer: linked through `rmm_*` when the RMM API reported it, or
 * through `backup_*` when only MSP360 Backup is installed on it.
 */
async function findMsp360Asset(db: ReturnType<typeof tenantDb>, ref: RmmAssetDeviceRef): Promise<{ client_id: string } | undefined> {
  return (await db.table('assets')
    .where({ asset_id: ref.assetId, rmm_provider: MSP360_PROVIDER, rmm_device_id: ref.deviceId })
    .first('client_id')) ??
    db.table('assets')
      .where({ asset_id: ref.assetId, backup_provider: MSP360_PROVIDER, backup_device_id: ref.deviceId })
      .first('client_id');
}

async function refresh(ref: RmmAssetDeviceRef): Promise<void> {
  await assertTenantTierAccess(ref.tenant, TIER_FEATURES.ADVANCED_ASSETS);
  const { knex, integration } = await buildMsp360Client(ref.tenant);
  const db = tenantDb(knex, ref.tenant);
  const asset = await findMsp360Asset(db, ref);
  const identity = await db.table('tenant_external_entity_mappings').where({
    integration_type: MSP360_PROVIDER,
    alga_entity_type: 'asset',
    alga_entity_id: ref.assetId,
    external_entity_id: normalizeMsp360Hid(ref.deviceId),
  }).whereNull('deleted_at').first('external_realm_id');
  if (!asset || !identity?.external_realm_id) {
    throw new Msp360Error('rmm', 'configuration', 'Re-sync this MSP360 asset before refreshing it.');
  }
  const mapping = await db.table('rmm_organization_mappings').where({
    integration_id: integration.integration_id,
    external_organization_id: identity.external_realm_id,
  }).first('mapping_id', 'client_id', 'auto_sync_assets');
  if (!mapping?.client_id || mapping.client_id !== asset.client_id || mapping.auto_sync_assets !== true) {
    throw new Msp360Error('rmm', 'configuration', 'The MSP360 company mapping no longer allows refresh for this asset.');
  }
  await refreshMsp360Host(ref.tenant, {
    mappingId: mapping.mapping_id,
    hid: ref.deviceId,
    assetId: ref.assetId,
    clientId: mapping.client_id,
  });
}

/**
 * Console pages, confirmed against the live console on 2026-12-30. The console
 * finds a computer only by its HID exactly as MSP360 published it, braces and
 * case included, so links use the published HID recorded at sync rather than the
 * normalized asset key. Each page is offered only when sync detected its agent:
 * the RMM page when the RMM API reported the computer, the Backup page when the
 * Backup listing showed MSP360 Backup installed.
 */
const MSP360_CONSOLE_ORIGIN = 'https://mspbackups.com';
const MSP360_CONSOLE_LINKS: Readonly<Record<string, { path: string; agent: 'isRmmAgent' | 'isBackupAgent' }>> = {
  console: { path: '/AP/RMM/Computers/{hid}?sidepanel=rmm&tab=general', agent: 'isRmmAgent' },
  backup_console: { path: '/AP/Backup/Computers/{hid}?sidepanel=backup&tab=backup-plans', agent: 'isBackupAgent' },
};

type Msp360DeviceRef = { metadata: Record<string, unknown> };

/** The asset must still be a mapped, sync-enabled MSP360 device on an active integration. */
async function resolveMsp360Device(ref: RmmAssetDeviceRef): Promise<Msp360DeviceRef | null> {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, ref.tenant);
  const integration = await db.table('rmm_integrations')
    .where({ provider: MSP360_PROVIDER }).first('integration_id', 'is_active');
  if (integration?.is_active !== true) return null;
  const asset = await findMsp360Asset(db, ref);
  const identity = await db.table('tenant_external_entity_mappings').where({
    integration_type: MSP360_PROVIDER,
    alga_entity_type: 'asset',
    alga_entity_id: ref.assetId,
    external_entity_id: normalizeMsp360Hid(ref.deviceId),
  }).whereNull('deleted_at').first('external_realm_id', 'metadata');
  if (!asset?.client_id || !identity?.external_realm_id) return null;
  const mapping = await db.table('rmm_organization_mappings').where({
    integration_id: integration.integration_id,
    external_organization_id: identity.external_realm_id,
  }).first('client_id', 'auto_sync_assets');
  if (!mapping?.client_id || mapping.client_id !== asset.client_id || mapping.auto_sync_assets !== true) return null;
  const metadata = identity.metadata && typeof identity.metadata === 'object'
    ? identity.metadata as Record<string, unknown>
    : {};
  return { metadata };
}

/** The console page for a detected agent on this computer, or null. */
function consoleUrl(ref: RmmAssetDeviceRef, metadata: Record<string, unknown>, connectionType: string): string | null {
  const link = Object.hasOwn(MSP360_CONSOLE_LINKS, connectionType) ? MSP360_CONSOLE_LINKS[connectionType] : null;
  const vendorHid = metadata.vendorHid;
  if (!link || metadata[link.agent] !== true || typeof vendorHid !== 'string') return null;
  try {
    if (normalizeMsp360Hid(vendorHid) !== normalizeMsp360Hid(ref.deviceId)) return null;
  } catch {
    return null;
  }
  const url = MSP360_CONSOLE_ORIGIN + link.path.replace('{hid}', encodeURIComponent(vendorHid.trim()));
  return isSafeRemoteSessionUrl(url) ? url : null;
}

export const msp360AssetDeviceActions: RmmAssetDeviceActions = {
  refresh,

  async reboot() {
    throw new Msp360Error('rmm', 'configuration', 'Reboot is not supported by the MSP360 RMM API.');
  },

  async remoteControlTypes(ref) {
    try {
      const device = await resolveMsp360Device(ref);
      if (!device) return [];
      const types = Object.keys(MSP360_CONSOLE_LINKS)
        .filter(type => consoleUrl(ref, device.metadata, type)) as RmmRemoteConnectionType[];
      return orderRmmConnectionTypes('msp360', types);
    } catch {
      return [];
    }
  },

  async remoteControlUrl(ref, connectionType) {
    if (!Object.hasOwn(MSP360_CONSOLE_LINKS, connectionType)) return null;
    // Re-resolve at launch: an unmapped or disabled device gets no URL even when
    // the UI still shows the entry from an earlier read.
    const device = await resolveMsp360Device(ref);
    return device ? consoleUrl(ref, device.metadata, connectionType) : null;
  },
};
