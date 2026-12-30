'use server';

/**
 * Remote access for the asset page, extended to the console of a backup agent on an asset no RMM manages.
 * An asset with an RMM link is answered by the RMM actions unchanged, so their checks stay the only ones on
 * that path. A backup-only asset is answered here behind the same gates: coarse asset permissions, the seat
 * authority's `remote_access` closure, the record-level read and update decision, and `rmm:execute_command`,
 * since a backup console can run restores on the device.
 */

import { withAuth, hasPermission, getApiKeyUserOverride } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  createAssetReadContext,
  isAssetActionAllowed,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import {
  resolveRmmAssetDeviceActions,
  type RmmAssetDeviceActions,
  type RmmAssetDeviceRef,
  type RmmRemoteConnectionType,
} from '../../lib/rmm/assetDeviceActions';
import { isSafeRemoteSessionUrl, parseRmmConnectionType } from '../../lib/rmm/connectionTypes';
import { isOperationClosed, OPERATION_CLOSED_MESSAGE, requireAssetPermission } from '../../lib/rmm/assetRmmApi';
import { getAssetRemoteControlTypes, getAssetRemoteControlUrl } from './assetRmmActions';

type RemoteAccessAssetRow = {
  client_id: string | null;
  name: string;
  rmm_provider: string | null;
  rmm_device_id: string | null;
  backup_provider: string | null;
  backup_device_id: string | null;
};

type BackupDevice = { provider: string; ref: RmmAssetDeviceRef; actions: RmmAssetDeviceActions };

/**
 * The backup agent's device when the asset has a backup link and no RMM link; null hands the asset to the RMM
 * actions (an RMM link, no backup link, or no such asset). The links are read before the record decision only to
 * choose the path: both paths answer an asset the user may not read or update as missing.
 */
async function resolveBackupOnlyDevice(user: AssetAuthUser, tenant: string, assetId: string): Promise<BackupDevice | null> {
  const { knex } = await createTenantKnex();
  const asset = await withTransaction(knex, async (trx) => {
    const row = await tenantDb(trx, tenant)
      .table('assets')
      .where({ asset_id: assetId })
      .first(['client_id', 'name', 'rmm_provider', 'rmm_device_id', 'backup_provider', 'backup_device_id']) as RemoteAccessAssetRow | undefined;
    if (!row || (row.rmm_provider && row.rmm_device_id) || !row.backup_provider || !row.backup_device_id) return null;
    // Bundles assigned to an API key take part in the decision: the request-scoped identity carries the key id.
    const apiKeyId = (getApiKeyUserOverride() as AssetAuthUser | undefined)?.apiKeyId ?? user.apiKeyId;
    const context = await createAssetReadContext(trx, tenant, { ...user, apiKeyId });
    const record = { asset_id: assetId, client_id: row.client_id };
    if (!(await isAssetActionAllowed(trx, tenant, context, record, 'read'))
      || !(await isAssetActionAllowed(trx, tenant, context, record, 'update'))) {
      throw new Error('Asset not found');
    }
    if (!(await hasPermission(user as any, 'rmm', 'execute_command', trx))) {
      throw new Error('Permission denied: Cannot execute RMM commands');
    }
    return row;
  });
  if (!asset?.backup_provider || !asset.backup_device_id) return null;

  const actions = await resolveRmmAssetDeviceActions(asset.backup_provider);
  if (!actions) throw new Error('Device actions are not available for this backup provider');
  return {
    provider: asset.backup_provider,
    actions,
    ref: { tenant, assetId, deviceId: asset.backup_device_id, assetName: asset.name },
  };
}

export const getAssetRemoteAccessTypes = withAuth(async (
  user,
  { tenant },
  assetId: string
): Promise<RmmRemoteConnectionType[]> => {
  await requireAssetPermission(user, 'read');
  if (await isOperationClosed(user, tenant, 'remote_access')) return [];
  if (!await hasPermission(user as any, 'asset', 'update')) return [];
  let device: BackupDevice | null;
  try {
    device = await resolveBackupOnlyDevice(user as AssetAuthUser, tenant, assetId);
  } catch (error) {
    console.warn('Remote control types not available:', error);
    return [];
  }
  if (!device) return getAssetRemoteControlTypes(assetId);
  if (!device.actions.remoteControlTypes) return [];
  try {
    return await device.actions.remoteControlTypes(device.ref);
  } catch (error) {
    console.warn('Remote control types not available:', error);
    return [];
  }
});

export const getAssetRemoteAccessUrl = withAuth(async (
  user,
  { tenant },
  assetId: string,
  connectionType: RmmRemoteConnectionType = 'splashtop'
): Promise<string | null> => {
  await requireAssetPermission(user, 'update');
  await requireAssetPermission(user, 'read');
  if (await isOperationClosed(user, tenant, 'remote_access')) throw new Error(OPERATION_CLOSED_MESSAGE);
  // Server actions are a client boundary too: accept any provider id, but only a well-formed one.
  const type = parseRmmConnectionType(connectionType);
  if (!type) throw new Error('Invalid remote control type');
  const device = await resolveBackupOnlyDevice(user as AssetAuthUser, tenant, assetId);
  if (!device) return getAssetRemoteControlUrl(assetId, type);
  if (!device.actions.remoteControlUrl) return null;
  let url: string | null;
  try {
    url = await device.actions.remoteControlUrl({ ...device.ref, actorUserId: user.user_id }, type);
  } catch (error) {
    console.warn('Remote control link not available:', error);
    return null;
  }
  if (url === null || isSafeRemoteSessionUrl(url)) return url;
  // Provider URLs are opened in the user's browser; a script/data scheme there would run in our origin's tab.
  console.warn(`Refused unsafe ${device.provider} remote control URL for type "${type}" on asset ${assetId}`);
  return null;
});
