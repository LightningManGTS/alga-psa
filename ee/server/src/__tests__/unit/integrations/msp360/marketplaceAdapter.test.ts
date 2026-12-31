import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarketplaceReaderError, type MarketplaceReaderRequest } from '@ee/lib/integrations/marketplace/contracts';
import { createMarketplaceProviderRegistry } from '@ee/lib/integrations/marketplace/registry';
import { assertZeroIoCapabilityDiscovery } from '@ee/lib/integrations/marketplace/conformance';
import { Msp360Error } from '@ee/lib/integrations/msp360/contracts';
import { createMsp360MarketplaceProvider } from '@ee/lib/integrations/msp360/marketplace/adapter';
import { registerMsp360MarketplaceProvider } from '@ee/lib/integrations/msp360/marketplace/bootstrap';
import {
  createMsp360ConsumptionReader,
  msp360MonthsToFinalize,
  type Msp360MarketplaceSession,
} from '@ee/lib/integrations/msp360/marketplace/consumption';
import {
  MSP360_MARKETPLACE_NAMESPACE,
  MSP360_MARKETPLACE_SECRET_REFS,
  msp360MarketplaceAccountScope,
} from '@ee/lib/integrations/msp360/marketplace/identity';

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const UA = '00000000-0000-4000-800c-000000000001';
const UB = '00000000-0000-4000-800c-000000000002';
const SCOPE = msp360MarketplaceAccountScope('fixture@example.test');

type Fixture = { users: unknown[]; accounts: unknown[]; licenses: Record<string, unknown>[] };

function fixture(): Fixture {
  return {
    users: [
      { ID: UA, Company: 'Fixture A', DestinationList: [{ AccountID: 'acc-b2', CurrentVolume: 1_100_000_000 }] },
      { ID: UB, Company: 'Fixture B', DestinationList: [{ AccountID: 'acc-b2', CurrentVolume: 2_000_000_000 }] },
    ],
    accounts: [{ AccountID: 'acc-b2', StorageType: 'BackblazeB2' }],
    licenses: [
      { ID: '00000000-0000-4000-800d-000000000001', LicenseType: 'Desktop', IsTaken: true, IsTrial: false, UserID: UA },
      { ID: '00000000-0000-4000-800d-000000000002', LicenseType: 'Server', IsTaken: true, IsTrial: false, UserID: UB },
      { ID: '00000000-0000-4000-800d-000000000003', LicenseType: 'Server', IsTaken: 'yes', IsTrial: false, UserID: UB },
    ],
  };
}

function fakeBackup(data: Fixture) {
  const backup = {
    listCompanies: vi.fn(async () => [{ id: A, name: 'Fixture A' }, { id: B, name: 'Fixture B' }]),
    read: vi.fn(async (path: string, request: { method?: 'GET' | 'PUT'; json?: object } = {}) => {
      if (path === '/api/Users') return data.users;
      if (path === '/api/Accounts') return data.accounts;
      if (path === '/api/Licenses?isAvailable=false') return data.licenses;
      if (path === '/api/Billing/Details') {
        const { UserID } = request.json as { UserID: string };
        return { UserID, UserDetailList: [{ AccountID: 'acc-b2', SizeBackup: 3_000_000_000 }] };
      }
      throw new Error(`unexpected read ${path}`);
    }),
  };
  return backup;
}

const billingCalls = (backup: ReturnType<typeof fakeBackup>) =>
  backup.read.mock.calls.filter(([path]) => path === '/api/Billing/Details').map(([, request]) => request?.json);

function request(streamKey: string, overrides: Partial<MarketplaceReaderRequest> = {}): MarketplaceReaderRequest {
  return {
    tenant: 'tenant-1',
    connection: {
      connectionId: 'connection-1',
      providerKey: 'msp360',
      contractVersion: '1.0',
      displayName: 'MSP360',
      credentialSecretRefs: MSP360_MARKETPLACE_SECRET_REFS,
      config: {},
    },
    accountScope: SCOPE,
    providerNamespace: MSP360_MARKETPLACE_NAMESPACE,
    streamKey,
    checkpoint: null,
    pageSize: 100,
    ...overrides,
  };
}

function setup(start = '2027-01-20T09:00:00Z') {
  let clock = new Date(start);
  const data = fixture();
  const backup = fakeBackup(data);
  const session: Msp360MarketplaceSession = { accountScope: SCOPE, connectionVersion: 'v1', backup };
  const loadSession = vi.fn(async () => session);
  const assertAccess = vi.fn(async () => {});
  const onRestart = vi.fn();
  const reader = createMsp360ConsumptionReader({ now: () => clock, loadSession, assertAccess, onRestart });
  return {
    data, backup, session, loadSession, assertAccess, reader, onRestart,
    advance: (ms: number) => { clock = new Date(clock.getTime() + ms); },
  };
}

const readerError = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(MarketplaceReaderError);
  return error as MarketplaceReaderError;
};

describe('MSP360 marketplace provider', () => {
  it('registers in a core registry and discovers capabilities without reading', () => {
    const provider = createMsp360MarketplaceProvider({ loadSession: () => { throw new Error('no I/O'); } });
    const registry = createMarketplaceProviderRegistry();
    registry.register(provider);
    const [capabilities] = registry.discoverCapabilities('msp360');
    expect(capabilities.streams.map(({ streamKey }) => streamKey)).toEqual(['balances', 'assignments', 'usage', 'storage_pools']);
    expect(capabilities.credentialRequirements.map(({ key }) => key)).toEqual(Object.keys(MSP360_MARKETPLACE_SECRET_REFS));
    expect(assertZeroIoCapabilityDiscovery(provider).passed).toBe(true);
  });

  it('derives the account scope from the login without keeping the username', () => {
    expect(SCOPE).toMatch(/^login-[0-9a-f]{16}$/);
    expect(msp360MarketplaceAccountScope('  FIXTURE@example.test ')).toBe(SCOPE);
    expect(msp360MarketplaceAccountScope('other@example.test')).not.toBe(SCOPE);
    expect(SCOPE).not.toContain('fixture');
  });

  it('bootstraps once per registry and surfaces a different msp360 registration', () => {
    const registry = createMarketplaceProviderRegistry();
    const first = registerMsp360MarketplaceProvider(registry);
    expect(registerMsp360MarketplaceProvider(registry)).toBe(first);
    expect(registry.listProviders()).toHaveLength(1);

    const foreign = createMarketplaceProviderRegistry();
    foreign.register(createMsp360MarketplaceProvider());
    expect(() => registerMsp360MarketplaceProvider(foreign)).toThrow(/different Marketplace provider/);
  });
});

describe('MSP360 consumption reader', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => { ctx = setup(); });

  it('pages a stream with bounded cursors and returns row rejections on the first page only', async () => {
    const first = await ctx.reader.readPage(request('balances', { pageSize: 4 }));
    expect(first.records).toHaveLength(4);
    expect(first.completeness).toBe('partial');
    expect(first.coverage).toEqual({ accountScope: SCOPE, providerNamespace: 'mbs-v2', streamKey: 'balances', authoritative: true });
    expect(first.nextCheckpoint).toMatch(/^msp360\.v1:[0-9a-f]{16}:4$/);
    expect(first.rowRejections.map(({ field }) => field)).toEqual(['IsTaken']);

    const second = await ctx.reader.readPage(request('balances', { pageSize: 4, checkpoint: first.nextCheckpoint }));
    expect(second.records).toHaveLength(2);
    expect(second.completeness).toBe('complete');
    expect(second.nextCheckpoint).toBeNull();
    expect(second.rowRejections).toEqual([]);
    expect([...first.records, ...second.records].map(({ subject, measure }) => `${subject.externalId}/${measure}`))
      .toEqual(expect.arrayContaining(['pool:Desktop/taken_seats', 'pool:Server/trial_seats']));
  });

  it('reads the Backup API once for every stream of one sync', async () => {
    for (const stream of ['balances', 'assignments', 'usage', 'storage_pools']) {
      const page = await ctx.reader.readPage(request(stream));
      expect(page.records.length).toBeGreaterThan(0);
    }
    expect(ctx.backup.listCompanies).toHaveBeenCalledTimes(1);
    expect(ctx.backup.read).toHaveBeenCalledTimes(3);
    expect(ctx.assertAccess).toHaveBeenCalledTimes(4);
  });

  it('resumes a cursor on an unchanged re-read and restarts non-authoritatively when the list changed', async () => {
    const first = await ctx.reader.readPage(request('balances', { pageSize: 4 }));
    ctx.advance(6 * 60_000);
    const resumed = await ctx.reader.readPage(request('balances', { pageSize: 4, checkpoint: first.nextCheckpoint }));
    expect(ctx.backup.listCompanies).toHaveBeenCalledTimes(2);
    expect(resumed.records).toHaveLength(2);
    expect(resumed.coverage.authoritative).toBe(true);

    ctx.advance(6 * 60_000);
    ctx.data.licenses[0].IsTaken = false;
    const restarted = await ctx.reader.readPage(request('balances', { pageSize: 4, checkpoint: first.nextCheckpoint }));
    expect(restarted.records).toHaveLength(4);
    expect(restarted.records[0].subject.externalId).toBe('pool:Desktop');
    expect(restarted.completeness).toBe('unknown');
    expect(ctx.onRestart).toHaveBeenCalledTimes(1);
    expect(restarted.coverage.authoritative).toBe(false);
    expect(restarted.rowRejections).toHaveLength(1);
    expect(restarted.nextCheckpoint).toMatch(/:4$/);
    expect(restarted.nextCheckpoint).not.toBe(first.nextCheckpoint);

    for (const checkpoint of ['garbage', 'msp360.v1:0123456789abcdef:0', 'msp360.v1:0123456789abcdef:999']) {
      const page = await ctx.reader.readPage(request('balances', { pageSize: 4, checkpoint }));
      expect(page.completeness).toBe('unknown');
      expect(page.records[0].subject.externalId).toBe('pool:Desktop');
    }
  });

  it('finalizes the previous month on days 1-5, reading Billing/Details only for covered companies', async () => {
    expect(msp360MonthsToFinalize(new Date('2027-01-03T00:00:00Z'))).toEqual(['2026-12']);
    expect(msp360MonthsToFinalize(new Date('2027-03-05T23:59:59Z'))).toEqual(['2027-02']);
    expect(msp360MonthsToFinalize(new Date('2027-03-06T00:00:00Z'))).toEqual([]);

    const config = {
      msp360Coverage: {
        version: 1,
        defaults: { license: {}, storage: {} },
        companies: { [A]: { license: {}, storage: { BackblazeB2: true } }, [B]: { license: { Server: true }, storage: {} } },
        autoBind: false,
      },
    };
    const early = setup('2027-01-03T09:00:00Z');
    const usage = await early.reader.readPage(request('usage', { connection: { ...request('usage').connection, config } }));
    expect(billingCalls(early.backup)).toEqual([{ Date: '2026-12-01T00:00:00', UserID: UA }]);
    expect(usage.records.filter(({ measure }) => measure === 'storage_monthly').map(({ subject }) => subject.externalId))
      .toEqual([`storage_usage:${A}:BackblazeB2:storage_monthly:2026-12`]);

    await ctx.reader.readPage(request('usage', { connection: { ...request('usage').connection, config } }));
    expect(billingCalls(ctx.backup)).toEqual([]);
  });

  it('rejects a changed login before reading anything', async () => {
    ctx.session.accountScope = msp360MarketplaceAccountScope('someone-else@example.test');
    const error = await readerError(ctx.reader.readPage(request('balances')));
    expect(error.code).toBe('invalid_credentials');
    expect(error.message).toMatch(/Disconnect MSP360/);
    expect(ctx.backup.listCompanies).not.toHaveBeenCalled();
  });

  it('refuses missing, extra and repointed credential references before loading a session', async () => {
    for (const refs of [{}, { ...MSP360_MARKETPLACE_SECRET_REFS, extra: 'unknown' }, { ...MSP360_MARKETPLACE_SECRET_REFS, msp360_backup_api_username: 'other' }]) {
      const connection = { ...request('balances').connection, credentialSecretRefs: refs };
      expect((await readerError(ctx.reader.readPage(request('balances', { connection })))).code).toBe('invalid_credentials');
    }
    expect(ctx.loadSession).not.toHaveBeenCalled();
  });

  it('refuses unknown streams and lost entitlement before loading the session', async () => {
    const unsupported = await readerError(ctx.reader.readPage(request('catalog')));
    expect(unsupported.code).toBe('unsupported_measure');

    ctx.assertAccess.mockRejectedValueOnce(new Error('tier'));
    await expect(ctx.reader.readPage(request('balances'))).rejects.toThrow('tier');
    expect(ctx.loadSession).not.toHaveBeenCalled();
  });

  it.each([
    [new Msp360Error('backup', 'authentication', 'login failed', 401), 'invalid_credentials'],
    [new Msp360Error('backup', 'configuration', 'no credentials'), 'invalid_credentials'],
    [new Msp360Error('backup', 'rate-limited', 'slow down', 429), 'retryable'],
    [new Msp360Error('backup', 'request', 'unavailable', 503), 'retryable'],
    [new Msp360Error('backup', 'request', 'network'), 'retryable'],
  ])('maps %s to %s and never caches the failed read', async (failure, code) => {
    ctx.backup.listCompanies.mockRejectedValueOnce(failure);
    expect((await readerError(ctx.reader.readPage(request('balances')))).code).toBe(code);
    await expect(ctx.reader.readPage(request('balances'))).resolves.toMatchObject({ completeness: 'complete' });
    expect(ctx.backup.listCompanies).toHaveBeenCalledTimes(2);
  });

  it('lets drift and client errors fail the page as they are', async () => {
    const drift = new Msp360Error('backup', 'invalid-response', 'unreadable');
    ctx.backup.listCompanies.mockRejectedValueOnce(drift);
    await expect(ctx.reader.readPage(request('balances'))).rejects.toBe(drift);
    const notFound = new Msp360Error('backup', 'request', 'not found', 404);
    ctx.backup.listCompanies.mockRejectedValueOnce(notFound);
    await expect(ctx.reader.readPage(request('balances'))).rejects.toBe(notFound);
  });

  it('fails on unreadable coverage instead of guessing', async () => {
    const connection = { ...request('usage').connection, config: { msp360Coverage: { version: 2 } } };
    await expect(ctx.reader.readPage(request('usage', { connection }))).rejects.toThrow(/coverage settings are unreadable/);
  });
});
