import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { searchServiceCatalogForPicker } from '@alga-psa/billing/actions/serviceActions';
import { syncRecurringServicePeriodsForContractLine } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import {
  computeMarketplaceBoundInvoiceVersionStamp, createContractItemBinding, listPoolAllocationShares,
  closeContractItemBinding, listContractItemBindings,
  readClientSafeInvoiceEvidenceSnapshot, readInternalInvoiceEvidenceSnapshot,
  updateMarketplaceConnectionConfig, updateMarketplaceSourceStatus,
  createMarketplaceProviderRegistry, runMarketplaceCoverageTemporalConformance,
  runMarketplaceReader, runMarketplaceReaderConformance, upsertPoolMapping, type MarketplaceReaderRequest,
} from '@ee/lib/integrations/marketplace';
import { createMsp360MarketplaceProvider } from '@ee/lib/integrations/msp360/marketplace/adapter';
import type { Msp360MarketplaceBackup } from '@ee/lib/integrations/msp360/marketplace/consumption';
import { MSP360_MARKETPLACE_NAMESPACE, MSP360_MARKETPLACE_SECRET_REFS, msp360MarketplaceAccountScope } from '@ee/lib/integrations/msp360/marketplace/identity';
import { loadMsp360MarketplaceSettings, saveMsp360MarketplaceCoverage } from '@ee/lib/integrations/msp360/marketplace/settings';
import { syncMsp360Marketplace } from '@ee/lib/integrations/msp360/marketplace/sync';
import { loadMsp360Pricing, saveMsp360Pricing } from '@ee/lib/integrations/msp360/marketplace/pricing';
import { msp360PricingViewSchema } from '../../../server/src/lib/api/schemas/msp360Pricing';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../server/test-utils/dbConfig';
import { describeWithDb } from '../../../server/test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../server/test-utils/testDataFactory';
import { getSecret } from '../../../server/src/lib/utils/getSecret';
import { grantUserPermissions } from '../../../server/test-utils/rbacTestHelpers';
import { seedBillingCycle } from '../../../server/test-utils/billingProfileTestHelpers';
import {
  ensureDefaultBillingSettings, generateInvoiceForCycle, setupClientTaxConfiguration, unwrapInvoiceResult,
} from '../../../server/test-utils/billingTestHelpers';
import { useNativeCoManagedVerdict } from '../../../shared/workflow/runtime/actions/__tests__/helpers/nativeCoManagedVerdict';

const context = vi.hoisted(() => ({ db: null as Knex | null, tenant: '', userId: '' }));
vi.mock('@alga-psa/auth', async (original) => ({
  ...await original<typeof import('@alga-psa/auth')>(),
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action({ tenant: context.tenant, user_id: context.userId, user_type: 'internal' }, { tenant: context.tenant }, ...args),
}));
vi.mock('@enterprise/lib/integrations/marketplace', async () => import('@ee/lib/integrations/marketplace'));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTenantTierAccess: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => context.db,
  createTenantKnex: async (tenant = context.tenant) => ({ knex: context.db, tenant }),
}));
vi.mock('@shared/db/admin.js', () => ({ getAdminConnection: async () => context.db }));
vi.mock('@alga-psa/db/admin', async (original) => ({
  ...await original<typeof import('@alga-psa/db/admin')>(), getAdminConnection: async () => context.db,
}));
vi.mock('@alga-psa/event-bus/publishers', async (original) => ({
  ...await original<typeof import('@alga-psa/event-bus/publishers')>(),
  publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(), publishBuiltWorkflowPayload: vi.fn(),
}));

const companyA = randomUUID();
const companyB = randomUUID();
const accountScope = msp360MarketplaceAccountScope('synthetic@example.test');
const observed = '2026-12-01T00:00:00.000Z';
const databaseName = `msp360_${randomUUID().replaceAll('-', '')}`;

function directory() {
  const licenses = Array.from({ length: 45 }, (_, i) => ({
    ID: `license-${i}`, LicenseType: 'FixtureSeat', IsTrial: i >= 40,
    IsTaken: i < 36 || i >= 40, UserID: i < 20 || i >= 40 ? 'a' : i < 36 ? 'b' : null,
  }));
  const backup: Msp360MarketplaceBackup = {
    listCompanies: async () => [{ id: companyA, name: 'Alpha' }, { id: companyB, name: 'Beta' }],
    async read(route, options) {
      switch (route) {
        case '/api/Users': return [
          { ID: 'a', Company: 'Alpha', DestinationList: [{ AccountID: 'b2', CurrentVolume: 1_100_000_000 }] },
          { ID: 'b', Company: 'Beta', DestinationList: [{ AccountID: 'b2', CurrentVolume: 2_000_000_000 }] },
        ];
        case '/api/Accounts': return [{ AccountID: 'b2', StorageType: 'BackblazeB2' }];
        case '/api/Licenses?isAvailable=false': return licenses;
        case '/api/Billing/Details': return {
          UserID: options?.json && 'UserID' in options.json ? options.json.UserID : null,
          UserDetailList: [{ AccountID: 'b2', SizeBackup: 1_200_000_000 }, { AccountID: 'unknown', SizeBackup: 5_000_000_000 }],
        };
        default: throw new Error(`Unexpected fixture read: ${route}`);
      }
    },
  };
  return { backup, licenses, accountScope, connectionVersion: 'fixture' };
}

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
describeDb('MSP360 Marketplace on migrated PostgreSQL', () => {
  useNativeCoManagedVerdict();
  let db: Knex;
  let migrationsDir: string;
  beforeAll(async () => {
    const root = path.resolve(__dirname, '../../..');
    migrationsDir = fs.mkdtempSync(path.join(root, 'server/.ee-marketplace-msp360-'));
    for (const dir of ['server/migrations', 'ee/server/migrations']) {
      fs.cpSync(path.join(root, dir), migrationsDir, { recursive: true, filter: src => path.basename(src) !== '__tests__' });
    }
    db = await createTestDbConnection({ databaseName, migrationsDir, runSeeds: false });
    context.db = db;
  }, 300_000);

  afterAll(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await db?.destroy();
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres', database: 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN'),
      },
    });
    try {
      await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    } finally {
      await admin.destroy();
      if (migrationsDir) fs.rmSync(migrationsDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('passes core reader and temporal conformance with separate synthetic logins for each test scope', async () => {
    const tenantA = await createTenant(db, 'MSP360 A');
    const tenantB = await createTenant(db, 'MSP360 B');
    const provider = createMsp360MarketplaceProvider();
    const session = directory();
    const options = {
      conn: db, pageSize: 2, providerNamespace: MSP360_MARKETPLACE_NAMESPACE,
      provider: {
        ...provider,
        readers: {
          consumption: {
            kind: 'consumption' as const,
            readPage(request: MarketplaceReaderRequest) {
              const reader = createMsp360MarketplaceProvider({
                now: () => new Date(observed), assertAccess: async () => {},
                loadSession: async () => ({ ...session, accountScope: request.accountScope }),
              }).readers.consumption!;
              // The conformance harness supplies its own synthetic secret names.
              return reader.readPage({ ...request, connection: { ...request.connection, credentialSecretRefs: MSP360_MARKETPLACE_SECRET_REFS } });
            },
          },
        },
      },
    };
    await runMarketplaceReaderConformance({ ...options, tenantA, tenantB });
    await runMarketplaceCoverageTemporalConformance({ ...options, tenant: tenantA });
  }, 60_000);

  function fixtureSync(tenant: string, actorUserId: string, session: ReturnType<typeof directory>) {
    return (scheduled = false) => syncMsp360Marketplace({
      knex: db, tenant, actorUserId: scheduled ? null : actorUserId, scheduled,
      deps: {
        loadSession: async () => session, registerDefault: () => {},
        createRegistry: (onSnapshot, onRestart) => {
          const registry = createMarketplaceProviderRegistry();
          registry.register(createMsp360MarketplaceProvider({
            loadSession: async () => session, assertAccess: async () => {}, onSnapshot, onRestart,
          }));
          return registry;
        },
        runReader: input => runMarketplaceReader({ ...input, resolveSecret: async () => 'synthetic-fixture' }),
      },
    });
  }

  async function fixedLine(tenant: string, clientId: string, serviceId: string, quantity: number, start: string) {
    const scoped = tenantDb(db, tenant);
    const contractId = randomUUID();
    const clientContractId = randomUUID();
    const contractLineId = randomUUID();
    const configId = randomUUID();
    await scoped.table('contracts').insert({
      tenant, contract_id: contractId, contract_name: contractId, billing_frequency: 'monthly',
      is_active: true, status: 'active', is_template: false, currency_code: 'USD', owner_client_id: clientId,
    });
    await scoped.table('client_contracts').insert({
      tenant, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId,
      start_date: start, is_active: true, status: 'pending',
    });
    await scoped.table('contract_lines').insert({
      tenant, contract_line_id: contractLineId, contract_id: contractId, contract_line_name: contractLineId,
      contract_line_type: 'Fixed', billing_frequency: 'monthly', is_active: true, billing_timing: 'advance',
      enable_proration: true, cadence_owner: 'client',
    });
    const item = { tenant, contract_line_id: contractLineId, service_id: serviceId, quantity, custom_rate: 3100 };
    await scoped.table('contract_line_services').insert(item);
    await scoped.table('contract_line_service_configuration').insert({ ...item, config_id: configId, configuration_type: 'Fixed' });
    await scoped.table('contract_line_service_fixed_config').insert({
      tenant, config_id: configId, base_rate: 0, pricing_basis: 'unit', rate_provenance: 'custom', base_rate_basis: 'per_unit',
    });
    return { clientContractId, contractLineId, configId, serviceId };
  }

  it('delegates only unique matching lines, prefers a monthly share and respects binding history', async () => {
    const tenant = await createTenant(db, 'MSP360 optional binding');
    const scoped = tenantDb(db, tenant);
    const actor = await createUser(db, tenant);
    Object.assign(context, { tenant, userId: actor });
    vi.stubEnv('EDITION', 'enterprise');
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', tenant);
    vi.setSystemTime(new Date(observed));
    const session = directory();
    const sync = fixtureSync(tenant, actor, session);
    const a = await createClient(db, tenant, 'Alpha');
    const b = await createClient(db, tenant, 'Beta');
    const e = await createClient(db, tenant, 'Echo');
    const companyE = randomUUID();
    const companies = await session.backup.listCompanies();
    session.backup.listCompanies = vi.fn(async () => companies);
    const originalRead = session.backup.read.bind(session.backup);
    let emptyReport = false;
    let s3Reading: 'absent' | 'malformed' | 'available' = 'absent';
    session.backup.read = async (route, input) => {
      if (route === '/api/Accounts') return [
        { AccountID: 'b2', StorageType: 'BackblazeB2' }, { AccountID: 's3', StorageType: 'AmazonS3' },
      ];
      if (route === '/api/Users') return [
        { ID: 'a', Company: 'Alpha', DestinationList: [{ AccountID: 'b2', CurrentVolume: 1_100_000_000 }] },
        { ID: 'b', Company: 'Beta', DestinationList: [{ AccountID: 'b2', CurrentVolume: 2_000_000_000 }, { AccountID: 's3', CurrentVolume: 1 }] },
        ...(companies.length === 3 ? [{ ID: 'e', Company: 'Echo', DestinationList: [{ AccountID: 'b2', CurrentVolume: 1 }] }] : []),
      ];
      if (route === '/api/Billing/Details' && input?.json && 'UserID' in input.json) {
        const user = input.json.UserID;
        if (emptyReport) return { UserID: user, UserDetailList: [] };
        if (user === 'b') return { UserID: user, UserDetailList: [
          { AccountID: 'b2', SizeBackup: 999_999_999 },
          ...(s3Reading === 'absent' ? [] : [{ AccountID: 's3', SizeBackup: s3Reading === 'malformed' ? 'invalid' : 4_000_000_000 }]),
        ] };
      }
      return originalRead(route, input);
    };
    const integration_id = randomUUID();
    await scoped.table('rmm_integrations').insert({ tenant, integration_id, provider: 'msp360', is_active: false });
    await scoped.table('rmm_organization_mappings').insert([
      { tenant, integration_id, external_organization_id: companyA, client_id: a },
      { tenant, integration_id, external_organization_id: companyB, client_id: b },
      { tenant, integration_id, external_organization_id: companyE, client_id: e },
    ]);
    const { connectionId } = await sync();
    async function save(enabled: boolean) {
      const { connection, coverage } = await loadMsp360MarketplaceSettings(db, tenant);
      if (!connection) throw new Error('Missing Marketplace connection');
      coverage.companies[companyA].license.FixtureSeat = true;
      coverage.companies[companyB].license.FixtureSeat = true;
      coverage.companies[companyA].storage.BackblazeB2 = true;
      coverage.companies[companyB].storage.BackblazeB2 = true;
      coverage.companies[companyB].storage.AmazonS3 = true;
      coverage.defaults.storage.BackblazeB2 = true;
      coverage.autoBind = enabled;
      await saveMsp360MarketplaceCoverage(db, tenant, {
        coverage, expectedVersion: connection.version, expectedUpdatedAt: connection.updatedAt,
      }, actor);
    }
    await expect(save(true)).rejects.toMatchObject({ code: 'invalid_coverage' });
    await grantUserPermissions(db, tenant, actor, [
      { resource: 'system_settings', action: 'update' }, { resource: 'billing', action: 'update' },
    ]);
    await save(false);
    await sync();
    const type = randomUUID();
    await scoped.table('service_types').insert({ tenant, id: type, name: 'Backup', is_active: true, order_number: 1 });
    const product = (unit: string, name = unit) => db.transaction(trx => createProductCore(trx, tenant, {
      service_name: `Backup ${name}`, unit_of_measure: unit, sku: `MSP-${name}`, custom_service_type_id: type,
      currency_code: 'USD', cost_currency: 'USD', default_rate: 3100,
    }));
    const storage = await product('GB');
    const s3 = await product('GB', 'S3');
    const seat = await product('seat');
    async function map(external_id: string, serviceId: string, unitOfMeasure: string) {
      const row = await scoped.table('marketplace_external_identities').where({ connection_id: connectionId, external_id }).first();
      return upsertPoolMapping(db, tenant, { connectionId, serviceId, unitOfMeasure, externalIdentityId: row.identity_id });
    }
    const seats = await map('pool:FixtureSeat', seat.serviceId, 'seat');
    await map('storage_pool:BackblazeB2:storage_monthly', storage.serviceId, 'GB');
    await map('storage_pool:BackblazeB2:storage_current', storage.serviceId, 'GB');
    await map('storage_pool:AmazonS3:storage_current', s3.serviceId, 'GB');
    const line = (clientId: string, serviceId: string) => fixedLine(tenant, clientId, serviceId, 1, '2026-11-01');
    const manual = await line(a, seat.serviceId);
    await createContractItemBinding(db, tenant, {
      ...manual, subjectMappingId: seats.subject_mapping_id, quantityAuthority: 'assigned', measure: 'assigned_seats',
      unitOfMeasure: 'seat', effectiveStart: observed, boundBy: 'operator',
    });
    await line(a, storage.serviceId);
    const extra = await line(a, storage.serviceId);
    await line(b, storage.serviceId);
    await line(b, storage.serviceId);
    await line(b, seat.serviceId);
    await sync();
    expect(await listContractItemBindings(db, tenant)).toHaveLength(1);
    await save(true);
    companies.push({ id: companyE, name: 'Echo' });
    const ambiguous = await sync();
    expect(ambiguous.discovery?.newCompanies).toBe(1);
    expect(ambiguous.warnings.map(w => w.code)).not.toContain('pricing_refresh_failed');
    const prices = await loadMsp360Pricing(db, tenant, accountScope, true, false);
    expect(prices.licenses.find(item => item.licenseType === 'FixtureSeat')?.syncedQuantity).toBe(36);
    expect(ambiguous.warnings.filter(w => w.code === 'binding_review').map(w => w.params)).toEqual(expect.arrayContaining([
      { companyId: companyA, type: 'BackblazeB2' }, { companyId: companyB, type: 'BackblazeB2' },
      { companyId: companyB, type: 'AmazonS3' }, { companyId: companyE, type: 'BackblazeB2' },
    ]));
    expect(ambiguous.automaticBindingsCreated).toBe(1);
    expect(await listContractItemBindings(db, tenant, { clientId: b })).toMatchObject([{
      service_id: seat.serviceId, measure: 'assigned_seats', quantity_authority: 'assigned', bound_by: 'msp360-auto-bind',
    }]);
    await scoped.table('contract_lines').where({ contract_line_id: extra.contractLineId }).update({ is_active: false });
    await line(b, s3.serviceId);
    await scoped.table('users').where({ user_id: actor }).update({ is_inactive: true });
    vi.mocked(session.backup.listCompanies).mockClear();
    await expect(sync(true)).rejects.toMatchObject({ code: 'invalid_coverage' });
    expect(session.backup.listCompanies).not.toHaveBeenCalled();
    expect(await listContractItemBindings(db, tenant)).toHaveLength(2);
    await scoped.table('users').where({ user_id: actor }).update({ is_inactive: false });
    await scoped.table('service_catalog').where({ service_id: storage.serviceId }).update({ unit_of_measure: 'TB' });
    s3Reading = 'malformed';
    const held = await sync();
    expect(held.automaticBindingsCreated).toBe(0);
    expect(held.warnings).toContainEqual({ code: 'binding_review', params: { companyId: companyB, type: 'AmazonS3' } });
    s3Reading = 'absent';
    await scoped.table('service_catalog').where({ service_id: storage.serviceId }).update({ unit_of_measure: 'GB' });
    const bound = await sync(true);
    expect(bound.automaticBindingsCreated).toBe(2);
    expect(bound.warnings.filter(w => w.code === 'binding_review')).toHaveLength(2);
    const bindings = await listContractItemBindings(db, tenant);
    expect(bindings).toHaveLength(4);
    expect(bindings.find(row => row.contract_line_id === manual.contractLineId)?.bound_by).toBe('operator');
    const monthly = bindings.find(row => row.measure === 'storage_monthly');
    expect(monthly).toMatchObject({
      client_id: a, bound_by: 'msp360-auto-bind', quantity_authority: 'assigned', metadata: { coverageVersion: expect.any(String) },
    });
    expect(bindings.find(row => row.measure === 'storage_current')).toMatchObject({
      client_id: b, service_id: s3.serviceId, metadata: { measureReason: 'monthly_unavailable' },
    });
    if (!monthly) throw new Error('Monthly binding not found');
    emptyReport = true;
    const missingMonth = await sync();
    expect(missingMonth.automaticBindingsCreated).toBe(0);
    expect(missingMonth.warnings).toContainEqual({ code: 'binding_review', params: { companyId: companyA, type: 'BackblazeB2' } });
    await closeContractItemBinding(db, tenant, { bindingId: monthly.binding_id, effectiveEnd: '2026-12-02T00:00:00Z' });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    emptyReport = false;
    s3Reading = 'available';
    expect((await sync()).automaticBindingsCreated).toBe(0);
    await map('storage_pool:AmazonS3:storage_monthly', s3.serviceId, 'GB');
    expect((await sync()).automaticBindingsCreated).toBe(0);
    vi.setSystemTime(new Date('2026-12-10T00:00:00Z'));
    await line(e, storage.serviceId);
    expect((await sync()).automaticBindingsCreated).toBe(1);
    expect(await listContractItemBindings(db, tenant, { clientId: e })).toMatchObject([{ measure: 'storage_monthly' }]);
    const approved = await scoped.table('marketplace_connections').where({ connection_id: connectionId }).first('config');
    await updateMarketplaceConnectionConfig(db, tenant, connectionId, {
      config: { ...approved.config, msp360Coverage: { ...approved.config.msp360Coverage, defaults: { license: {}, storage: {} } } },
    });
    await expect(sync(true)).rejects.toMatchObject({ code: 'invalid_coverage' });
    await save(false);
    expect((await sync()).automaticBindingsCreated).toBeUndefined();
    expect(await listContractItemBindings(db, tenant)).toHaveLength(5);
    const current = await scoped.table('marketplace_connections').where({ connection_id: connectionId }).first('config');
    await updateMarketplaceConnectionConfig(db, tenant, connectionId, {
      config: { ...current.config, msp360Coverage: { ...current.config.msp360Coverage, autoBind: true } },
    });
    await expect(sync(true)).rejects.toMatchObject({ code: 'invalid_coverage' });
  }, 60_000);

  it('creates unpriced quote products once, retains dated costs and never catalogs overhead or invents usage', async () => {
    const tenant = await createTenant(db, 'MSP360 pricing');
    const scoped = tenantDb(db, tenant);
    const actor = await createUser(db, tenant);
    Object.assign(context, { tenant, userId: actor });
    await grantUserPermissions(db, tenant, actor, [{ resource: 'service', action: 'read' }]);
    vi.stubEnv('EDITION', 'enterprise');
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', tenant);
    const session = directory();
    const organization = 'SharePoint / Teams / Shared Drives';
    const admin = 'RMM (per administrator)';
    for (const type of [organization, admin]) {
      session.licenses.push({ ...session.licenses[0], LicenseType: type, ID: randomUUID() });
    }
    const sync = fixtureSync(tenant, actor, session);
    vi.setSystemTime(new Date(observed));
    expect((await sync()).completed).toBe(true);
    const serviceTypeId = randomUUID();
    await scoped.table('service_types').insert({ tenant, id: serviceTypeId, name: 'Licenses', is_active: true, order_number: 1 });
    const read = () => loadMsp360Pricing(db, tenant, accountScope, true, true);
    const view = msp360PricingViewSchema.parse(await read());
    expect(view.serviceTypes).toContainEqual({ id: serviceTypeId, name: 'Licenses' });
    const row = (type: string) => view.licenses.find(item => item.licenseType === type)!;
    expect(row(organization)).toMatchObject({ scope: 'organization', syncedQuantity: 1 });
    expect(row(admin)).toMatchObject({ scope: 'administrator', syncedQuantity: 1 });
    const quote = { currency: 'EUR', period: 'monthly', listUnitCost: '8.5', effectiveFrom: '2026-12-01', tiers: [] };
    const change = { licenseType: 'VM Server', expectedVersion: row('VM Server').version, serviceTypeId, quote };
    const save = (input: unknown, canCreate = true) => saveMsp360Pricing(db, tenant, accountScope, actor, input, canCreate);
    await expect(save(change, false)).rejects.toMatchObject({ code: 'catalog_denied' });
    await expect(save({ ...change, serviceTypeId: randomUUID() })).rejects.toMatchObject({ code: 'invalid_pricing' });
    await expect(loadMsp360Pricing(db, tenant, 'other', true, true)).rejects.toMatchObject({ code: 'scope_changed' });
    const writes = await Promise.allSettled([save(change), save(change)]);
    expect(writes.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(writes).toContainEqual(expect.objectContaining({ reason: expect.objectContaining({ code: 'pricing_conflict' }) }));
    const created = (await read()).licenses.find(item => item.licenseType === change.licenseType)!;
    const revised = await save({
      ...change, expectedVersion: created.version,
      quote: { ...quote, effectiveFrom: '2027-01-01', listUnitCost: '9.75' },
    });
    expect(revised.licenses.find(item => item.licenseType === change.licenseType)).toMatchObject({
      history: [quote, { listUnitCost: '9.75' }], active: quote, productId: created.productId, syncedQuantity: null,
    });
    for (const licenseType of [admin, 'Premium Support']) {
      const saved = await save({
        licenseType, expectedVersion: row(licenseType).version,
        quote: licenseType === admin ? quote : { ...quote, period: 'one_time', quantityOverride: 1 },
      }, false);
      const overhead = saved.licenses.find(item => item.licenseType === licenseType)!;
      expect(overhead.productId).toBeNull();
      expect(await scoped.table('marketplace_offer_costs').where({ supplier_offer_id: overhead.supplierOfferId }).first())
        .toMatchObject({ unit_cost: '8.500000', unit: overhead.scope });
    }
    expect(await scoped.table('service_catalog').where({ custom_service_type_id: serviceTypeId })).toMatchObject([{
      service_id: created.productId, sku: 'MSP360:VM Server', is_license: true, default_rate: null, item_kind: 'product',
    }]);
    expect(await searchServiceCatalogForPicker({ search: 'MSP360', currency_code: 'EUR', is_active: true })).toMatchObject({
      totalCount: 1,
      items: [{ service_id: created.productId, service_name: 'MSP360 VM Server', item_kind: 'product', currency_rate: null }],
    });
    expect((await loadMsp360MarketplaceSettings(db, tenant)).discovery?.licenseTypes).toEqual(['FixtureSeat', organization]);
    const linkedProduct = () => scoped.table('service_catalog').where({ service_id: created.productId });
    await linkedProduct().update({ is_active: false });
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
    const held = await sync();
    expect(held.completed).toBe(true);
    expect(held.warnings.map(w => w.code)).toContain('pricing_refresh_failed');
    const stale = await read();
    expect(stale.observedAt).toBeNull();
    expect(stale.licenses.find(item => item.licenseType === admin)?.syncedQuantity).toBeNull();
    await linkedProduct().update({ is_active: true });
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    expect((await sync()).pools).toEqual([]);
    expect((await read()).licenses.find(item => item.licenseType === admin)?.syncedQuantity).toBe(1);
    const current = await scoped.table('marketplace_offer_costs').where({ supplier_offer_id: created.supplierOfferId })
      .whereNull('effective_end').first();
    expect(current).toMatchObject({ unit_cost: '9.750000', effective_start: new Date('2027-01-01T00:00:00Z') });
    vi.useRealTimers();
  }, 60_000);

  it('persists coverage, prorates a release once and protects the issued invoice on replay', async () => {
    const tenant = await createTenant(db, 'MSP360 billing');
    const scoped = tenantDb(db, tenant);
    const actorUserId = await createUser(db, tenant);
    Object.assign(context, { tenant, userId: actorUserId });
    vi.stubEnv('EDITION', 'enterprise');
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', tenant);
    await grantUserPermissions(db, tenant, actorUserId, [
      { resource: 'invoice', action: 'create' }, { resource: 'invoice', action: 'update' }, { resource: 'billing', action: 'read' },
    ]);
    const clientId = await createClient(db, tenant, 'Client A');
    const session = directory();
    const sync = fixtureSync(tenant, actorUserId, session);
    vi.setSystemTime(new Date('2026-11-30T23:50:00Z'));
    await expect(sync(true)).rejects.toMatchObject({ code: 'not_set_up' });
    const first = await sync();
    expect(first.runs.map(run => run.failureMessage)).toEqual([null, null, null, null]);
    expect(first).toMatchObject({ created: true, completed: true, discovery: { companies: 2 }, pools: [] });
    expect(first.warnings.map(w => w.code)).toContain('no_rmm_integration');
    expect(first.warnings.map(w => w.code)).not.toContain('pricing_refresh_failed');
    const integration_id = randomUUID();
    await scoped.table('rmm_integrations').insert({ tenant, integration_id, provider: 'msp360', is_active: false });
    await scoped.table('rmm_organization_mappings').insert({ tenant, integration_id, external_organization_id: companyA, client_id: clientId });
    const view = await loadMsp360MarketplaceSettings(db, tenant);
    expect(view.companyClients[companyA].clientId).toBe(clientId);
    expect(view.coverage.companies[companyA].license).toEqual({});
    view.coverage.companies[companyA].license.FixtureSeat = true;
    view.coverage.companies[companyA].storage.BackblazeB2 = true;
    if (!view.connection) throw new Error('Missing discovered connection');
    const edit = { coverage: view.coverage, expectedUpdatedAt: view.connection.updatedAt, expectedVersion: view.connection.version };
    const invalid = structuredClone(edit);
    invalid.coverage.companies[companyB].license.FixtureSeat = true;
    await expect(saveMsp360MarketplaceCoverage(db, tenant, invalid)).rejects.toMatchObject({ code: 'invalid_coverage' });
    // Two submissions within the same millisecond must still conflict.
    await saveMsp360MarketplaceCoverage(db, tenant, edit);
    await expect(saveMsp360MarketplaceCoverage(db, tenant, edit)).rejects.toMatchObject({ code: 'coverage_conflict' });
    expect((await loadMsp360MarketplaceSettings(db, tenant)).coverage).toEqual(view.coverage);
    const typeId = randomUUID();
    await scoped.table('service_types').insert({ tenant, id: typeId, name: 'Backup', is_active: true, order_number: 1 });
    async function mapPool(externalId: string, unit: string) {
      const identity = await scoped.table('marketplace_external_identities')
        .where({ connection_id: first.connectionId, external_id: externalId }).first();
      const product = await db.transaction(trx => createProductCore(trx, tenant, {
        service_name: `Backup ${unit}`, sku: `MSP-${unit}`, custom_service_type_id: typeId,
        currency_code: 'USD', cost_currency: 'USD', default_rate: 3100,
      }));
      const mapping = await upsertPoolMapping(db, tenant, {
        serviceId: product.serviceId, connectionId: first.connectionId,
        externalIdentityId: identity.identity_id, unitOfMeasure: unit,
      });
      return { subjectMappingId: mapping.subject_mapping_id, serviceId: product.serviceId };
    }
    const seat = await mapPool('pool:FixtureSeat', 'seat');
    const prices = await loadMsp360Pricing(db, tenant, accountScope, true, false);
    const fixtureSeat = prices.licenses.find(row => row.licenseType === 'FixtureSeat')!;
    expect(fixtureSeat.syncedQuantity).toBe(36);
    const priced = await saveMsp360Pricing(db, tenant, accountScope, actorUserId, {
      licenseType: fixtureSeat.licenseType, expectedVersion: fixtureSeat.version,
      quote: {
        currency: 'USD', period: 'annual', listUnitCost: '120', effectiveFrom: '2026-11-30',
        tiers: [{ minimum: 36, discountPercent: 20, quotedUnitCost: '93' }],
      },
    }, false);
    const linked = priced.licenses.find(row => row.licenseType === 'FixtureSeat')!;
    expect(linked).toMatchObject({ productId: seat.serviceId, estimate: { monthlyUnitCost: '7.750000' } });
    expect(Number((await scoped.table('service_catalog').where({ service_id: seat.serviceId }).first()).default_rate)).toBe(3100);
    vi.setSystemTime(new Date(observed));
    const allocated = await sync();
    expect(allocated.pools).toMatchObject([{ status: 'allocated', created: 2 }]);
    const shares = await listPoolAllocationShares(db, tenant, seat.subjectMappingId, { asOf: observed });
    expect(shares).toEqual(expect.arrayContaining([
      expect.objectContaining({ client_id: clientId, quantity: '20.000000', allocation_status: 'unique' }),
      expect.objectContaining({ client_id: null, quantity: '16.000000', allocation_status: 'unallocated' }),
    ]));
    const monthly = await mapPool('storage_pool:BackblazeB2:storage_monthly', 'GB');
    const replay = await sync();
    expect(replay.pools).toMatchObject([{ unchanged: 2 }, { created: 1 }]);
    expect(await listPoolAllocationShares(db, tenant, monthly.subjectMappingId, { asOf: '2026-11-15T00:00:00Z' }))
      .toMatchObject([{ client_id: clientId, quantity: '2.000000' }]);

    vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
    Object.assign(session.licenses[0], { IsTaken: false, UserID: null });
    Object.assign(session.licenses[36], { IsTaken: true, UserID: 'a' });
    expect((await sync()).pools[0]).toMatchObject({ status: 'allocated', unchanged: 2 });
    vi.setSystemTime(new Date('2026-12-08T00:00:00Z'));
    const [replacementSeat] = session.licenses.splice(36, 1);
    expect((await sync()).pools[0].status).toBe('held');
    expect(await listPoolAllocationShares(db, tenant, seat.subjectMappingId)).toEqual(shares);
    session.licenses.splice(36, 0, replacementSeat);

    const start = '2026-12-01';
    const end = '2027-01-01';
    await scoped.table('clients').where({ client_id: clientId }).update({
      billing_cycle: 'monthly', is_tax_exempt: true, default_currency_code: 'USD',
    });
    const fixture = { db, tenantId: tenant, clientId } as Parameters<typeof ensureDefaultBillingSettings>[0];
    await ensureDefaultBillingSettings(fixture);
    await setupClientTaxConfiguration(fixture, { taxPercentage: 0 });
    const cycleId = randomUUID();
    await scoped.table('client_billing_settings').insert({
      tenant, client_id: clientId, billing_cycle_anchor_day_of_month: 1,
      zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false,
    });
    await seedBillingCycle(db, tenant, {
      billing_cycle_id: cycleId, tenant, client_id: clientId, billing_cycle: 'monthly',
      effective_date: start, period_start_date: start, period_end_date: end,
    });
    const { clientContractId, contractLineId, configId } = await fixedLine(tenant, clientId, seat.serviceId, 20, start);
    const binding = await createContractItemBinding(db, tenant, {
      ...seat, clientContractId, contractLineId, configId, quantityAuthority: 'assigned',
      measure: 'assigned_seats', unitOfMeasure: 'seat', effectiveStart: observed,
    });
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    Object.assign(session.licenses[19], { IsTaken: false, UserID: null });
    const release = await sync();
    expect(release.quantities).toMatchObject([{ bindingId: binding.binding_id, status: 'applied', totalAdjustmentCents: -1600 }]);
    expect((await sync()).quantities).toMatchObject([{ status: 'already_applied' }]);
    const costs = await scoped.table('marketplace_offer_costs').where({ supplier_offer_id: linked.supplierOfferId })
      .orderBy('effective_start').select('unit_cost', 'effective_end');
    expect(costs).toEqual([
      { unit_cost: '7.750000', effective_end: new Date('2026-12-16T00:00:00Z') },
      { unit_cost: '10.000000', effective_end: null },
    ]);
    vi.setSystemTime(new Date(`${end}T00:00:00Z`));
    await db.transaction(trx => syncRecurringServicePeriodsForContractLine(trx, {
      tenant, contractLineId, sourceRunPrefix: 'msp360',
    }));
    const draft = unwrapInvoiceResult(await generateInvoiceForCycle(cycleId, { invoiceDate: end }));
    const invoiceId = draft.invoice_id;
    const readInvoice = () => scoped.table('invoices').where({ invoice_id: invoiceId }).first();
    expect(Number((await readInvoice()).total_amount)).toBe(60400);
    const version = await computeMarketplaceBoundInvoiceVersionStamp(db, tenant, { invoiceId });
    expect(version.hasBoundItems).toBe(true);
    await finalizeInvoiceWithKnex(invoiceId, db, tenant, actorUserId, {
      internalValidation: true, finalizedAt: `${end}T00:00:00Z`, marketplaceVersionExpectation: { versionToken: version.stamp!.versionToken },
    });
    expect((await readInvoice()).status).toBe('sent');
    expect(Number((await readInvoice()).total_amount)).toBe(60400);
    const user = { user_id: actorUserId, tenant, user_type: 'internal' as const, contact_id: null };
    const issued = await readInternalInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user });
    expect(issued).not.toBeNull();
    expect(JSON.stringify(issued)).toContain(linked.supplierOfferId);
    const safe = await readClientSafeInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user });
    expect(safe?.segments.reduce((sum, entry) => sum + entry.sellNetAmountMinorUnits, 0)).toBe(60400);
    expect(JSON.stringify(safe)).not.toMatch(/supplierOffer|wholesale|margin|costBasis|synthetic-fixture/i);
    expect(JSON.stringify(safe)).not.toContain(companyB);
    expect(JSON.stringify(safe)).not.toContain(linked.supplierOfferId);
    const roleId = randomUUID();
    const permissionId = randomUUID();
    await scoped.table('roles').insert({ tenant, role_id: roleId, role_name: 'MSP360 client billing', msp: false, client: true });
    await scoped.table('permissions').insert({ tenant, permission_id: permissionId, resource: 'billing', action: 'read', msp: false, client: true });
    await scoped.table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    async function portal(client: string) {
      const contact = randomUUID();
      await scoped.table('contacts').insert({
        tenant, contact_name_id: contact, client_id: client, full_name: 'Billing', email: `${contact}@example.test`,
      });
      const userId = await createUser(db, tenant, { user_type: 'client', contact_id: contact });
      await scoped.table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
      return { tenant, user_id: userId, user_type: 'client' as const, contact_id: contact };
    }
    const customer = await portal(clientId);
    const other = await portal(await createClient(db, tenant, 'Client B'));
    expect(await readClientSafeInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user: customer })).toEqual(safe);
    await expect(readClientSafeInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user: other })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(readInternalInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user: customer })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(readClientSafeInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user: { ...user, user_type: 'client' } }))
      .rejects.toMatchObject({ code: 'forbidden' });
    Object.assign(session.licenses[19], { IsTaken: true, UserID: 'a' });
    expect((await sync()).completed).toBe(true);
    expect(await readInternalInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user })).toEqual(issued);
    expect(Number((await readInvoice()).total_amount)).toBe(60400);

    await scoped.table('rmm_organization_mappings').where({ integration_id, external_organization_id: companyA })
      .update({ client_id: await createClient(db, tenant, 'Reassigned') });
    const moved = await sync();
    expect(moved.pools.find(pool => pool.subjectMappingId === seat.subjectMappingId)).toMatchObject({ status: 'failed' });
    expect(moved.quantities).toEqual([]);
    expect(await readInternalInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user })).toEqual(issued);
    const usage = await scoped.table('marketplace_sources').where({ connection_id: first.connectionId, stream_key: 'usage' }).first();
    await updateMarketplaceSourceStatus(db, tenant, first.connectionId, usage.source_id, 'disabled');
    await expect(loadMsp360Pricing(db, tenant, accountScope, true, true)).rejects.toMatchObject({ code: 'source_inactive' });
    const directoryReads = vi.spyOn(session.backup, 'listCompanies');
    await expect(sync(true)).rejects.toMatchObject({ code: 'source_inactive' });
    await expect(sync()).rejects.toMatchObject({ code: 'source_inactive' });
    expect(directoryReads).not.toHaveBeenCalled();
    await updateMarketplaceSourceStatus(db, tenant, first.connectionId, usage.source_id, 'active');
    session.accountScope = msp360MarketplaceAccountScope('replacement@example.test');
    await expect(sync(true)).rejects.toMatchObject({ code: 'scope_changed' });
    await updateMarketplaceConnectionConfig(db, tenant, first.connectionId, { status: 'disabled' });
    await expect(sync(true)).rejects.toMatchObject({ code: 'not_set_up' });
    const replacement = await sync();
    expect(replacement.created).toBe(true);
    expect(replacement.connectionId).not.toBe(first.connectionId);
    expect(replacement.pools).toEqual([]);
    expect(await readClientSafeInvoiceEvidenceSnapshot(db, tenant, { invoiceId, user: customer })).toEqual(safe);
  }, 60_000);
});
