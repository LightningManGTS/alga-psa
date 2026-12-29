import { tenantDb } from '@alga-psa/db';
import type { RmmAssetDeviceActions, RmmAssetDeviceRef } from '@alga-psa/integrations/lib/rmm/assetDeviceActions';
import { TIER_FEATURES } from '@alga-psa/types';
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

export const msp360AssetDeviceActions: RmmAssetDeviceActions = {
  refresh,

  async reboot() {
    throw new Msp360Error('rmm', 'configuration', 'Reboot is not supported by the MSP360 RMM API.');
  },

  async remoteControlTypes() {
    // The console URL templates have not been confirmed against a live tenant.
    return [];
  },

  async remoteControlUrl() {
    return null;
  },
};
