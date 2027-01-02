import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { effectiveAssetTagSql } from '../services/assetNumbering';
import { normalizeStrongAssetSerial, normalizeStrongAssetTag } from './strongKeyAssetMatcher';

export type BackupAssetMatchKey = 'serial' | 'asset_tag' | 'hostname';

/** Mapping metadata key recording that a backup-only device was attached to an existing asset. */
export const BACKUP_MATCH_METADATA_KEY = 'backupMatch';

/** The key a backup-only device was attached by, or null when its asset is its own. */
export function backupMatchOf(metadata: Record<string, unknown> | null | undefined): BackupAssetMatchKey | null {
  const value = metadata?.[BACKUP_MATCH_METADATA_KEY];
  return value === 'serial' || value === 'asset_tag' || value === 'hostname' ? value : null;
}

export interface FindBackupAssetMatchInput {
  tenant: string;
  /** The client the device's organization is mapped to. No other client's asset is ever considered. */
  clientId: string | null | undefined;
  /** The backup provider's mapping namespace in tenant_external_entity_mappings, e.g. 'msp360'. */
  integrationType: string;
  serialNumber?: string | null;
  assetTag?: string | null;
  hostname?: string | null;
  /** Lock matched candidate row(s) FOR UPDATE when running inside an active Knex transaction. */
  forUpdate?: boolean;
}

export type BackupAssetMatchResult =
  | { outcome: 'matched'; matchKey: BackupAssetMatchKey; assetId: string; normalizedKey: string }
  | { outcome: 'ambiguous'; matchKey: BackupAssetMatchKey; normalizedKey: string; candidateAssetIds: string[] }
  | { outcome: 'none' };

const CANDIDATE_LIMIT = 10;

/**
 * Trim, strip trailing DNS dots, collapse internal whitespace and lowercase.
 * Aligned with `packages/assets/src/lib/assetMatchResolver.ts#normalizeAssetHostnameOrName`
 * and with {@link normalizedHostnameSql}.
 */
export function normalizeBackupHostname(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\.+$/, '').trim().replace(/\s+/g, ' ').toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function normalizedHostnameSql(expression: string): string {
  const trim = (value: string) => `regexp_replace(${value}, '^\\s+|\\s+$', '', 'g')`;
  return `lower(regexp_replace(${trim(`regexp_replace(${trim(expression)}, '\\.+$', '')`)}, '\\s+', ' ', 'g'))`;
}

/**
 * Assets a backup-only device may attach to: in the mapped client, not retired or
 * archived, not yet backup-linked, and not linked to another device of this provider.
 * Unlike strong-key RMM matching, an asset another RMM manages stays eligible: the
 * backup link is additive and never takes over the RMM link.
 */
function buildEligibleCandidateQuery(
  conn: Knex | Knex.Transaction,
  input: { tenant: string; clientId: string; integrationType: string; forUpdate?: boolean },
): Knex.QueryBuilder {
  const query = tenantDb(conn, input.tenant)
    .table('assets as a')
    .where('a.client_id', input.clientId)
    .whereRaw("LOWER(COALESCE(a.status, '')) <> 'retired'")
    .whereNull('a.backup_provider')
    .whereNull('a.backup_device_id')
    .where((linked) => linked.whereNull('a.rmm_provider').orWhereNot('a.rmm_provider', input.integrationType))
    .whereNotExists(function archivedStatus() {
      this.select(conn.raw('1'))
        .from('asset_statuses as s')
        .where('s.tenant', input.tenant)
        .andWhereRaw('s.tenant = a.tenant')
        .andWhereRaw('s.slug = a.status')
        .andWhere('s.kind', 'archived');
    })
    .whereNotExists(function providerMapping() {
      this.select(conn.raw('1'))
        .from('tenant_external_entity_mappings as m')
        .where('m.tenant', input.tenant)
        .andWhereRaw('m.tenant = a.tenant')
        .andWhere('m.alga_entity_type', 'asset')
        .andWhereRaw('m.alga_entity_id = a.asset_id::text')
        .andWhere('m.integration_type', input.integrationType)
        .whereNull('m.deleted_at');
    })
    .select('a.asset_id')
    .orderBy('a.asset_id', 'asc')
    .limit(CANDIDATE_LIMIT);

  if (input.forUpdate) query.forUpdate();
  return query;
}

function extensionHostnameExists(conn: Knex | Knex.Transaction, tenant: string, table: string, hostname: string) {
  return function extensionHostname(this: Knex.QueryBuilder) {
    this.select(conn.raw('1'))
      .from(`${table} as e`)
      .where('e.tenant', tenant)
      .andWhereRaw('e.tenant = a.tenant')
      .andWhereRaw('e.asset_id = a.asset_id')
      .andWhereRaw(`${normalizedHostnameSql("e.system_info->>'hostname'")} = ?`, [hostname]);
  };
}

function toResult(
  matchKey: BackupAssetMatchKey,
  normalizedKey: string,
  rows: Array<{ asset_id: string }>,
): BackupAssetMatchResult | null {
  const candidateAssetIds = rows.map((row) => String(row.asset_id));
  if (candidateAssetIds.length === 1) {
    return { outcome: 'matched', matchKey, assetId: candidateAssetIds[0]!, normalizedKey };
  }
  if (candidateAssetIds.length > 1) {
    return { outcome: 'ambiguous', matchKey, normalizedKey, candidateAssetIds };
  }
  return null;
}

/**
 * Find the single existing asset a device known only to a backup agent belongs to.
 *
 * Tries the normalized serial number, then the asset tag, then the hostname against
 * the asset name, `attributes.hostname` and the workstation or server
 * `system_info.hostname`. Each key is tried only when the previous one matched no
 * asset; an ambiguous key stops the search. The mapped client is enforced in SQL,
 * so a device is never matched to another client's asset.
 */
export async function findBackupAssetMatch(
  conn: Knex | Knex.Transaction,
  input: FindBackupAssetMatchInput,
): Promise<BackupAssetMatchResult> {
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!clientId) return { outcome: 'none' };
  const candidates = () => buildEligibleCandidateQuery(conn, {
    tenant: input.tenant,
    clientId,
    integrationType: input.integrationType,
    forUpdate: input.forUpdate,
  });

  const serial = normalizeStrongAssetSerial(input.serialNumber);
  if (serial) {
    const result = toResult('serial', serial, await candidates()
      .whereNotNull('a.serial_number')
      .whereRaw("LOWER(BTRIM(a.serial_number, E' \\t\\r\\n')) = ?", [serial]));
    if (result) return result;
  }

  const assetTag = normalizeStrongAssetTag(input.assetTag);
  if (assetTag) {
    const result = toResult('asset_tag', assetTag, await candidates()
      .whereRaw(`${effectiveAssetTagSql('a')} = ?`, [assetTag]));
    if (result) return result;
  }

  const hostname = normalizeBackupHostname(input.hostname);
  if (hostname) {
    const result = toResult('hostname', hostname, await candidates().where((named) => named
      .whereRaw(`${normalizedHostnameSql('a.name')} = ?`, [hostname])
      .orWhereRaw(`${normalizedHostnameSql("a.attributes->>'hostname'")} = ?`, [hostname])
      .orWhereExists(extensionHostnameExists(conn, input.tenant, 'workstation_assets', hostname))
      .orWhereExists(extensionHostnameExists(conn, input.tenant, 'server_assets', hostname))));
    if (result) return result;
  }

  return { outcome: 'none' };
}
