import { NextRequest, NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRequest, runRegistrySearch } from '@alga-psa/agent-tooling';
import { chatApiRegistry } from '../../../../chat/registry/apiRegistry.generated';
import { GET, PUT } from '../../../../app/api/v1/integrations/msp360/pricing/route';
import { Msp360MarketplaceError } from '../../../../lib/integrations/msp360/marketplace/connectionRecord';
import { loadMsp360PricingAction, saveMsp360PricingAction } from '../../../../lib/actions/integrations/msp360PricingActions';

const h = vi.hoisted(() => ({
  user: { user_type: 'internal', user_id: 'operator' },
  denied: new Set<string>(),
  load: vi.fn(), save: vi.fn(), credentials: vi.fn(), tier: vi.fn(), flag: vi.fn(), apiCheck: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => fn(h.user, { tenant: 'tenant' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => !h.denied.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/billing/services/enterpriseMarketplaceBridge', () => ({
  isEnterpriseMarketplaceBuild: () => true, isMarketplaceCoreFlagEnabled: h.flag,
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original(), createTenantKnex: async () => ({ knex: {} }),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTenantTierAccess: h.tier, TierAccessError: class extends Error {},
}));
vi.mock('../../../../lib/integrations/msp360/credentials', () => ({ readMsp360Connection: h.credentials }));
vi.mock('../../../../lib/integrations/msp360/marketplace/pricing', () => ({
  loadMsp360Pricing: h.load, saveMsp360Pricing: h.save,
}));
vi.mock('server/src/lib/api/middleware/apiAuthMiddleware', () => ({
  withApiKeyAuth: async (handler: (req: NextRequest) => Promise<Response>) => async (req: NextRequest) =>
    handler(Object.assign(req, { context: { user: h.user, tenant: 'tenant', userId: 'operator', viaPrincipalUserId: 'principal' } })),
}));
vi.mock('server/src/lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission: h.apiCheck }));
vi.mock('server/src/lib/api/middleware/apiMiddleware', () => ({
  UnauthorizedError: class extends Error {},
  createSuccessResponse: (data: unknown, status: number, _meta: unknown, _req: unknown, headers: Record<string, string>) =>
    NextResponse.json({ data }, { status, headers }),
}));

const url = 'http://localhost/api/v1/integrations/msp360/pricing';
const request = (body: string) => new NextRequest(url, { method: 'PUT', body });
beforeEach(() => {
  vi.clearAllMocks();
  h.denied.clear();
  h.user.user_type = 'internal';
  h.flag.mockResolvedValue(true);
  h.apiCheck.mockImplementation(async (_ctx, resource, action) => !h.denied.has(`${resource}:${action}`));
  h.credentials.mockResolvedValue({ backupUsername: 'synthetic@example.test' });
});

describe('MSP360 supplier pricing access', () => {
  it.each(['system_settings:read', 'billing:read', 'service:read', 'service:update'])('protects costs without %s', async permission => {
    h.denied.add(permission);
    expect(await loadMsp360PricingAction()).toMatchObject({ status: 403 });
    expect((await GET(new NextRequest(url))).status).toBe(403);
    expect(h.credentials).not.toHaveBeenCalled();
  });

  it('does not read credentials for portal users or disabled tenants', async () => {
    h.user.user_type = 'client';
    expect((await GET(new NextRequest(url))).status).toBe(403);
    h.user.user_type = 'internal';
    h.flag.mockResolvedValue(false);
    expect(await saveMsp360PricingAction({})).toMatchObject({ status: 403 });
    expect(h.credentials).not.toHaveBeenCalled();
  });

  it.each(['billing:update', 'system_settings:update'])('requires %s for mutations, including delegated API requests', async permission => {
    h.denied.add(permission);
    expect((await PUT(request('{}'))).status).toBe(403);
    const [resource, action] = permission.split(':');
    expect(h.apiCheck).toHaveBeenCalledWith(expect.objectContaining({ viaPrincipalUserId: 'principal' }),
      resource, action, expect.anything(), { enforceScope: true });
    expect(await saveMsp360PricingAction({})).toMatchObject({ status: 403 });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('discovers both EE operations and sends the version and exact price from the MCP request builder', async () => {
    const ids = runRegistrySearch(chatApiRegistry, { query: 'MSP360' }).data?.results.map(hit => hit.entryId);
    expect(ids).toEqual(expect.arrayContaining(['get_msp360_license_pricing', 'update_msp360_license_pricing']));
    const entry = chatApiRegistry.find(item => item.id === 'update_msp360_license_pricing');
    if (!entry) throw new Error('MSP360 pricing is not registered');
    expect(entry.approvalRequired).toBe(true);
    expect(entry.requestBodySchema).toMatchObject({ properties: {
      serviceTypeId: { type: 'string' },
      quote: { properties: { tiers: { items: { properties: { quotedUnitCost: { type: 'string' } } } } } },
    } });
    h.denied.add('service:create');
    h.load.mockResolvedValue({ licenses: [{ licenseType: 'Desktop', version: 'v1' }] });
    const response = await GET(new NextRequest(url));
    expect(response.headers.get('cache-control')).toContain('no-store');
    const [row] = (await response.json()).data.licenses;
    const body = {
      licenseType: row.licenseType, expectedVersion: row.version,
      quote: { effectiveFrom: '2027-05-01', currency: 'EUR', period: 'monthly', listUnitCost: '10',
        tiers: [{ minimum: 8, discountPercent: 10, quotedUnitCost: '8.99' }] },
    };
    const built = buildRequest(entry, { body });
    h.save.mockResolvedValue({ licenses: [{ ...row, version: 'v2' }] });
    const saved = await PUT(new NextRequest(`http://localhost${built.path}`, { method: built.method, body: built.body }));
    expect(await saved.json()).toMatchObject({ data: { licenses: [{ version: 'v2' }] } });
    expect(h.save).toHaveBeenCalledWith(expect.anything(), 'tenant', expect.stringMatching(/^login-/), 'operator', body, false);
    expect(h.tier).toHaveBeenCalledWith('tenant', expect.anything());
  });

  it('rejects malformed JSON and distinguishes a conflicting version from an invalid quote', async () => {
    expect((await PUT(request('{'))).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
    h.save.mockRejectedValueOnce(new Msp360MarketplaceError('pricing_conflict', 'Reload'))
      .mockRejectedValueOnce(new Msp360MarketplaceError('invalid_pricing', 'Invalid'));
    expect((await PUT(request('{}'))).status).toBe(409);
    expect((await PUT(request('{}'))).status).toBe(400);
  });
});
