import { runWithTenant } from '@alga-psa/db';
import { TIER_FEATURES } from '@alga-psa/types';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { runMsp360DeviceSync } from './service';

export const msp360DeviceSyncStrategy = {
  async syncDevicesIncremental(input: { tenantId: string; integrationId: string; since: Date }) {
    return runWithTenant(input.tenantId, async () => {
      await assertTenantTierAccess(input.tenantId, TIER_FEATURES.ADVANCED_ASSETS);
      const result = await runMsp360DeviceSync(input.tenantId, {
        integrationId: input.integrationId,
        since: input.since,
      });
      if (result.failed > 0 || result.softwareFailed > 0 || result.errors.length > 0) {
        throw new Error(
          `MSP360 device sync failed for ${result.failed} computer(s) and ${result.softwareFailed} software inventory read(s)` +
          (result.errors.length ? `: ${result.errors.join('; ')}` : ''),
        );
      }
      return { devicesProcessed: result.devicesProcessed };
    });
  },
};
