import type { Knex } from 'knex';
import type { MarketplaceProviderRegistry } from '../../marketplace/contracts';
import {
  marketplaceTables,
  type MarketplaceConnectionRow,
  type MarketplaceSourceRow,
} from '../../marketplace/evidenceRepository';
import {
  createMarketplaceConnectionAndSources,
  createMarketplaceSourceForConnection,
  updateMarketplaceConnectionConfig,
} from '../../marketplace/operationsService';
import { emptyMsp360Coverage, MSP360_COVERAGE_CONFIG_KEY } from './coverage';
import {
  hasMsp360SecretRefs,
  MSP360_MARKETPLACE_NAMESPACE,
  MSP360_MARKETPLACE_PROVIDER_KEY,
  MSP360_MARKETPLACE_SECRET_REFS,
} from './identity';
import { MSP360_MARKETPLACE_STREAM_KEYS, type Msp360MarketplaceStreamKey } from './records';

/**
 * The tenant's one MSP360 Marketplace connection record and its four sources,
 * created through core operations on the first Sync now (PRD "Connection
 * lifecycle"). Everything here runs under a tenant advisory lock so two
 * syncs, or a sync and a coverage save, never race.
 */

export type Msp360MarketplaceErrorCode =
  | 'duplicate_connections'
  | 'connection_inactive'
  | 'credential_refs_changed'
  | 'scope_changed'
  | 'namespace_changed'
  | 'source_inactive'
  | 'incomplete_evidence'
  | 'not_set_up'
  | 'pricing_conflict'
  | 'catalog_denied'
  | 'invalid_pricing'
  | 'coverage_conflict'
  | 'invalid_coverage';

/** A sync or settings failure whose message is safe to show the operator. */
export class Msp360MarketplaceError extends Error {
  constructor(public readonly code: Msp360MarketplaceErrorCode, message: string) {
    super(message);
    this.name = 'Msp360MarketplaceError';
  }
}

export const MSP360_MARKETPLACE_DISPLAY_NAME = 'MSP360';

export const MSP360_SCOPE_CHANGED_MESSAGE =
  'The MSP360 Backup login changed since this Marketplace connection was set up. '
  + 'Disconnect MSP360 in Marketplace settings, then select Sync now to start over with the new login.';

async function advisoryLock(trx: Knex.Transaction, key: string): Promise<void> {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [key]);
}

export async function lockMsp360Coverage(trx: Knex.Transaction, tenant: string): Promise<void> {
  await advisoryLock(trx, `${tenant}:msp360:marketplace-coverage`);
}

/** The enabled MSP360 connection, or null. A disabled one is history and is never reused. */
export async function findMsp360MarketplaceConnection(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<MarketplaceConnectionRow | null> {
  const query = marketplaceTables(conn, tenant)
    .connections()
    .where({ provider_key: MSP360_MARKETPLACE_PROVIDER_KEY })
    .whereNot('status', 'disabled')
    .orderBy('created_at', 'asc');
  if (conn.isTransaction) query.forUpdate();
  const rows: MarketplaceConnectionRow[] = await query;
  if (rows.length > 1) {
    throw new Msp360MarketplaceError(
      'duplicate_connections',
      'More than one MSP360 Marketplace connection is enabled. Disable all but one in Marketplace settings, then select Sync now.',
    );
  }
  return rows[0] ?? null;
}

export interface Msp360MarketplaceConnectionState {
  connection: MarketplaceConnectionRow;
  sources: Readonly<Record<Msp360MarketplaceStreamKey, MarketplaceSourceRow>>;
  created: boolean;
}

function sourceDraft(accountScope: string, streamKey: Msp360MarketplaceStreamKey) {
  return {
    accountScope,
    providerNamespace: MSP360_MARKETPLACE_NAMESPACE,
    readerKind: 'consumption' as const,
    streamKey,
    feedMode: 'snapshot' as const,
    removalSemantics: 'explicit_only' as const,
  };
}

function indexSources(rows: readonly MarketplaceSourceRow[]): Partial<Record<Msp360MarketplaceStreamKey, MarketplaceSourceRow>> {
  const byKey: Partial<Record<Msp360MarketplaceStreamKey, MarketplaceSourceRow>> = {};
  for (const row of rows) {
    if ((MSP360_MARKETPLACE_STREAM_KEYS as readonly string[]).includes(row.stream_key)) {
      byKey[row.stream_key as Msp360MarketplaceStreamKey] = row;
    }
  }
  return byKey;
}

export function validateMsp360Sources(rows: readonly MarketplaceSourceRow[], accountScope: string) {
  for (const row of rows) {
    if (row.account_scope !== accountScope) throw new Msp360MarketplaceError('scope_changed', MSP360_SCOPE_CHANGED_MESSAGE);
    if (row.provider_namespace !== MSP360_MARKETPLACE_NAMESPACE) {
      throw new Msp360MarketplaceError(
        'namespace_changed',
        `The MSP360 Marketplace source ${row.stream_key} reads namespace ${row.provider_namespace}, not ${MSP360_MARKETPLACE_NAMESPACE}. `
        + 'Disconnect MSP360 in Marketplace settings, then select Sync now.',
      );
    }
    if (row.status !== 'active') {
      throw new Msp360MarketplaceError(
        'source_inactive',
        `The MSP360 ${row.stream_key} source is ${row.status}. Enable it in Marketplace settings, then select Sync now.`,
      );
    }
  }
  const sources = indexSources(rows);
  if (Object.keys(sources).length !== rows.length || rows.some(row =>
    row.reader_kind !== 'consumption' || row.feed_mode !== 'snapshot' || row.removal_semantics !== 'explicit_only'
  )) {
    throw new Msp360MarketplaceError('source_inactive', 'Unexpected MSP360 Marketplace sources. Review the connection in Marketplace settings.');
  }
  return sources;
}

/**
 * Returns the connection for the current Backup login, creating it with all
 * four sources when none is enabled. An existing record is only completed
 * (missing sources added), never repointed: a changed login, namespace or
 * credential reference stops with the operator's recovery step.
 */
export async function ensureMsp360MarketplaceConnection(
  knex: Knex,
  tenant: string,
  input: { accountScope: string; registry: MarketplaceProviderRegistry; requireExisting?: boolean; expectedConnectionId?: string },
): Promise<Msp360MarketplaceConnectionState> {
  const { accountScope, registry } = input;
  return knex.transaction(async (trx) => {
    await advisoryLock(trx, `${tenant}:msp360:marketplace-connection`);
    const existing = await findMsp360MarketplaceConnection(trx, tenant);
    if (input.expectedConnectionId && existing?.connection_id !== input.expectedConnectionId) {
      throw new Msp360MarketplaceError('connection_inactive', 'The MSP360 Marketplace connection changed. Reload before syncing.');
    }

    if (!existing) {
      if (input.requireExisting) throw new Msp360MarketplaceError('not_set_up', 'No active MSP360 Marketplace connection. Select Sync now first.');
      const { connection, sources } = await createMarketplaceConnectionAndSources(trx, tenant, {
        providerKey: MSP360_MARKETPLACE_PROVIDER_KEY,
        displayName: MSP360_MARKETPLACE_DISPLAY_NAME,
        credentialSecretRefs: { ...MSP360_MARKETPLACE_SECRET_REFS },
        config: { [MSP360_COVERAGE_CONFIG_KEY]: emptyMsp360Coverage() },
        sources: MSP360_MARKETPLACE_STREAM_KEYS.map((streamKey) => sourceDraft(accountScope, streamKey)),
      }, { registry });
      return {
        connection,
        sources: indexSources(sources) as Record<Msp360MarketplaceStreamKey, MarketplaceSourceRow>,
        created: true,
      };
    }

    if (existing.status !== 'active') {
      throw new Msp360MarketplaceError(
        'connection_inactive',
        `The MSP360 Marketplace connection is ${existing.status}. Set it to active in Marketplace settings, then select Sync now.`,
      );
    }
    if (!hasMsp360SecretRefs(existing.credential_secret_refs)) {
      throw new Msp360MarketplaceError(
        'credential_refs_changed',
        'The MSP360 Marketplace connection points at credentials other than the shared MSP360 connection. '
        + 'Disconnect MSP360 in Marketplace settings, then select Sync now.',
      );
    }

    const rows: MarketplaceSourceRow[] = await marketplaceTables(trx, tenant)
      .sources()
      .where({ connection_id: existing.connection_id });
    const sources = validateMsp360Sources(rows, accountScope);
    for (const streamKey of MSP360_MARKETPLACE_STREAM_KEYS) {
      if (!sources[streamKey]) {
        if (input.requireExisting) throw new Msp360MarketplaceError('not_set_up', `Missing MSP360 ${streamKey} source. Select Sync now first.`);
        sources[streamKey] = await createMarketplaceSourceForConnection(trx, tenant, {
          connectionId: existing.connection_id,
          ...sourceDraft(accountScope, streamKey),
        }, { registry });
      }
    }
    return { connection: existing, sources: sources as Record<Msp360MarketplaceStreamKey, MarketplaceSourceRow>, created: false };
  });
}

const isoOf = (value: Date | string) => new Date(value).toISOString();

/**
 * Rewrites the connection config through core under the coverage lock. A
 * caller that read the config first passes `expectedUpdatedAt`, so a save
 * made from a stale card is refused instead of overwriting newer toggles.
 */
export async function updateMsp360MarketplaceConfig(
  knex: Knex,
  tenant: string,
  input: {
    connectionId?: string;
    expectedUpdatedAt?: string;
    update: (config: Readonly<Record<string, unknown>>, connection: MarketplaceConnectionRow, trx: Knex.Transaction) =>
      Record<string, unknown> | Promise<Record<string, unknown>>;
  },
): Promise<MarketplaceConnectionRow> {
  return knex.transaction(async (trx) => {
    await lockMsp360Coverage(trx, tenant);
    const connection = await findMsp360MarketplaceConnection(trx, tenant);
    if (!connection || (input.connectionId && connection.connection_id !== input.connectionId)) {
      throw new Msp360MarketplaceError('not_set_up', 'MSP360 Marketplace is not set up yet. Select Sync now first.');
    }
    if (connection.status !== 'active') throw new Msp360MarketplaceError('connection_inactive', 'The MSP360 Marketplace connection is not active.');
    if (input.expectedUpdatedAt !== undefined && Number.isNaN(Date.parse(input.expectedUpdatedAt))) {
      throw new Msp360MarketplaceError('invalid_coverage', 'The MSP360 coverage save did not say when this page was loaded. Reload it, then save again.');
    }
    if (input.expectedUpdatedAt !== undefined && isoOf(connection.updated_at) !== isoOf(input.expectedUpdatedAt)) {
      throw new Msp360MarketplaceError(
        'coverage_conflict',
        'The MSP360 coverage changed since this page loaded. Reload it, then save again.',
      );
    }
    return updateMarketplaceConnectionConfig(trx, tenant, connection.connection_id, {
      config: await input.update(connection.config ?? {}, connection, trx),
    });
  });
}
