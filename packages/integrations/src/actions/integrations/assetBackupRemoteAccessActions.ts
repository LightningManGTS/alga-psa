'use server';

/**
 * An independent backup link adds only the backup console alongside the primary RMM actions.
 * Both paths enforce the same gates: coarse asset permissions, the seat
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

type BackupDevice = { provider: string; ref: RmmAssetDeviceRef; hasRmm: boolean };

/**
 * A single adapter already serves both consoles when both links identify the same device.
 */
async function resolveBackupDevice(user: AssetAuthUser, tenant: string, assetId: string): Promise<BackupDevice | null> {
  const { knex } = await createTenantKnex();
  const asset = await withTransaction(knex, async (trx) => {
    const row = await tenantDb(trx, tenant)
      .table('assets')
      .where({ asset_id: assetId })
      .first(['client_id', 'name', 'rmm_provider', 'rmm_device_id', 'backup_provider', 'backup_device_id']) as RemoteAccessAssetRow | undefined;
    if (!row?.backup_provider || !row.backup_device_id) return null;
    if (row.rmm_provider === row.backup_provider && row.rmm_device_id === row.backup_device_id) return null;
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

  return {
    provider: asset.backup_provider,
    hasRmm: Boolean(asset.rmm_provider && asset.rmm_device_id),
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
    device = await resolveBackupDevice(user as AssetAuthUser, tenant, assetId);
  } catch (error) {
    console.warn('Remote control types not available:', error);
    return [];
  }
  if (!device) return getAssetRemoteControlTypes(assetId);
  const primary = device.hasRmm ? await getAssetRemoteControlTypes(assetId) : [];
  try {
    const actions = await resolveRmmAssetDeviceActions(device.provider);
    const types = await actions?.remoteControlTypes?.(device.ref);
    if (types?.includes('backup_console') && !primary.includes('backup_console')) return [...primary, 'backup_console'];
    return primary;
  } catch (error) {
    console.warn('Backup console not available:', error);
    return primary;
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
  if (type !== 'backup_console') return getAssetRemoteControlUrl(assetId, type);
  const device = await resolveBackupDevice(user as AssetAuthUser, tenant, assetId);
  if (!device) return getAssetRemoteControlUrl(assetId, type);
  const actions = await resolveRmmAssetDeviceActions(device.provider);
  if (!actions) throw new Error('Device actions are not available for this backup provider');
  if (!actions.remoteControlUrl) return null;
  let url: string | null;
  try {
    url = await actions.remoteControlUrl({ ...device.ref, actorUserId: user.user_id }, type);
  } catch (error) {
    console.warn('Remote control link not available:', error);
    return null;
  }
  if (url === null || isSafeRemoteSessionUrl(url)) return url;
  // Provider URLs are opened in the user's browser; a script/data scheme there would run in our origin's tab.
  console.warn(`Refused unsafe ${device.provider} remote control URL for type "${type}" on asset ${assetId}`);
  return null;
});
