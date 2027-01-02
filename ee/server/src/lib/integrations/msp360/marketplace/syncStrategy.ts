import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { registerMsp360MarketplaceProvider } from './bootstrap';
import { assertMsp360MarketplaceAccess } from './consumption';
import { syncMsp360Marketplace } from './sync';

/**
 * The entry point a Marketplace scheduler calls, shaped like the RMM sync
 * strategies (`action1/deviceSyncStrategy.ts`). Core has no Marketplace
 * scheduler yet, so nothing registers this; Sync now runs the same function.
 */
export const msp360MarketplaceSyncStrategy = {
  async syncMarketplace(input: { tenantId: string }) {
    // A job has no AsyncLocalStorage tenant, which createTenantKnex() reads.
    return runWithTenant(input.tenantId, async () => {
      await assertMsp360MarketplaceAccess(input.tenantId);
      const { knex } = await createTenantKnex();
      registerMsp360MarketplaceProvider();
      const summary = await syncMsp360Marketplace({ knex, tenant: input.tenantId, actorUserId: null, scheduled: true });
      // A resolved job counts as done, so anything left undone has to throw
      // for the scheduler to retry. What other pools applied stays applied.
      const failedRuns = summary.runs.filter((run) => run.status !== 'completed');
      const failedPools = summary.pools.filter((pool) => pool.status === 'failed');
      const failedQuantities = summary.quantities.filter((quantity) => quantity.status === 'failed' || quantity.status === 'conflict');
      const failedWarnings = summary.warnings.filter(w => w.code === 'quantity_application_failed' || w.code === 'run_truncated' || w.code === 'snapshot_changed_between_streams');
      if (!summary.completed || failedPools.length > 0 || failedQuantities.length > 0 || failedWarnings.length > 0) {
        const parts = [
          ...failedRuns.map((run) => `${run.streamKey}: ${run.failureMessage ?? run.status}`),
          ...failedPools.map((pool) => `pool ${pool.externalId}: ${pool.error ?? 'failed'}`),
          ...failedQuantities.map((quantity) => `binding ${quantity.bindingId}: ${quantity.error ?? 'failed'}`),
          ...failedWarnings.map(w => w.code),
        ];
        throw new Error(`MSP360 Marketplace sync did not finish${parts.length ? `: ${parts.join('; ')}` : ''}`);
      }
      return {
        pools: summary.pools.length,
        quantitiesApplied: summary.quantities.filter((quantity) => quantity.status === 'applied').length,
      };
    });
  },
};
