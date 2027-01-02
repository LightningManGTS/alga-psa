'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import {
  MSP360_REQUESTS_PER_MINUTE_MAX, MSP360_REQUESTS_PER_MINUTE_MIN, Msp360Error, msp360ErrorMessage,
} from '../../integrations/msp360/contracts';
import { msp360ConnectionConsumer, type Msp360ConnectionConsumer } from '../../integrations/msp360/connectionConsumers';
import { clearMsp360ConnectionCache } from '../../integrations/msp360/connection';
import {
  getMsp360ConnectionStatus, saveMsp360Connection,
  type Msp360ConnectionInput, type Msp360ConnectionStatus,
} from '../../integrations/msp360/credentials';

type Result<R> = { success: true; data: R } | { success: false; error: string };

/**
 * Shared MSP360 connection actions for any MSP360 integration's settings page.
 * The caller names its integration; access follows that integration's tier.
 * Turning an integration on, testing it and disconnecting it stay with the
 * integration's own actions.
 */
function connectionAction<A extends unknown[], R>(
  permission: 'read' | 'update',
  handler: (tenant: string, consumer: Msp360ConnectionConsumer, ...args: A) => Promise<R>,
) {
  return withAuth(async (user, { tenant }, consumer: Msp360ConnectionConsumer, ...args: A): Promise<Result<R>> => {
    const definition = msp360ConnectionConsumer(consumer);
    if (!definition) return { success: false, error: 'Unknown MSP360 integration.' };
    if (consumer === 'marketplace') {
      const bridge = await import('@alga-psa/billing/services/enterpriseMarketplaceBridge');
      if (user.user_type === 'client' || !bridge.isEnterpriseMarketplaceBuild()
        || !await bridge.isMarketplaceCoreFlagEnabled({ tenantId: tenant, userId: user.user_id })) {
        return { success: false, error: 'Forbidden' };
      }
    }
    await assertTierAccess(definition.tier);
    if (!await hasPermission(user, 'system_settings', permission)) {
      return { success: false, error: 'Forbidden' };
    }
    try {
      return { success: true, data: await handler(tenant, consumer, ...args) };
    } catch (error) {
      return { success: false, error: msp360ErrorMessage(error) };
    }
  });
}

/** Which credentials are stored and which MSP360 integrations are on. Never returns a credential value. */
export const getMsp360ConnectionAction = connectionAction<[], Msp360ConnectionStatus>(
  'read',
  tenant => getMsp360ConnectionStatus(tenant),
);

/** Blank credentials keep their stored values. Saving never turns an integration on or off. */
export const saveMsp360ConnectionAction = connectionAction<[input: Msp360ConnectionInput], {
  status: Msp360ConnectionStatus;
  credentialsChanged: boolean;
}>('update', async (tenant, consumer, input) => {
  const parsed = z.strictObject({
    rmmToken: z.string().max(8192).optional(),
    backupUsername: z.string().max(256).optional(),
    backupPassword: z.string().max(100).optional(),
    backupAuthHeader: z.enum(['Token', 'Bearer']).optional(),
    requestsPerMinute: z.number().int().min(MSP360_REQUESTS_PER_MINUTE_MIN).max(MSP360_REQUESTS_PER_MINUTE_MAX).optional(),
  }).safeParse(input);
  if (!parsed.success) throw new Msp360Error('backup', 'configuration', 'Enter valid MSP360 connection settings.');
  const result = await saveMsp360Connection(tenant, consumer, parsed.data);
  clearMsp360ConnectionCache(tenant);
  return result;
});
