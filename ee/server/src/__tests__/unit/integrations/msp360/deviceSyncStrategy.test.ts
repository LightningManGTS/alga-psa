import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TIER_FEATURES } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  runWithTenant: vi.fn(),
  runMsp360DeviceSync: vi.fn(),
  assertTenantTierAccess: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({ runWithTenant: mocks.runWithTenant }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTenantTierAccess: mocks.assertTenantTierAccess,
}));
vi.mock('../../../../lib/integrations/msp360/service', () => ({
  runMsp360DeviceSync: mocks.runMsp360DeviceSync,
}));

import { msp360DeviceSyncStrategy } from '../../../../lib/integrations/msp360/deviceSyncStrategy';

describe('msp360DeviceSyncStrategy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runWithTenant.mockImplementation((_tenant: string, work: () => Promise<unknown>) => work());
    mocks.assertTenantTierAccess.mockResolvedValue(undefined);
  });

  it('runs the incremental sync in tenant context and reports processed devices', async () => {
    mocks.runMsp360DeviceSync.mockResolvedValue({
      devicesProcessed: 4, failed: 0, softwareFailed: 0, errors: [],
    });
    const since = new Date('2026-10-01T00:00:00.000Z');

    await expect(msp360DeviceSyncStrategy.syncDevicesIncremental({
      tenantId: 'tenant-1', integrationId: 'integration-1', since,
    })).resolves.toEqual({ devicesProcessed: 4 });

    expect(mocks.runWithTenant).toHaveBeenCalledWith('tenant-1', expect.any(Function));
    expect(mocks.assertTenantTierAccess).toHaveBeenCalledWith('tenant-1', TIER_FEATURES.ADVANCED_ASSETS);
    expect(mocks.runMsp360DeviceSync).toHaveBeenCalledWith('tenant-1', {
      integrationId: 'integration-1', since,
    });
  });

  it('throws when a partial sync would otherwise advance the scheduled cursor', async () => {
    mocks.runMsp360DeviceSync.mockResolvedValue({
      devicesProcessed: 2, failed: 1, softwareFailed: 0, errors: ['company mapping changed'],
    });

    await expect(msp360DeviceSyncStrategy.syncDevicesIncremental({
      tenantId: 'tenant-1', integrationId: 'integration-1', since: new Date(),
    })).rejects.toThrow('MSP360 device sync failed for 1 computer(s)');
  });

  it('throws when software inventory failed so rotation retries on the next run', async () => {
    mocks.runMsp360DeviceSync.mockResolvedValue({
      devicesProcessed: 2, failed: 0, softwareFailed: 1, errors: ['software list incomplete'],
    });

    await expect(msp360DeviceSyncStrategy.syncDevicesIncremental({
      tenantId: 'tenant-1', integrationId: 'integration-1', since: new Date(),
    })).rejects.toThrow('1 software inventory read(s)');
  });
});
