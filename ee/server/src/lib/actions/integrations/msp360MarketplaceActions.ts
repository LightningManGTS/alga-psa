'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  isEnterpriseMarketplaceBuild,
  isMarketplaceCoreFlagEnabled,
} from '@alga-psa/billing/services/enterpriseMarketplaceBridge';
import { createTenantKnex } from '@alga-psa/db';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { msp360ErrorMessage, Msp360Error } from '../../integrations/msp360/contracts';
import { buildMsp360BackupClient } from '../../integrations/msp360/connection';
import { msp360ConnectionConsumer } from '../../integrations/msp360/connectionConsumers';
import { MarketplaceOperationsError } from '../../integrations/marketplace/operationsService';
import { MarketplaceRunnerConfigurationError } from '../../integrations/marketplace/runner';
import { Msp360MarketplaceError } from '../../integrations/msp360/marketplace/connectionRecord';
import type { Msp360Coverage } from '../../integrations/msp360/marketplace/coverage';
import {
  loadMsp360MarketplaceSettings,
  saveMsp360MarketplaceCoverage,
  type Msp360MarketplaceSettingsView,
} from '../../integrations/msp360/marketplace/settings';
import { syncMsp360Marketplace, type Msp360MarketplaceSyncSummary } from '../../integrations/msp360/marketplace/sync';

type Result<R> = { success: true; data: R } | { success: false; error: string };

type ActionUser = { user_id?: string; user_type?: string };

const FORBIDDEN = { success: false as const, error: 'Forbidden' };

/**
 * Checks the shared MSP360 credentials against the Backup API only, the one API
 * the Marketplace integration uses. It never turns an integration on or off:
 * Marketplace connection records belong to the Marketplace core.
 */
export const testMsp360MarketplaceConnectionAction = withAuth(
  async (user, { tenant }): Promise<Result<{ companies: number }>> => {
    const denied = await marketplaceAccess(user, tenant, 'update');
    if (denied) return denied;
    try {
      const { backup } = await buildMsp360BackupClient(tenant);
      return { success: true, data: { companies: (await backup.listCompanies()).length } };
    } catch (error) {
      return { success: false, error: msp360ErrorMessage(error) };
    }
  },
);

/** The core Marketplace route guard, plus the `marketplace-core` flag the Marketplace screens sit behind. */
async function marketplaceAccess(
  user: ActionUser,
  tenant: string,
  permission: 'read' | 'update',
): Promise<{ success: false; error: string } | null> {
  if (!isEnterpriseMarketplaceBuild()) {
    return { success: false, error: 'MSP360 Marketplace requires Alga PSA Enterprise Edition.' };
  }
  if (user.user_type === 'client') return FORBIDDEN;
  if (!await isMarketplaceCoreFlagEnabled({ tenantId: tenant, userId: user.user_id })) {
    return { success: false, error: 'Marketplace is not enabled for this workspace.' };
  }
  if (!await hasPermission(user as Parameters<typeof hasPermission>[0], 'system_settings', permission)) return FORBIDDEN;
  await assertTierAccess(msp360ConnectionConsumer('marketplace')!.tier);
  return null;
}

function marketplaceErrorMessage(error: unknown): string {
  if (
    error instanceof Msp360MarketplaceError
    || error instanceof MarketplaceOperationsError
    || error instanceof MarketplaceRunnerConfigurationError
  ) {
    return error.message;
  }
  if (error instanceof Msp360Error) return msp360ErrorMessage(error);
  console.error('[MSP360 Marketplace] Action failed', error instanceof Error ? error.name : 'Unknown error');
  return 'An unexpected error occurred. Check the server log for details.';
}

/** Runs one full MSP360 Marketplace cycle now: read, discover, allocate, apply to contract lines. */
export const syncMsp360MarketplaceNowAction = withAuth(
  async (user, { tenant }): Promise<Result<Msp360MarketplaceSyncSummary>> => {
    const denied = await marketplaceAccess(user, tenant, 'update');
    if (denied) return denied;
    try {
      const { knex } = await createTenantKnex();
      return { success: true, data: await syncMsp360Marketplace({ knex, tenant, actorUserId: user.user_id ?? null }) };
    } catch (error) {
      return { success: false, error: marketplaceErrorMessage(error) };
    }
  },
);

export const loadMsp360MarketplaceCoverageAction = withAuth(
  async (user, { tenant }): Promise<Result<Msp360MarketplaceSettingsView & { canUpdate: boolean; canAutoBind: boolean }>> => {
    const denied = await marketplaceAccess(user, tenant, 'read');
    if (denied) return denied;
    try {
      const { knex } = await createTenantKnex();
      const view = await loadMsp360MarketplaceSettings(knex, tenant);
      const canUpdate = await hasPermission(user, 'system_settings', 'update');
      const canAutoBind = canUpdate && await hasPermission(user, 'billing', 'update');
      return { success: true, data: { ...view, canUpdate, canAutoBind } };
    } catch (error) {
      return { success: false, error: marketplaceErrorMessage(error) };
    }
  },
);

export const saveMsp360MarketplaceCoverageAction = withAuth(
  async (
    user,
    { tenant },
    input: { coverage: Msp360Coverage; expectedUpdatedAt: string; expectedVersion: string },
  ): Promise<Result<{ updatedAt: string; coverage: Msp360Coverage }>> => {
    const denied = await marketplaceAccess(user, tenant, 'update');
    if (denied) return denied;
    try {
      const { knex } = await createTenantKnex();
      if (input.coverage?.autoBind && !await hasPermission(user, 'billing', 'update')) return FORBIDDEN;
      return { success: true, data: await saveMsp360MarketplaceCoverage(knex, tenant, input, user.user_id) };
    } catch (error) {
      return { success: false, error: marketplaceErrorMessage(error) };
    }
  },
);
