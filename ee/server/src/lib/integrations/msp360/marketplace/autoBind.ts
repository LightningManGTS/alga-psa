import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { lockTenantBilling } from '@alga-psa/billing/lib/billing/billingMutationLock';
import { auditLog, tenantDb } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';
import { marketplaceCatalogTables } from '../../marketplace/catalogMappingRepository';
import { createContractItemBinding, listContractItemBindings } from '../../marketplace/contractBindingRepository';
import { marketplaceTables, type MarketplaceConnectionRow } from '../../marketplace/evidenceRepository';
import { listPoolAllocationShares } from '../../marketplace/poolAllocationRepository';
import { MSP360_PROVIDER } from '../contracts';
import { lockMsp360Coverage, Msp360MarketplaceError, validateMsp360Sources } from './connectionRecord';
import { assertMsp360MarketplaceAccess, msp360MonthsToFinalize, previousMsp360Month } from './consumption';
import { msp360CoverageAllows, msp360CoverageVersion, readMsp360Coverage, type Msp360Coverage } from './coverage';
import { hasMsp360SecretRefs } from './identity';
import { msp360CompanyIdFromSubjectKey } from './partitionResolver';
import {
  MSP360_ASSIGNMENT_MEASURE, MSP360_MARKETPLACE_STREAM_KEYS, MSP360_SEAT_UNIT, MSP360_STORAGE_UNIT,
  msp360MonthBounds, msp360StoragePoolExternalId, parseMsp360PoolExternalId, type Msp360MarketplaceSnapshot, type Msp360PoolRef,
} from './records';
import type { Msp360PoolMapping } from './sync';

interface Candidate {
  companyId: string;
  clientId: string;
  subjectMappingId: string;
  serviceId: string;
  ref: Msp360PoolRef;
}

async function canApprove(conn: Knex, tenant: string, userId: string): Promise<boolean> {
  const user = await tenantDb(conn, tenant).table<IUser>('users')
    .where({ user_id: userId, user_type: 'internal', is_inactive: false })
    .first('tenant', 'user_id', 'user_type', 'username', 'email', 'is_inactive');
  return !!user && await hasPermission(user, 'system_settings', 'update', conn)
    && await hasPermission(user, 'billing', 'update', conn);
}

// Unlike config and tenant settings, connection metadata is not editable
// through the settings APIs. Only the authenticated coverage save delegates.
export async function assertMsp360BindingApproval(
  conn: Knex, tenant: string, connection: MarketplaceConnectionRow, coverageVersion: string,
): Promise<string> {
  const grant = connection.metadata.msp360BindingApproval;
  if (!grant || typeof grant !== 'object' || !('coverageVersion' in grant) || grant.coverageVersion !== coverageVersion
    || !('actor' in grant) || typeof grant.actor !== 'string' || !await canApprove(conn, tenant, grant.actor)) {
    throw new Msp360MarketplaceError('invalid_coverage', 'Automatic binding approval is missing or expired. Have a billing administrator save coverage again.');
  }
  return grant.actor;
}

export async function setMsp360BindingApproval(
  trx: Knex.Transaction, tenant: string, connection: MarketplaceConnectionRow, actor: string, coverageVersion: string | null,
): Promise<void> {
  if (coverageVersion && !await canApprove(trx, tenant, actor)) {
    throw new Msp360MarketplaceError('invalid_coverage', 'Automatic binding requires settings and billing update permissions.');
  }
  const metadata = { ...connection.metadata };
  if (coverageVersion) metadata.msp360BindingApproval = { actor, coverageVersion };
  else delete metadata.msp360BindingApproval;
  await marketplaceTables(trx, tenant).connections().where({ connection_id: connection.connection_id }).update({ metadata });
  await auditLog(trx, {
    tenant, userId: actor, operation: 'msp360.auto_bind', tableName: 'marketplace_connections',
    recordId: connection.connection_id, changedData: { enabled: !!coverageVersion, coverageVersion }, details: {},
  });
}

async function matchingLines(trx: Knex.Transaction, tenant: string, candidate: Candidate, day: string) {
  const db = tenantDb(trx, tenant);
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'clients as client', 'client.client_id', 'cc.client_id');
  db.tenantJoin(query, 'contracts as c', 'c.contract_id', 'cc.contract_id');
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_id', 'c.contract_id');
  db.tenantJoin(query, 'contract_line_service_configuration as cfg', 'cfg.contract_line_id', 'cl.contract_line_id');
  db.tenantJoin(query, 'service_catalog as sc', 'sc.service_id', 'cfg.service_id');
  return query.where({
    'cc.client_id': candidate.clientId, 'client.is_inactive': false, 'cc.is_active': true,
    'c.is_active': true, 'c.status': 'active', 'c.is_template': false, 'cl.is_active': true,
    'cl.contract_line_type': 'Fixed', 'cfg.configuration_type': 'Fixed',
    'sc.service_id': candidate.serviceId, 'sc.item_kind': 'product', 'sc.is_active': true,
    'sc.unit_of_measure': candidate.ref.kind === 'license' ? MSP360_SEAT_UNIT : MSP360_STORAGE_UNIT,
  }).where('cc.start_date', '<=', day).where(q => q.whereNull('cc.end_date').orWhere('cc.end_date', '>=', day))
    .select('cc.client_contract_id', 'cl.contract_line_id', 'cfg.config_id').limit(2).forUpdate();
}

interface BindingContext {
  connectionId: string;
  accountScope: string;
  coverage: Msp360Coverage;
  coverageVersion: string;
  snapshot: Msp360MarketplaceSnapshot;
  companyClients: ReadonlyMap<string, string>;
  mappings: readonly Msp360PoolMapping[];
  eligible: ReadonlyMap<string, ReadonlySet<string>>;
}

async function lockBindingContext(trx: Knex.Transaction, tenant: string, context: BindingContext) {
  const { connectionId, coverageVersion } = context;
  await lockMsp360Coverage(trx, tenant);
  await lockTenantBilling(trx, tenant);
  const tables = marketplaceTables(trx, tenant);
  const connection = await tables.connections()
    .where({ connection_id: connectionId, provider_key: MSP360_PROVIDER, status: 'active' }).forUpdate().first();
  const coverage = readMsp360Coverage(connection?.config);
  if (!connection || !hasMsp360SecretRefs(connection.credential_secret_refs)
    || !coverage.autoBind || msp360CoverageVersion(coverage) !== coverageVersion) {
    throw new Msp360MarketplaceError('coverage_conflict', 'MSP360 settings changed before automatic binding. Check the connection and sync again.');
  }
  const sources = await tables.sources().where({ connection_id: connectionId }).forShare();
  validateMsp360Sources(sources, context.accountScope);
  if (sources.length !== MSP360_MARKETPLACE_STREAM_KEYS.length) {
    throw new Msp360MarketplaceError('source_inactive', 'An MSP360 source is missing. Check the connection and sync again.');
  }
  return connection;
}

async function bindOne(
  trx: Knex.Transaction, tenant: string, context: BindingContext, connection: MarketplaceConnectionRow, candidate: Candidate,
): Promise<'created' | 'existing' | 'review'> {
  const { connectionId, coverageVersion, snapshot } = context;
  const { companyId, clientId, ref, subjectMappingId, serviceId } = candidate;
  if (!msp360CoverageAllows(context.coverage, companyId, ref.kind, ref.type)) return 'review';
  const db = tenantDb(trx, tenant);
  const org = db.table('rmm_organization_mappings as m');
  db.tenantJoin(org, 'rmm_integrations as i', 'm.integration_id', 'i.integration_id');
  const clients = await org.where({ 'i.provider': MSP360_PROVIDER, 'm.external_organization_id': companyId })
    .select('m.client_id').forShare();
  if (clients.length !== 1 || clients[0].client_id !== clientId) return 'review';
  const unit = ref.kind === 'license' ? MSP360_SEAT_UNIT : MSP360_STORAGE_UNIT;
  const mapping = await marketplaceCatalogTables(trx, tenant).subjectMappings().where({
    connection_id: connectionId, subject_mapping_id: subjectMappingId, subject_family: 'pool',
    service_id: serviceId, unit_of_measure: unit, mapping_status: 'mapped',
  }).forShare().first();
  if (!mapping) return 'review';
  const lines = await matchingLines(trx, tenant, candidate, snapshot.day);
  if (lines.length !== 1) return 'review';
  const line = lines[0];
  const history = await listContractItemBindings(trx, tenant, { contractLineId: line.contract_line_id });
  if (history.length) return 'existing';
  const measure = ref.kind === 'license' ? MSP360_ASSIGNMENT_MEASURE : ref.measure;
  await assertMsp360MarketplaceAccess(tenant);
  await assertMsp360BindingApproval(trx, tenant, connection, coverageVersion);
  await createContractItemBinding(trx, tenant, {
    clientContractId: line.client_contract_id, contractLineId: line.contract_line_id, configId: line.config_id,
    serviceId, subjectMappingId, quantityAuthority: 'assigned', unitOfMeasure: unit, measure,
    effectiveStart: snapshot.observedAt, boundBy: 'msp360-auto-bind',
    metadata: { coverageVersion, ...(measure === 'storage_current' ? { measureReason: 'monthly_unavailable' } : {}) },
  });
  return 'created';
}

export async function autoBindMsp360(
  knex: Knex, tenant: string, context: BindingContext,
): Promise<{ created: number; review: { companyId: string; type: string }[] }> {
  const { snapshot, mappings, companyClients, eligible, coverage } = context;
  const result = { created: 0, review: [] as { companyId: string; type: string }[] };
  const candidates: Candidate[] = [];
  const now = new Date(snapshot.observedAt);
  const period = previousMsp360Month(now);
  const inReportingWindow = msp360MonthsToFinalize(now).length > 0;
  const pools = new Map(mappings.map(m => [m.externalId, m]));
  const activeStorage = new Map<string, Set<string>>();
  for (const mapping of mappings) {
    const ref = parseMsp360PoolExternalId(mapping.externalId);
    if (ref?.kind !== 'storage') continue;
    const bindings = await listContractItemBindings(knex, tenant, {
      subjectMappingId: mapping.subjectMappingId, activeAsOf: snapshot.observedAt,
    });
    const clients = new Set(bindings.map(binding => binding.client_id));
    activeStorage.set(mapping.externalId, clients);
    if (inReportingWindow && ref.measure === 'storage_monthly' && clients.size) {
      for (const [companyId, clientId] of companyClients) {
        if (clients.has(clientId) && msp360CoverageAllows(coverage, companyId, 'storage', ref.type)
          && !eligible.get(mapping.subjectMappingId)?.has(companyId)) {
          result.review.push({ companyId, type: ref.type });
        }
      }
    }
  }
  for (const mapping of mappings) {
    const ref = parseMsp360PoolExternalId(mapping.externalId);
    if (!ref || !mapping.serviceId) continue;
    const monthly = ref.kind === 'storage' && ref.measure === 'storage_current'
      ? pools.get(msp360StoragePoolExternalId(ref.type, 'storage_monthly')) : undefined;
    const latest = snapshot.storage.find(s => s.storageType === ref.type && s.period === period && s.measure === 'storage_monthly');
    const historical = new Map<string, string | null>();
    if (!inReportingWindow && monthly && eligible.get(mapping.subjectMappingId)?.size) {
      const bounds = msp360MonthBounds(period);
      const shares = await listPoolAllocationShares(knex, tenant, monthly.subjectMappingId, {
        periodStart: bounds.start, periodEnd: bounds.end,
      });
      for (const share of shares) {
        const id = msp360CompanyIdFromSubjectKey(share.allocation_subject_key);
        const complete = !historical.has(id) && share.effective_end && new Date(share.effective_start).toISOString() === bounds.start
          && new Date(share.effective_end).toISOString() === bounds.end;
        historical.set(id, complete && share.allocation_status === 'unique' && !share.is_held ? share.client_id : null);
      }
    }
    for (const id of eligible.get(mapping.subjectMappingId) ?? []) {
      const clientId = companyClients.get(id);
      if (!clientId) continue;
      if (ref.kind === 'storage' && (activeStorage.get(msp360StoragePoolExternalId(ref.type, 'storage_monthly'))?.has(clientId)
        || activeStorage.get(msp360StoragePoolExternalId(ref.type, 'storage_current'))?.has(clientId))) continue;
      if (ref.kind === 'storage' && ref.measure === 'storage_current') {
        // An unreadable or unmapped monthly figure is not permission to fall back.
        if (latest?.byCompany.has(id)) {
          if (!monthly || !eligible.get(monthly.subjectMappingId)?.has(id)) result.review.push({ companyId: id, type: ref.type });
          continue;
        }
        const recorded = historical.get(id);
        if (recorded !== undefined) {
          if (recorded === clientId && monthly?.serviceId) {
            candidates.push({ companyId: id, clientId, subjectMappingId: monthly.subjectMappingId,
              serviceId: monthly.serviceId, ref: { ...ref, measure: 'storage_monthly' } });
          } else result.review.push({ companyId: id, type: ref.type });
          continue;
        }
        // Outside the reporting window, not reading a report is not evidence
        // that the company has no monthly figure.
        if (!inReportingWindow) {
          result.review.push({ companyId: id, type: ref.type });
          continue;
        }
      }
      candidates.push({ companyId: id, clientId, subjectMappingId: mapping.subjectMappingId, serviceId: mapping.serviceId, ref });
    }
  }
  const products = new Map<string, Set<string>>();
  const key = (c: Candidate) => `${c.clientId}:${c.serviceId}`;
  for (const c of candidates) {
    const ids = products.get(key(c)) ?? new Set<string>();
    products.set(key(c), ids.add(c.subjectMappingId));
  }
  if (!candidates.length) return result;
  await knex.transaction(async trx => {
    const connection = await lockBindingContext(trx, tenant, context);
    for (const candidate of candidates) {
      const competing = products.get(key(candidate))?.size !== 1;
      const outcome = competing ? 'review' : await bindOne(trx, tenant, context, connection, candidate);
      if (outcome === 'created') result.created++;
      if (outcome === 'review') result.review.push({ companyId: candidate.companyId, type: candidate.ref.type });
    }
  });
  return result;
}
