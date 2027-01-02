import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sync: vi.fn(), register: vi.fn(), access: vi.fn(), tenants: [] as string[] }));

vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (tenant: string, work: () => unknown) => {
    h.tenants.push(tenant);
    return work();
  },
  createTenantKnex: async () => ({ knex: { tag: 'knex' } }),
}));
vi.mock('../../../../lib/integrations/msp360/marketplace/bootstrap', () => ({ registerMsp360MarketplaceProvider: h.register }));
vi.mock('../../../../lib/integrations/msp360/marketplace/sync', () => ({ syncMsp360Marketplace: h.sync }));
vi.mock('../../../../lib/integrations/msp360/marketplace/consumption', () => ({ assertMsp360MarketplaceAccess: h.access }));

import { msp360MarketplaceSyncStrategy } from '../../../../lib/integrations/msp360/marketplace/syncStrategy';

const summary = (overrides: Record<string, unknown> = {}) => ({
  completed: true,
  warnings: [],
  runs: [{ streamKey: 'balances', status: 'completed', failureMessage: null }],
  pools: [{ externalId: 'pool:A', status: 'allocated', error: null }],
  quantities: [{ bindingId: 'b-1', status: 'applied', error: null }],
  ...overrides,
});

beforeEach(() => {
  h.tenants = [];
});
afterEach(() => vi.clearAllMocks());

describe('MSP360 Marketplace sync strategy', () => {
  it('runs one sync inside the job tenant with no acting user', async () => {
    h.sync.mockResolvedValue(summary());
    await expect(msp360MarketplaceSyncStrategy.syncMarketplace({ tenantId: 'tenant-9' })).resolves.toEqual({ pools: 1, quantitiesApplied: 1 });
    expect(h.tenants).toEqual(['tenant-9']);
    expect(h.register).toHaveBeenCalled();
    expect(h.sync).toHaveBeenCalledWith({ knex: { tag: 'knex' }, tenant: 'tenant-9', actorUserId: null, scheduled: true });
  });

  it('stops before registration and vendor work after tenant access is revoked', async () => {
    h.access.mockRejectedValueOnce(new Error('disabled'));
    await expect(msp360MarketplaceSyncStrategy.syncMarketplace({ tenantId: 't' })).rejects.toThrow('disabled');
    expect(h.access).toHaveBeenCalledWith('t');
    expect(h.register).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
  });

  it('retries a binding lookup failure even if no quantities were returned', async () => {
    h.sync.mockResolvedValueOnce(summary({ warnings: [{ code: 'quantity_application_failed' }], quantities: [] }));
    await expect(msp360MarketplaceSyncStrategy.syncMarketplace({ tenantId: 't' })).rejects.toThrow('quantity_application_failed');
  });

  it('throws so the scheduler retries when a run, pool or contract line did not finish', async () => {
    h.sync.mockResolvedValueOnce(summary({ completed: false, runs: [{ streamKey: 'usage', status: 'failed', failureMessage: 'MSP360 is down.' }] }));
    await expect(msp360MarketplaceSyncStrategy.syncMarketplace({ tenantId: 't' })).rejects.toThrow('usage: MSP360 is down.');

    h.sync.mockResolvedValueOnce(summary({
      pools: [{ externalId: 'pool:A', status: 'failed', error: 'overlap' }],
      quantities: [{ bindingId: 'b-1', status: 'failed', error: 'invoiced' }],
    }));
    await expect(msp360MarketplaceSyncStrategy.syncMarketplace({ tenantId: 't' })).rejects.toThrow('pool pool:A: overlap; binding b-1: invoiced');
  });
});
