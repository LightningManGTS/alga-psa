import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type {
  RmmAssetDeviceActions, RmmAssetDeviceRef, RmmRemoteConnectionType,
} from '@alga-psa/integrations/lib/rmm/assetDeviceActions';
import { isSafeRemoteSessionUrl, orderRmmConnectionTypes, TIER_FEATURES } from '@alga-psa/types';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { MSP360_PROVIDER, Msp360Error, normalizeMsp360Hid } from './contracts';
import { buildMsp360Client, refreshMsp360Host } from './service';

async function refresh(ref: RmmAssetDeviceRef): Promise<void> {
  await assertTenantTierAccess(ref.tenant, TIER_FEATURES.ADVANCED_ASSETS);
  const { knex, integration } = await buildMsp360Client(ref.tenant);
  const db = tenantDb(knex, ref.tenant);
  const asset = await db.table('assets')
    .where({ asset_id: ref.assetId, rmm_provider: MSP360_PROVIDER, rmm_device_id: ref.deviceId })
    .first('client_id');
  const identity = await db.table('tenant_external_entity_mappings').where({
    integration_type: MSP360_PROVIDER,
    alga_entity_type: 'asset',
    alga_entity_id: ref.assetId,
    external_entity_id: normalizeMsp360Hid(ref.deviceId),
  }).first('external_realm_id');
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
 * Console deep-link templates. MSP360 publishes no launch API, so Alga builds the
 * URLs itself from templates confirmed against a live tenant. The map is empty
 * until an operator confirms each format, which keeps the provider advertising no
 * remote-access entry it cannot honour. A template may use `{hid}`, which is
 * replaced with the validated lowercase UUID; the vendor console expects the
 * surrounding braces, so a template writes them literally (`{hid}` inside `%7B`
 * and `%7D`, or as part of a path segment).
 */
export const MSP360_CONSOLE_TEMPLATES: Readonly<Record<string, string>> = {};

type Msp360DeviceRef = { metadata: Record<string, unknown> };

/** The asset must still be a mapped, sync-enabled MSP360 device on an active integration. */
async function resolveMsp360Device(ref: RmmAssetDeviceRef): Promise<Msp360DeviceRef | null> {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, ref.tenant);
  const integration = await db.table('rmm_integrations')
    .where({ provider: MSP360_PROVIDER }).first('integration_id', 'is_active');
  if (integration?.is_active !== true) return null;
  const asset = await db.table('assets')
    .where({ asset_id: ref.assetId, rmm_provider: MSP360_PROVIDER, rmm_device_id: ref.deviceId })
    .first('client_id');
  const identity = await db.table('tenant_external_entity_mappings').where({
    integration_type: MSP360_PROVIDER,
    alga_entity_type: 'asset',
    alga_entity_id: ref.assetId,
    external_entity_id: normalizeMsp360Hid(ref.deviceId),
  }).first('external_realm_id', 'metadata');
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

/** Only an https template without embedded credentials is an approved origin. */
function approvedTemplate(connectionType: string): string | null {
  const template = MSP360_CONSOLE_TEMPLATES[connectionType];
  if (!template) return null;
  try {
    const url = new URL(template);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
  } catch {
    return null;
  }
  return template;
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
      const types: RmmRemoteConnectionType[] = [];
      if (approvedTemplate('console')) types.push('console');
      // The Backup console link needs positive installation evidence, not the
      // absence of a counter-indication.
      if (approvedTemplate('backup_console') && device.metadata.isBackupAgent === true) types.push('backup_console');
      return orderRmmConnectionTypes('msp360', types);
    } catch {
      return [];
    }
  },

  async remoteControlUrl(ref, connectionType) {
    const template = approvedTemplate(connectionType);
    if (!template) return null;
    // Re-resolve at launch: an unmapped or disabled device gets no URL even when
    // the UI still shows the entry from an earlier read.
    const device = await resolveMsp360Device(ref);
    if (!device) return null;
    if (connectionType === 'backup_console' && device.metadata.isBackupAgent !== true) return null;
    const hid = normalizeMsp360Hid(ref.deviceId);
    const url = template.replaceAll('{hid}', hid);
    return isSafeRemoteSessionUrl(url) ? url : null;
  },
};
