import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TIER_FEATURES } from '@alga-psa/types';

const h = vi.hoisted(() => ({
  user: { id: 'user-1', user_id: 'user-1', user_type: 'internal' } as Record<string, unknown>,
  permissions: ['read', 'update'] as string[],
  hasPermission: vi.fn(),
  enterprise: vi.fn(),
  flag: vi.fn(),
  tier: vi.fn(),
  listCompanies: vi.fn(),
  build: vi.fn(),
  sync: vi.fn(),
  load: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (work: (...args: unknown[]) => unknown) => (...args: unknown[]) => work(h.user, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: h.hasPermission }));
vi.mock('@alga-psa/billing/services/enterpriseMarketplaceBridge', () => ({
  isEnterpriseMarketplaceBuild: h.enterprise,
  isMarketplaceCoreFlagEnabled: h.flag,
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  createTenantKnex: async () => ({ knex: { tag: 'knex' }, tenant: 'tenant-1' }),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: h.tier }));
vi.mock('../../../../lib/integrations/msp360/connection', () => ({ buildMsp360BackupClient: h.build }));
vi.mock('../../../../lib/integrations/msp360/marketplace/sync', () => ({ syncMsp360Marketplace: h.sync }));
vi.mock('../../../../lib/integrations/msp360/marketplace/settings', () => ({
  loadMsp360MarketplaceSettings: h.load,
  saveMsp360MarketplaceCoverage: h.save,
}));

import {
  loadMsp360MarketplaceCoverageAction,
  saveMsp360MarketplaceCoverageAction,
  syncMsp360MarketplaceNowAction,
  testMsp360MarketplaceConnectionAction,
} from '../../../../lib/actions/integrations/msp360MarketplaceActions';
import { Msp360Error } from '../../../../lib/integrations/msp360/contracts';
import { emptyMsp360Coverage } from '../../../../lib/integrations/msp360/marketplace/coverage';
import { Msp360MarketplaceError } from '../../../../lib/integrations/msp360/marketplace/connectionRecord';

beforeEach(() => {
  h.user = { id: 'user-1', user_id: 'user-1', user_type: 'internal' };
  h.permissions = ['read', 'update'];
  h.hasPermission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
    resource === 'system_settings' && h.permissions.includes(action));
  h.enterprise.mockReturnValue(true);
  h.flag.mockResolvedValue(true);
  h.tier.mockResolvedValue(undefined);
  h.listCompanies.mockResolvedValue([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  h.build.mockResolvedValue({ backup: { listCompanies: h.listCompanies } });
  h.sync.mockResolvedValue({ connectionId: 'conn-1', completed: true });
  h.load.mockResolvedValue({ connection: null, coverage: emptyMsp360Coverage(), discovery: null, rmmConfigured: false, companyClients: {} });
  h.save.mockResolvedValue({ updatedAt: '2027-02-10T09:30:00.000Z', coverage: emptyMsp360Coverage() });
});
afterEach(() => vi.clearAllMocks());

describe('MSP360 Marketplace connection test', () => {
  it('reads only the Backup directory for the signed-in tenant', async () => {
    await expect(testMsp360MarketplaceConnectionAction()).resolves.toEqual({ success: true, data: { companies: 2 } });
    expect(h.build).toHaveBeenCalledWith('tenant-1');
    expect(h.tier).toHaveBeenCalledWith(TIER_FEATURES.INTEGRATIONS);
  });

  it('refuses callers without settings update permission before touching MSP360', async () => {
    h.permissions = ['read'];
    await expect(testMsp360MarketplaceConnectionAction()).resolves.toEqual({ success: false, error: 'Forbidden' });
    expect(h.build).not.toHaveBeenCalled();
  });

  it('blocks a connection test for a disabled workspace or portal user before vendor work', async () => {
    h.flag.mockResolvedValue(false);
    expect((await testMsp360MarketplaceConnectionAction()).success).toBe(false);
    h.flag.mockResolvedValue(true);
    h.user.user_type = 'client';
    expect((await testMsp360MarketplaceConnectionAction()).success).toBe(false);
    expect(h.build).not.toHaveBeenCalled();
  });

  it('returns a sanitized message when the connection is not configured', async () => {
    h.build.mockRejectedValue(new Msp360Error('backup', 'configuration', 'Enter the MSP360 Backup API username and password.'));
    const result = await testMsp360MarketplaceConnectionAction();
    expect(result).toEqual({ success: false, error: expect.stringContaining('Backup API') });
  });
});

describe('MSP360 Marketplace sync and coverage actions', () => {
  it('requires billing update as well as settings update to delegate automatic binding', async () => {
    const input = { coverage: { ...emptyMsp360Coverage(), autoBind: true }, expectedUpdatedAt: '2026-12-01T00:00:00Z', expectedVersion: 'v' };
    expect(await saveMsp360MarketplaceCoverageAction(input)).toEqual({ success: false, error: 'Forbidden' });
    expect(h.save).not.toHaveBeenCalled();
    h.hasPermission.mockResolvedValue(true);
    expect((await saveMsp360MarketplaceCoverageAction(input)).success).toBe(true);
    expect(h.save).toHaveBeenCalledWith({ tag: 'knex' }, 'tenant-1', input, 'user-1');
  });

  it('runs Sync now for the signed-in tenant as the acting user', async () => {
    await expect(syncMsp360MarketplaceNowAction()).resolves.toEqual({ success: true, data: { connectionId: 'conn-1', completed: true } });
    expect(h.sync).toHaveBeenCalledWith({ knex: { tag: 'knex' }, tenant: 'tenant-1', actorUserId: 'user-1' });
    expect(h.flag).toHaveBeenCalledWith({ tenantId: 'tenant-1', userId: 'user-1' });
    expect(h.tier).toHaveBeenCalledWith(TIER_FEATURES.INTEGRATIONS);
  });

  it('checks edition, user type, the Marketplace flag and permission in that order', async () => {
    h.enterprise.mockReturnValue(false);
    expect(await syncMsp360MarketplaceNowAction()).toEqual({ success: false, error: expect.stringContaining('Enterprise') });
    expect(h.flag).not.toHaveBeenCalled();

    h.enterprise.mockReturnValue(true);
    h.user = { ...h.user, user_type: 'client' };
    expect(await syncMsp360MarketplaceNowAction()).toEqual({ success: false, error: 'Forbidden' });
    expect(h.flag).not.toHaveBeenCalled();

    h.user = { ...h.user, user_type: 'internal' };
    h.flag.mockResolvedValue(false);
    expect(await syncMsp360MarketplaceNowAction()).toEqual({ success: false, error: expect.stringContaining('not enabled') });
    expect(h.hasPermission).not.toHaveBeenCalled();

    h.flag.mockResolvedValue(true);
    h.permissions = ['read'];
    expect(await syncMsp360MarketplaceNowAction()).toEqual({ success: false, error: 'Forbidden' });
    expect(h.tier).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
  });

  it('lets a read-only user load coverage but not change it', async () => {
    h.permissions = ['read'];
    const loaded = await loadMsp360MarketplaceCoverageAction();
    expect(loaded).toEqual({ success: true, data: expect.objectContaining({ canUpdate: false, connection: null }) });
    expect(h.load).toHaveBeenCalledWith({ tag: 'knex' }, 'tenant-1');

    const saved = await saveMsp360MarketplaceCoverageAction({ coverage: emptyMsp360Coverage(), expectedUpdatedAt: 'x', expectedVersion: 'v' });
    expect(saved).toEqual({ success: false, error: 'Forbidden' });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('shows MSP360 recovery steps but hides unexpected errors', async () => {
    h.save.mockRejectedValueOnce(new Msp360MarketplaceError('coverage_conflict', 'The MSP360 coverage changed since this page loaded.'));
    const input = { coverage: emptyMsp360Coverage(), expectedUpdatedAt: '2027-02-10T09:30:00.000Z', expectedVersion: 'v' };
    expect(await saveMsp360MarketplaceCoverageAction(input))
      .toEqual({ success: false, error: 'The MSP360 coverage changed since this page loaded.' });
    expect(h.save).toHaveBeenCalledWith({ tag: 'knex' }, 'tenant-1', input, 'user-1');

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.sync.mockRejectedValueOnce(new Error('password=hunter2'));
    expect(await syncMsp360MarketplaceNowAction()).toEqual({ success: false, error: expect.stringContaining('unexpected error') });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('hunter2');
    consoleError.mockRestore();
  });
});
