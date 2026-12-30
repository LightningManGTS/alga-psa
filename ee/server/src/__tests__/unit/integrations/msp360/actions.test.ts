import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  mapping: undefined as any, assetIds: [] as string[], deniedClients: [] as string[], deniedAssets: [] as string[],
  writes: [] as any[], move: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (handler: any) => handler }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: vi.fn() }));
vi.mock('../../../../lib/integrations/msp360/credentials', () => ({}));
vi.mock('../../../../lib/integrations/msp360/service', () => ({}));
// The scope kernel has its own suite; here only which records the action asks about, and that a refusal stops it.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: async (_type: string, id: string) => !h.deniedClients.includes(id) }),
}));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: async () => ({}),
  isAssetActionAllowed: async (_trx: unknown, _tenant: string, _context: unknown, asset: { asset_id: string }) =>
    !h.deniedAssets.includes(asset.asset_id),
  isAssetClientActionAllowed: async () => true,
}));
vi.mock('@alga-psa/shared/rmm/moveRmmOrganizationAssets', () => ({
  findRmmOrganizationAssetIds: async () => h.assetIds,
  moveRmmOrganizationAssets: h.move,
}));
vi.mock('@alga-psa/db', () => {
  const knex: any = { fn: { now: () => 'now' } };
  return {
    createTenantKnex: async () => ({ knex }),
    withTransaction: async (conn: any, cb: (tx: any) => Promise<any>) => cb(conn),
    tenantDb: () => ({
      table: (table: string) => {
        const query: any = {
          where: () => query, whereIn: () => query, orderBy: () => query, forUpdate: () => query,
          select: async () => h.assetIds.map(asset_id => ({ asset_id, client_id: CLIENT_OLD })),
          first: async () => (table === 'rmm_integrations' ? { integration_id: 'integration-1' }
            : table === 'rmm_organization_mappings' ? h.mapping
            : { client_id: CLIENT_NEW }),
          update: async (patch: any) => { h.writes.push({ table, patch }); return 1; },
        };
        return query;
      },
    }),
  };
});

const MAPPING_ID = '11111111-1111-4111-8111-111111111111';
const CLIENT_OLD = '22222222-2222-4222-8222-222222222222';
const CLIENT_NEW = '33333333-3333-4333-8333-333333333333';

import { updateMsp360Mapping } from '../../../../lib/actions/integrations/msp360Actions';

const remap = () => (updateMsp360Mapping as any)({ user_id: 'actor' }, { tenant: 'tenant-a' }, {
  mappingId: MAPPING_ID, clientId: CLIENT_NEW, assignByUser: false, autoSyncAssets: true,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.mapping = { mapping_id: MAPPING_ID, client_id: CLIENT_OLD, external_organization_id: 'company-1' };
  h.assetIds = ['asset-1', 'asset-2'];
  h.deniedClients = []; h.deniedAssets = []; h.writes = [];
});

describe('updateMsp360Mapping authorization', () => {
  it('marks a cleared row as manual so discovery cannot undo the choice', async () => {
    h.mapping.metadata = { retained: true };
    await (updateMsp360Mapping as any)({ user_id: 'actor' }, { tenant: 'tenant-a' }, {
      mappingId: MAPPING_ID, clientId: null, assignByUser: false, autoSyncAssets: false,
    });
    expect(JSON.parse(h.writes[0].patch.metadata)).toEqual({ retained: true, manuallyUnmapped: true });
    expect(h.writes[0].patch.client_id).toBeNull();
  });

  it('moves the company and its assets when both clients and every asset are in scope', async () => {
    await expect(remap()).resolves.toEqual({ success: true, data: { saved: true } });
    expect(h.writes).toHaveLength(1);
    expect(h.move).toHaveBeenCalledWith(expect.anything(), 'tenant-a', expect.objectContaining({ newClientId: CLIENT_NEW }));
  });

  it.each([
    ['the current client is out of scope', () => { h.deniedClients = [CLIENT_OLD]; }],
    ['the next client is out of scope', () => { h.deniedClients = [CLIENT_NEW]; }],
    ['an asset that would move is not updatable', () => { h.deniedAssets = ['asset-2']; }],
  ])('refuses as not-found and writes nothing when %s', async (_case, deny) => {
    deny();
    await expect(remap()).resolves.toEqual({ success: false, error: 'MSP360 company mapping not found.' });
    expect(h.writes).toEqual([]);
    expect(h.move).not.toHaveBeenCalled();
  });
});
