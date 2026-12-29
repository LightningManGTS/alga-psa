import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TIER_FEATURES } from '@alga-psa/types';

const h = vi.hoisted(() => ({
  allowed: true,
  tier: vi.fn(),
  listCompanies: vi.fn(),
  build: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (work: (...args: unknown[]) => unknown) => (...args: unknown[]) => work({ id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => h.allowed && resource === 'system_settings' && action === 'update',
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: h.tier }));
vi.mock('../../../../lib/integrations/msp360/connection', () => ({ buildMsp360BackupClient: h.build }));

import { testMsp360MarketplaceConnectionAction } from '../../../../lib/actions/integrations/msp360MarketplaceActions';
import { Msp360Error } from '../../../../lib/integrations/msp360/contracts';

beforeEach(() => {
  h.allowed = true;
  h.tier.mockResolvedValue(undefined);
  h.listCompanies.mockResolvedValue([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  h.build.mockResolvedValue({ backup: { listCompanies: h.listCompanies } });
});
afterEach(() => vi.clearAllMocks());

describe('MSP360 Marketplace connection test', () => {
  it('reads only the Backup directory for the signed-in tenant', async () => {
    await expect(testMsp360MarketplaceConnectionAction()).resolves.toEqual({ success: true, data: { companies: 2 } });
    expect(h.build).toHaveBeenCalledWith('tenant-1');
    expect(h.tier).toHaveBeenCalledWith(TIER_FEATURES.INTEGRATIONS);
  });

  it('refuses callers without settings update permission before touching MSP360', async () => {
    h.allowed = false;
    await expect(testMsp360MarketplaceConnectionAction()).resolves.toEqual({ success: false, error: 'Forbidden' });
    expect(h.build).not.toHaveBeenCalled();
  });

  it('returns a sanitized message when the connection is not configured', async () => {
    h.build.mockRejectedValue(new Msp360Error('backup', 'configuration', 'Enter the MSP360 Backup API username and password.'));
    const result = await testMsp360MarketplaceConnectionAction();
    expect(result).toEqual({ success: false, error: expect.stringContaining('Backup API') });
  });
});
