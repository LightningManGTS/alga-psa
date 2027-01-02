import type { Knex } from 'knex';
import { resolveCatalogCostPolicy } from '@alga-psa/auth/lib/catalogCostPolicy';
import { isEnterpriseMarketplaceBuild, isMarketplaceCoreFlagEnabled } from '@alga-psa/billing/services/enterpriseMarketplaceBridge';
import { createTenantKnex } from '@alga-psa/db';
import { assertTenantTierAccess, TierAccessError } from 'server/src/lib/tier-gating/assertTierAccess';
import type { Msp360PricingView } from 'server/src/lib/api/schemas/msp360Pricing';
import { readMsp360Connection } from '../credentials';
import { msp360ConnectionConsumer } from '../connectionConsumers';
import { Msp360MarketplaceError } from './connectionRecord';
import { msp360MarketplaceAccountScope } from './identity';
import { loadMsp360Pricing, saveMsp360Pricing } from './pricing';

type Result = { success: true; data: Msp360PricingView }
  | { success: false; status: 400 | 403 | 404 | 409 | 500; error: string };
const forbidden = { success: false, status: 403, error: 'Forbidden' } as const;

export async function accessMsp360Pricing(
  tenant: string, userId: string, userType: string | undefined,
  check: (resource: string, action: string, knex: Knex) => Promise<boolean>,
  change?: { input: unknown },
): Promise<Result> {
  try {
    if (!isEnterpriseMarketplaceBuild() || userType !== 'internal' || !userId
      || !await isMarketplaceCoreFlagEnabled({ tenantId: tenant, userId })) return forbidden;
    const consumer = msp360ConnectionConsumer('marketplace');
    if (!consumer) return forbidden;
    await assertTenantTierAccess(tenant, consumer.tier);
    const { knex } = await createTenantKnex(tenant);
    if (!await check('system_settings', 'read', knex) || !await check('billing', 'read', knex)
      || !await check('service', 'read', knex)) return forbidden;
    const policy = await resolveCatalogCostPolicy({ user_type: userType }, () => check('service', 'update', knex));
    if (!policy.canViewCost) return forbidden;
    const canUpdate = await check('system_settings', 'update', knex) && await check('billing', 'update', knex);
    if (change && !canUpdate) return forbidden;
    const canCreate = canUpdate && await check('service', 'create', knex);
    const { backupUsername } = await readMsp360Connection(tenant);
    if (!backupUsername) return { success: false, status: 404, error: 'Set up the MSP360 connection first.' };
    const scope = msp360MarketplaceAccountScope(backupUsername);
    const data = change
      ? await saveMsp360Pricing(knex, tenant, scope, userId, change.input, canCreate)
      : await loadMsp360Pricing(knex, tenant, scope, canUpdate, canCreate);
    return { success: true, data };
  } catch (error) {
    if (error instanceof TierAccessError) return forbidden;
    if (error instanceof Msp360MarketplaceError) {
      if (error.code === 'catalog_denied') return forbidden;
      const status = error.code === 'not_set_up' ? 404 : error.code === 'invalid_pricing' ? 400 : 409;
      return { success: false, status, error: error.message };
    }
    console.error('[MSP360 Marketplace] Supplier pricing failed', error instanceof Error ? error.name : 'Unknown error');
    return { success: false, status: 500, error: 'Unable to process MSP360 pricing. Check the server log.' };
  }
}
