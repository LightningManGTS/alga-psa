'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { TIER_FEATURES, type IUserWithRoles } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  createAssetReadContext, isAssetActionAllowed, isAssetClientActionAllowed,
} from '@alga-psa/authorization/assetReadAuthorization';
import { findRmmOrganizationAssetIds, moveRmmOrganizationAssets } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
import {
  MSP360_PROVIDER, MSP360_REQUESTS_PER_MINUTE_MAX, MSP360_REQUESTS_PER_MINUTE_MIN,
  Msp360Error, msp360ErrorMessage, msp360Origin,
} from '../../integrations/msp360/contracts';
import {
  getMsp360ConnectionStatus, releaseMsp360Connection, saveMsp360Connection, type Msp360ConnectionInput,
} from '../../integrations/msp360/credentials';
import {
  MSP360_ALERT_SIGNAL_IDS, MSP360_GRACE_MINUTES_MAX, MSP360_INLINE_SOFTWARE_LIMIT, MSP360_SOFTWARE_PER_RUN_MAX,
  msp360TestedConnectionVersion, parseMsp360AlertSettings, parseMsp360Settings, parseStoredRmmSettings,
} from '../../integrations/msp360/rmmSettings';
import {
  clearMsp360ClientCache,
  discoverMsp360Organizations,
  runMsp360DeviceSync,
  testMsp360Connection,
} from '../../integrations/msp360/service';

type Handler<A extends unknown[], R> = (user: IUserWithRoles, tenant: string, ...args: A) => Promise<R>;

function action<A extends unknown[], R>(
  permission: 'read' | 'update',
  handler: Handler<A, R>,
) {
  return withAuth(async (user, { tenant }, ...args: A): Promise<{ success: true; data: R } | { success: false; error: string }> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS);
    if (!await hasPermission(user, 'system_settings', permission)) {
      return { success: false, error: 'Forbidden' };
    }
    try {
      return { success: true, data: await handler(user, tenant, ...args) };
    } catch (error) {
      return { success: false, error: msp360ErrorMessage(error) };
    }
  });
}

async function convergePollingSchedulesBestEffort(): Promise<void> {
  try {
    const { reconcileRmmPollingSchedules } = await import('@alga-psa/jobs/handlers/rmmAlertPollingHandlers');
    const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
    await reconcileRmmPollingSchedules(await initializeJobRunner());
  } catch {
    // The periodic reconciler is the authority if the immediate pass is unavailable.
  }
}

export const getMsp360Settings = action('read', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const integration = await db.table('rmm_integrations').where({ provider: MSP360_PROVIDER })
    .first('integration_id', 'is_active', 'settings');
  const connection = await getMsp360ConnectionStatus(tenant);
  const credentialsChanged = Boolean(integration?.is_active) &&
    msp360TestedConnectionVersion(integration?.settings) !== connection.version;
  const mappings: Array<{
    mapping_id: string;
    external_organization_name: string;
    external_organization_id: string;
    client_id: string | null;
    contact_assignment_mode: string;
    auto_sync_assets: boolean;
    last_synced_at: string | null;
  }> = integration ? await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id })
    .select('mapping_id', 'external_organization_name', 'external_organization_id', 'client_id',
      'contact_assignment_mode', 'auto_sync_assets', 'last_synced_at')
    .orderBy('external_organization_name') : [];
  return {
    integrationId: integration?.integration_id ?? null,
    // An active row tested against older credentials does not run until it is tested again.
    isActive: Boolean(integration?.is_active) && !credentialsChanged,
    credentialsChanged,
    hasRmmToken: connection.hasRmmToken,
    hasBackupUsername: connection.hasBackupUsername,
    hasBackupPassword: connection.hasBackupPassword,
    backupAuthHeader: connection.backupAuthHeader,
    requestsPerMinute: connection.requestsPerMinute,
    consumers: connection.consumers,
    settings: parseMsp360Settings(integration?.settings),
    alerts: parseMsp360AlertSettings(integration?.settings),
    mappings,
  };
});

async function canMapAllCompanies(user: IUserWithRoles, tenant: string): Promise<boolean> {
  if (!await hasPermission(user, 'asset', 'read') || !await hasPermission(user, 'asset', 'update') ||
    !await hasPermission(user, 'asset', 'create')) return false;
  const { knex } = await createTenantKnex();
  const scope = await createClientScopeContext(knex, tenant, user);
  return !(await scope.narrowing('client')).narrowed;
}

/**
 * Save the shared MSP360 connection and the RMM-only sync settings. Blank
 * credentials keep their stored values. Saving never turns RMM on or off; a
 * credential change makes an active RMM integration fail fast until it is
 * tested again.
 */
export const saveMsp360Configuration = action('update', async (user, tenant, input: Msp360ConnectionInput & {
  autoMapCompanies: boolean;
  softwarePerRun: number;
  includePatchCounts: boolean;
}) => {
  const parsed = z.object({
    rmmToken: z.string().trim().max(8192).optional(),
    backupUsername: z.string().trim().max(256).optional(),
    backupPassword: z.string().max(100).optional(),
    backupAuthHeader: z.enum(['Token', 'Bearer']).optional(),
    requestsPerMinute: z.number().int().min(MSP360_REQUESTS_PER_MINUTE_MIN).max(MSP360_REQUESTS_PER_MINUTE_MAX).optional(),
    softwarePerRun: z.number().int().min(0).max(MSP360_SOFTWARE_PER_RUN_MAX),
    autoMapCompanies: z.boolean(),
    includePatchCounts: z.boolean(),
  }).safeParse(input);
  if (!parsed.success) throw new Msp360Error('rmm', 'configuration', 'Enter valid MSP360 credentials and sync settings.');
  if (parsed.data.autoMapCompanies && !await canMapAllCompanies(user, tenant)) {
    throw new Msp360Error('rmm', 'configuration', 'Automatic mapping requires account-wide client access and asset permissions.');
  }
  const { credentialsChanged } = await saveMsp360Connection(tenant, 'rmm', {
    rmmToken: parsed.data.rmmToken,
    backupUsername: parsed.data.backupUsername,
    backupPassword: parsed.data.backupPassword,
    backupAuthHeader: parsed.data.backupAuthHeader,
    requestsPerMinute: parsed.data.requestsPerMinute,
  });
  await (await createTenantKnex()).knex.transaction(async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:msp360:configuration`]);
    const db = tenantDb(trx, tenant);
    const existing = await db.table('rmm_integrations').where({ provider: MSP360_PROVIDER }).first('integration_id', 'settings');
    const stored = parseStoredRmmSettings(existing?.settings);
    const own = stored.msp360 && typeof stored.msp360 === 'object' ? stored.msp360 as Record<string, unknown> : {};
    const settings = JSON.stringify({
      ...stored,
      msp360: {
        ...own,
        autoMapCompanies: parsed.data.autoMapCompanies,
        softwarePerRun: parsed.data.softwarePerRun,
        includePatchCounts: parsed.data.includePatchCounts,
      },
    });
    await db.table('rmm_integrations').insert({
      tenant,
      provider: MSP360_PROVIDER,
      instance_url: msp360Origin('rmm'),
      is_active: false,
      settings,
    }).onConflict(['tenant', 'provider']).merge({
      instance_url: msp360Origin('rmm'),
      settings,
      updated_at: trx.fn.now(),
    });
  });
  clearMsp360ClientCache(tenant);
  await convergePollingSchedulesBestEffort();
  return { saved: true, credentialsChanged };
});

export const testMsp360ConnectionAction = action('update', async (_user, tenant) => {
  // Credentials saved from another MSP360 settings surface can be tested here before RMM was ever saved.
  const { knex } = await createTenantKnex();
  await tenantDb(knex, tenant).table('rmm_integrations').insert({
    tenant,
    provider: MSP360_PROVIDER,
    instance_url: msp360Origin('rmm'),
    is_active: false,
    settings: JSON.stringify({}),
  }).onConflict(['tenant', 'provider']).ignore();
  const result = await testMsp360Connection(tenant);
  await convergePollingSchedulesBestEffort();
  return result;
});

export const discoverMsp360OrganizationsAction = action('update', async (user, tenant) => ({
  organizations: await discoverMsp360Organizations(tenant, await canMapAllCompanies(user, tenant)),
}));

export const updateMsp360Mapping = action('update', async (user, tenant, input: {
  mappingId: string;
  clientId: string | null;
  assignByUser: boolean;
  autoSyncAssets: boolean;
  expectedClientId?: string | null;
}) => {
  const parsed = z.object({
    mappingId: z.uuid(),
    clientId: z.uuid().nullable(),
    assignByUser: z.boolean(),
    autoSyncAssets: z.boolean(),
    expectedClientId: z.uuid().nullable().optional(),
  }).safeParse(input);
  if (!parsed.success) throw new Msp360Error('backup', 'configuration', 'Invalid company mapping.');
  const { knex } = await createTenantKnex();
  await withTransaction(knex, async trx => {
    const db = tenantDb(trx, tenant);
    const integration = await db.table('rmm_integrations').where({ provider: MSP360_PROVIDER }).first('integration_id');
    if (!integration) throw new Msp360Error('rmm', 'configuration', 'MSP360 is not configured.');
    const mapping = await db.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id, mapping_id: parsed.data.mappingId }).forUpdate().first();
    const notFound = () => new Msp360Error('backup', 'configuration', 'MSP360 company mapping not found.');
    if (!mapping) throw notFound();
    if (parsed.data.expectedClientId !== undefined && parsed.data.expectedClientId !== mapping.client_id) {
      throw new Msp360Error('backup', 'configuration', 'The company mapping changed. Reload settings and try again.');
    }
    // Both the current and the next client must be in scope; a refusal reads as not-found so ids cannot be probed.
    const scope = await createClientScopeContext(trx, tenant, user);
    for (const clientId of new Set([mapping.client_id, parsed.data.clientId])) {
      if (clientId && !await scope.permits('client', clientId)) throw notFound();
    }
    if (parsed.data.clientId && !await db.table('clients').where({ client_id: parsed.data.clientId }).first('client_id')) {
      throw new Msp360Error('backup', 'configuration', 'Alga client not found.');
    }
    const clientChanged = parsed.data.clientId !== mapping.client_id;
    if (clientChanged && (!await hasPermission(user, 'asset', 'read') || !await hasPermission(user, 'asset', 'update'))) {
      throw new Msp360Error('rmm', 'configuration', 'Permission denied: Cannot move assets.');
    }
    const moveTo = clientChanged ? parsed.data.clientId : null;
    if (moveTo) {
      // Every asset the move touches must be one this user may update.
      const assetIds = await findRmmOrganizationAssetIds(trx, tenant, {
        provider: MSP360_PROVIDER, externalOrganizationId: mapping.external_organization_id,
      });
      const assets: Array<{ asset_id: string; client_id: string | null }> = assetIds.length
        ? await db.table('assets').whereIn('asset_id', assetIds).orderBy('asset_id').forUpdate().select('asset_id', 'client_id')
        : [];
      const context = await createAssetReadContext(trx, tenant, user);
      for (const asset of assets) {
        if (!await isAssetActionAllowed(trx, tenant, context, asset, 'update')) throw notFound();
      }
    }
    await db.table('rmm_organization_mappings').where({ mapping_id: mapping.mapping_id }).update({
      client_id: parsed.data.clientId,
      contact_assignment_mode: parsed.data.assignByUser ? 'auto' : 'off',
      auto_sync_assets: Boolean(parsed.data.clientId) && parsed.data.autoSyncAssets,
      ...(clientChanged && !parsed.data.clientId ? {
        metadata: JSON.stringify({ ...mapping.metadata, manuallyUnmapped: true }),
      } : {}),
      ...(clientChanged ? { default_contact_id: null, billing_profile_id: null } : {}),
      updated_at: trx.fn.now(),
    });
    if (moveTo) {
      await moveRmmOrganizationAssets(trx, tenant, {
        integrationId: integration.integration_id,
        provider: MSP360_PROVIDER,
        externalOrganizationId: mapping.external_organization_id,
        newClientId: moveTo,
        actorUserId: user.user_id,
      });
    }
  });
  return { saved: true };
});

export const syncMsp360DevicesAction = action('update', async (user, tenant) => {
  if (!await hasPermission(user, 'asset', 'create') || !await hasPermission(user, 'asset', 'update')) {
    throw new Msp360Error('rmm', 'configuration', 'Permission denied: Cannot sync assets.');
  }
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const integration = await db.table('rmm_integrations').where({ provider: MSP360_PROVIDER }).first('integration_id');
  if (!integration) throw new Msp360Error('rmm', 'configuration', 'MSP360 is not configured.');
  const mappings: Array<{ client_id: string | null }> = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id, auto_sync_assets: true }).whereNotNull('client_id').select('client_id');
  const context = await createAssetReadContext(knex, tenant, user);
  for (const mapping of mappings) {
    if (mapping.client_id && !await isAssetClientActionAllowed(knex, tenant, context, mapping.client_id, 'update')) {
      throw new Msp360Error('rmm', 'configuration', 'Permission denied: Cannot sync assets for every mapped company.');
    }
  }
  // Unattributed hosts belong to no client, so only an operator whose client
  // scope is unfiltered may see their details; everyone else gets the count.
  const scope = await createClientScopeContext(knex, tenant, user);
  const includeUnattributedReport = !(await scope.narrowing('client')).narrowed;
  const result = await runMsp360DeviceSync(tenant, {
    integrationId: integration.integration_id,
    softwareLimit: MSP360_INLINE_SOFTWARE_LIMIT,
    includeUnattributedReport,
  });
  return { ...result, softwareLimit: MSP360_INLINE_SOFTWARE_LIMIT };
});

export const updateMsp360AlertSettings = action('update', async (_user, tenant, input: {
  signals: Partial<Record<typeof MSP360_ALERT_SIGNAL_IDS[number], { enabled: boolean; graceMinutes: number }>>;
}) => {
  const signalSchema = z.object({
    enabled: z.boolean(),
    graceMinutes: z.number().int().min(0).max(MSP360_GRACE_MINUTES_MAX),
  });
  const parsed = z.object({
    signals: z.strictObject(Object.fromEntries(MSP360_ALERT_SIGNAL_IDS.map(id => [id, signalSchema.optional()]))),
  }).safeParse(input);
  if (!parsed.success) throw new Msp360Error('rmm', 'configuration', 'Invalid MSP360 condition settings.');
  const changes = Object.fromEntries(Object.entries(parsed.data.signals).filter(([, value]) => value !== undefined));
  const { knex } = await createTenantKnex();
  await knex.transaction(async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:msp360:configuration`]);
    const db = tenantDb(trx, tenant);
    const row = await db.table('rmm_integrations').where({ provider: MSP360_PROVIDER }).forUpdate()
      .first('integration_id', 'settings');
    if (!row) throw new Msp360Error('rmm', 'configuration', 'MSP360 is not configured.');
    const stored = parseStoredRmmSettings(row.settings);
    const own = stored.msp360 && typeof stored.msp360 === 'object' ? stored.msp360 as Record<string, unknown> : {};
    const alerts = { ...parseMsp360AlertSettings(row.settings), ...changes };
    const enabled = MSP360_ALERT_SIGNAL_IDS.some(id => alerts[id].enabled);
    // Merge, never replace: intervalMinutes and lastPolledAt belong to the
    // shared polling block and must survive a signal change.
    const previousPolling = stored.alertPolling && typeof stored.alertPolling === 'object'
      ? stored.alertPolling as Record<string, unknown>
      : {};
    const nextSettings = {
      ...stored,
      alertPolling: { ...previousPolling, enabled },
      msp360: { ...own, alerts },
    };
    await db.table('rmm_integrations').where({ integration_id: row.integration_id })
      .update({ settings: JSON.stringify(nextSettings), updated_at: trx.fn.now() });
  });
  await convergePollingSchedulesBestEffort();
  return { saved: true };
});

export const runMsp360AlertCheck = action('update', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  const integration = await tenantDb(knex, tenant).table('rmm_integrations')
    .where({ provider: MSP360_PROVIDER }).first('integration_id', 'is_active', 'settings');
  if (!integration) throw new Msp360Error('rmm', 'configuration', 'MSP360 is not configured.');
  if (!integration.is_active) throw new Msp360Error('rmm', 'configuration', 'Test the MSP360 connection before checking conditions.');
  if (!MSP360_ALERT_SIGNAL_IDS.some(id => parseMsp360AlertSettings(integration.settings)[id].enabled)) {
    throw new Msp360Error('rmm', 'configuration', 'Enable and save at least one condition first.');
  }
  const [alerts, { buildRmmAlertPipelineDeps }, { msp360AlertFetcher }] = await Promise.all([
    import('@alga-psa/shared/rmm/alerts'),
    import('@alga-psa/integrations/lib/rmm/alerts/pipelineDeps'),
    import('../../integrations/msp360/alerts/reconciliationFetcher'),
  ]);
  alerts.registerRmmAlertFetcher(MSP360_PROVIDER, msp360AlertFetcher);
  const result = await alerts.runRmmAlertReconciliation(
    { knex, deps: buildRmmAlertPipelineDeps() },
    { tenantId: tenant, integrationId: integration.integration_id, provider: MSP360_PROVIDER, retryUnticketed: true },
  );
  return {
    opened: result.ticketed,
    recorded: result.recordedWithoutTicket,
    resolved: result.resolved,
    warnings: result.warnings.length,
  };
});

/**
 * Turn RMM off. The shared MSP360 credentials are removed only when every
 * other MSP360 integration is off as well.
 */
export const disconnectMsp360 = action('update', async (_user, tenant) => {
  const { credentialsRemoved } = await releaseMsp360Connection(tenant, 'rmm', async (trx) => {
    await tenantDb(trx, tenant).table('rmm_integrations').where({ provider: MSP360_PROVIDER })
      .update({ is_active: false, connected_at: null, updated_at: trx.fn.now() });
  });
  clearMsp360ClientCache(tenant);
  await convergePollingSchedulesBestEffort();
  return { disconnected: true, credentialsRemoved };
});
