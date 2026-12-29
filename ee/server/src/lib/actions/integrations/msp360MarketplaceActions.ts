'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { msp360ErrorMessage } from '../../integrations/msp360/contracts';
import { buildMsp360BackupClient } from '../../integrations/msp360/connection';
import { msp360ConnectionConsumer } from '../../integrations/msp360/connectionConsumers';

type Result<R> = { success: true; data: R } | { success: false; error: string };

/**
 * Checks the shared MSP360 credentials against the Backup API only, the one API
 * the Marketplace integration uses. It never turns an integration on or off:
 * Marketplace connection records belong to the Marketplace core.
 */
export const testMsp360MarketplaceConnectionAction = withAuth(
  async (user, { tenant }): Promise<Result<{ companies: number }>> => {
    const marketplace = msp360ConnectionConsumer('marketplace');
    if (!marketplace) return { success: false, error: 'Unknown MSP360 integration.' };
    await assertTierAccess(marketplace.tier);
    if (!await hasPermission(user, 'system_settings', 'update')) return { success: false, error: 'Forbidden' };
    try {
      const { backup } = await buildMsp360BackupClient(tenant);
      return { success: true, data: { companies: (await backup.listCompanies()).length } };
    } catch (error) {
      return { success: false, error: msp360ErrorMessage(error) };
    }
  },
);
