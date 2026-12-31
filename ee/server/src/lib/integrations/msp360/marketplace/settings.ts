import type { Knex } from 'knex';
import { isDeepStrictEqual } from 'node:util';
import { tenantDb } from '@alga-psa/db';
import { findMsp360MarketplaceConnection, Msp360MarketplaceError, updateMsp360MarketplaceConfig } from './connectionRecord';
import {
  MSP360_COVERAGE_CONFIG_KEY,
  msp360CoverageSchema,
  msp360CoverageVersion,
  readMsp360Coverage,
  readMsp360Discovery,
  type Msp360Coverage,
  type Msp360Discovery,
} from './coverage';
import { listMsp360CompanyClients } from './sync';
import { setMsp360BindingApproval } from './autoBind';

/**
 * What the MSP360 card's coverage table reads and writes. Coverage lives in
 * the core connection config, so nothing exists before the first Sync now.
 */

export interface Msp360MarketplaceSettingsView {
  connection: { connectionId: string; status: string; updatedAt: string; version: string } | null;
  coverage: Msp360Coverage;
  discovery: Msp360Discovery | null;
  /** False when MSP360 RMM is not set up, so no company can be mapped to a client. */
  rmmConfigured: boolean;
  /** MSP360 company id → the Alga client it is mapped to in MSP360 RMM. */
  companyClients: Record<string, { clientId: string; clientName: string | null }>;
}

const isoOf = (value: Date | string) => new Date(value).toISOString();

export async function loadMsp360MarketplaceSettings(knex: Knex, tenant: string): Promise<Msp360MarketplaceSettingsView> {
  const connection = await findMsp360MarketplaceConnection(knex, tenant);
  const mappings = await listMsp360CompanyClients(knex, tenant);
  const clientIds = [...new Set(mappings?.values() ?? [])];
  const names = new Map<string, string>();
  if (clientIds.length > 0) {
    const rows: { client_id: string; client_name: string }[] = await tenantDb(knex, tenant)
      .table('clients')
      .whereIn('client_id', clientIds)
      .select('client_id', 'client_name');
    for (const row of rows) names.set(row.client_id, row.client_name);
  }
  const companyClients: Msp360MarketplaceSettingsView['companyClients'] = {};
  for (const [companyId, clientId] of mappings ?? []) {
    companyClients[companyId] = { clientId, clientName: names.get(clientId) ?? null };
  }
  const coverage = readMsp360Coverage(connection?.config);
  return {
    connection: connection
      ? {
        connectionId: connection.connection_id, status: connection.status, updatedAt: isoOf(connection.updated_at),
        version: `${connection.connection_id}:${msp360CoverageVersion(coverage)}`,
      }
      : null,
    coverage,
    discovery: readMsp360Discovery(connection?.config),
    rmmConfigured: mappings !== null,
    companyClients,
  };
}

/** Replaces the saved coverage, refusing a save made from a page loaded before the last change. */
export async function saveMsp360MarketplaceCoverage(
  knex: Knex,
  tenant: string,
  input: { coverage: unknown; expectedUpdatedAt: string; expectedVersion: string },
  actorUserId?: string,
): Promise<{ updatedAt: string; coverage: Msp360Coverage }> {
  const parsed = msp360CoverageSchema.safeParse(input.coverage);
  if (!parsed.success || !input.expectedUpdatedAt || !input.expectedVersion) {
    throw new Msp360MarketplaceError('invalid_coverage', 'The MSP360 coverage could not be saved because it is not in the expected shape.');
  }
  const updated = await updateMsp360MarketplaceConfig(knex, tenant, {
    expectedUpdatedAt: input.expectedUpdatedAt,
    update: async (config, connection, trx) => {
      const current = readMsp360Coverage(config);
      if (input.expectedVersion !== `${connection.connection_id}:${msp360CoverageVersion(current)}`) {
        throw new Msp360MarketplaceError('coverage_conflict', 'MSP360 coverage changed. Reload the page before saving.');
      }
      const discovery = readMsp360Discovery(config);
      const mappings = await listMsp360CompanyClients(trx, tenant);
      const known = new Set(discovery?.companies.map(c => c.companyId));
      const next = parsed.data;
      const invalid = () => new Msp360MarketplaceError('invalid_coverage', 'Only mapped companies and discovered MSP360 types can be edited.');
      if (!isDeepStrictEqual(Object.keys(next.companies).sort(), Object.keys(current.companies).sort())) throw invalid();
      for (const [id, row] of Object.entries(next.companies)) {
        if ((!known.has(id) || !mappings?.has(id)) && !isDeepStrictEqual(row, current.companies[id])) throw invalid();
      }
      for (const kind of ['license', 'storage'] as const) {
        const types = new Set(kind === 'license' ? discovery?.licenseTypes : discovery?.storageTypes);
        for (const [id, row] of [[null, next.defaults] as const, ...Object.entries(next.companies)]) {
          const previous = id === null ? current.defaults : current.companies[id];
          if (Object.keys(row[kind]).some(key => !types.has(key) && row[kind][key] !== previous[kind][key])) throw invalid();
        }
      }
      if (next.autoBind || current.autoBind || connection.metadata.msp360BindingApproval) {
        if (!actorUserId) throw new Msp360MarketplaceError('invalid_coverage', 'An authorized user is required to change automatic binding.');
        await setMsp360BindingApproval(trx, tenant, connection, actorUserId, next.autoBind ? msp360CoverageVersion(next) : null);
      }
      return { ...config, [MSP360_COVERAGE_CONFIG_KEY]: next };
    },
  });
  return { updatedAt: isoOf(updated.updated_at), coverage: parsed.data };
}
