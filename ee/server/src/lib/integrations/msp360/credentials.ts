import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, type TenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import {
  accessTokenSchema, backupCredentialsSchema,
  MSP360_BACKUP_AUTH_HEADER_SECRET, MSP360_BACKUP_PASSWORD_SECRET, MSP360_BACKUP_USERNAME_SECRET,
  MSP360_CONNECTION_VERSION_SECRET, MSP360_REQUESTS_PER_MINUTE_DEFAULT,
  MSP360_REQUESTS_PER_MINUTE_MAX, MSP360_REQUESTS_PER_MINUTE_MIN, MSP360_REQUESTS_PER_MINUTE_SECRET,
  MSP360_RMM_TOKEN_SECRET,
  Msp360Error,
  type Msp360BackupAuthHeader,
} from './contracts';
import {
  MSP360_CONNECTION_CONSUMERS, msp360ConnectionConsumer, msp360ConsumerUses,
  type Msp360ConnectionConsumer,
} from './connectionConsumers';

export type { Msp360ConnectionConsumer } from './connectionConsumers';

/**
 * The tenant's MSP360 connection, shared by every MSP360 integration listed in
 * `connectionConsumers.ts`. Values live only in the tenant secret store, so
 * each integration's settings page can save them and sees what another one
 * stored. Each integration is turned on and off on its own; saving
 * credentials never turns one on.
 */
export interface Msp360StoredConnection {
  rmmToken: string | null;
  backupUsername: string | null;
  backupPassword: string | null;
  backupAuthHeader: Msp360BackupAuthHeader;
  requestsPerMinute: number;
  /** Changes whenever a credential or the Backup auth header changes; null until first saved. */
  version: string | null;
}

/** What a settings surface may show. Never includes a credential value. */
export interface Msp360ConnectionStatus {
  hasRmmToken: boolean;
  hasBackupUsername: boolean;
  hasBackupPassword: boolean;
  backupAuthHeader: Msp360BackupAuthHeader;
  requestsPerMinute: number;
  version: string | null;
  /** Which MSP360 integrations are currently turned on. */
  consumers: Record<Msp360ConnectionConsumer, boolean>;
}

/** Omitted or blank credentials keep the stored value. */
export interface Msp360ConnectionInput {
  rmmToken?: string;
  backupUsername?: string;
  backupPassword?: string;
  backupAuthHeader?: Msp360BackupAuthHeader;
  requestsPerMinute?: number;
}

const SECRET_NAMES = [
  MSP360_RMM_TOKEN_SECRET,
  MSP360_BACKUP_USERNAME_SECRET,
  MSP360_BACKUP_PASSWORD_SECRET,
  MSP360_BACKUP_AUTH_HEADER_SECRET,
  MSP360_REQUESTS_PER_MINUTE_SECRET,
  MSP360_CONNECTION_VERSION_SECRET,
] as const;

type SecretName = typeof SECRET_NAMES[number];

function requestsPerMinuteFrom(raw: string | null | undefined): number {
  const value = Number(raw);
  return raw && Number.isFinite(value)
    ? Math.min(MSP360_REQUESTS_PER_MINUTE_MAX, Math.max(MSP360_REQUESTS_PER_MINUTE_MIN, Math.round(value)))
    : MSP360_REQUESTS_PER_MINUTE_DEFAULT;
}

async function readSecrets(tenant: string): Promise<Record<SecretName, string | null>> {
  const secrets = await getSecretProviderInstance();
  const values = await Promise.all(SECRET_NAMES.map(async (name) => (await secrets.getTenantSecret(tenant, name)) || null));
  return Object.fromEntries(SECRET_NAMES.map((name, index) => [name, values[index]])) as Record<SecretName, string | null>;
}

function fromSecrets(values: Record<SecretName, string | null>): Msp360StoredConnection {
  return {
    rmmToken: values[MSP360_RMM_TOKEN_SECRET],
    backupUsername: values[MSP360_BACKUP_USERNAME_SECRET],
    backupPassword: values[MSP360_BACKUP_PASSWORD_SECRET],
    // Bearer is the default because the live Backup API answers 401 for the
    // legacy `Token:` header; tenants on an endpoint that wants it can still pick it.
    backupAuthHeader: values[MSP360_BACKUP_AUTH_HEADER_SECRET] === 'Token' ? 'Token' : 'Bearer',
    requestsPerMinute: requestsPerMinuteFrom(values[MSP360_REQUESTS_PER_MINUTE_SECRET]),
    version: values[MSP360_CONNECTION_VERSION_SECRET],
  };
}

function statusOf(
  connection: Msp360StoredConnection,
  consumers: Record<Msp360ConnectionConsumer, boolean>,
): Msp360ConnectionStatus {
  return {
    hasRmmToken: Boolean(connection.rmmToken),
    hasBackupUsername: Boolean(connection.backupUsername),
    hasBackupPassword: Boolean(connection.backupPassword),
    backupAuthHeader: connection.backupAuthHeader,
    requestsPerMinute: connection.requestsPerMinute,
    version: connection.version,
    consumers,
  };
}

async function readConsumers(db: TenantDb): Promise<Record<Msp360ConnectionConsumer, boolean>> {
  const states = await Promise.all(MSP360_CONNECTION_CONSUMERS.map(consumer => consumer.isOn(db)));
  return Object.fromEntries(MSP360_CONNECTION_CONSUMERS.map((consumer, index) => [consumer.key, states[index]])) as
    Record<Msp360ConnectionConsumer, boolean>;
}

/** Server-only: the stored values used to build API clients. */
export async function readMsp360Connection(tenant: string): Promise<Msp360StoredConnection> {
  return fromSecrets(await readSecrets(tenant));
}

export async function getMsp360ConnectionStatus(tenant: string): Promise<Msp360ConnectionStatus> {
  const { knex } = await createTenantKnex();
  const [connection, consumers] = await Promise.all([
    readMsp360Connection(tenant),
    readConsumers(tenantDb(knex, tenant)),
  ]);
  return statusOf(connection, consumers);
}

/** Serialize connection changes with anything that must see one consistent connection version. */
export async function lockMsp360Connection(trx: { raw: (sql: string, bindings: unknown[]) => unknown }, tenant: string): Promise<void> {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:msp360:connection`]);
}

async function withConnectionLock<T>(tenant: string, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  const { knex } = await createTenantKnex();
  return knex.transaction(async (trx) => {
    await lockMsp360Connection(trx, tenant);
    return work(trx);
  });
}

/**
 * Validate and store any provided connection values from one integration's
 * settings page. A page may change only the credentials its integration uses.
 * A credential or auth header change issues a new connection version so each
 * integration can require its own re-test. A failed write restores every
 * value it replaced.
 */
export async function saveMsp360Connection(
  tenant: string,
  consumer: Msp360ConnectionConsumer,
  input: Msp360ConnectionInput,
): Promise<{ status: Msp360ConnectionStatus; credentialsChanged: boolean }> {
  if (!msp360ConnectionConsumer(consumer)) {
    throw new Msp360Error('backup', 'configuration', 'Unknown MSP360 integration.');
  }
  const rmmToken = input.rmmToken?.trim() || undefined;
  const backupUsername = input.backupUsername?.trim() || undefined;
  const backupPassword = input.backupPassword || undefined;
  if (rmmToken && !msp360ConsumerUses(consumer, 'rmm')) {
    throw new Msp360Error('rmm', 'configuration', 'This integration does not use the MSP360 RMM API token.');
  }
  if ((backupUsername || backupPassword || input.backupAuthHeader !== undefined) && !msp360ConsumerUses(consumer, 'backup')) {
    throw new Msp360Error('backup', 'configuration', 'This integration does not use the MSP360 Backup API credentials.');
  }
  if (rmmToken && !accessTokenSchema.safeParse(rmmToken).success) {
    throw new Msp360Error('rmm', 'configuration', 'Enter a valid MSP360 RMM API token.');
  }
  if (input.backupAuthHeader !== undefined && !['Token', 'Bearer'].includes(input.backupAuthHeader)) {
    throw new Msp360Error('backup', 'configuration', 'Choose the MSP360 Backup API token header.');
  }
  if (input.requestsPerMinute !== undefined && (!Number.isInteger(input.requestsPerMinute) ||
    input.requestsPerMinute < MSP360_REQUESTS_PER_MINUTE_MIN || input.requestsPerMinute > MSP360_REQUESTS_PER_MINUTE_MAX)) {
    throw new Msp360Error('rmm', 'configuration',
      `Enter between ${MSP360_REQUESTS_PER_MINUTE_MIN} and ${MSP360_REQUESTS_PER_MINUTE_MAX} requests per minute.`);
  }

  return withConnectionLock(tenant, async (trx) => {
    const secrets = await getSecretProviderInstance();
    const previous = await readSecrets(tenant);
    const nextUsername = backupUsername ?? previous[MSP360_BACKUP_USERNAME_SECRET];
    const nextPassword = backupPassword ?? previous[MSP360_BACKUP_PASSWORD_SECRET];
    if ((nextUsername || nextPassword) &&
      !backupCredentialsSchema.safeParse({ UserName: nextUsername, Password: nextPassword }).success) {
      throw new Msp360Error('backup', 'configuration', 'Enter a valid MSP360 Backup API username and password.');
    }

    const next: Partial<Record<SecretName, string>> = {};
    if (rmmToken) next[MSP360_RMM_TOKEN_SECRET] = rmmToken;
    if (backupUsername) next[MSP360_BACKUP_USERNAME_SECRET] = backupUsername;
    if (backupPassword) next[MSP360_BACKUP_PASSWORD_SECRET] = backupPassword;
    if (input.backupAuthHeader) next[MSP360_BACKUP_AUTH_HEADER_SECRET] = input.backupAuthHeader;
    if (input.requestsPerMinute !== undefined) next[MSP360_REQUESTS_PER_MINUTE_SECRET] = String(input.requestsPerMinute);
    const previousHeader = previous[MSP360_BACKUP_AUTH_HEADER_SECRET] === 'Token' ? 'Token' : 'Bearer';
    const credentialsChanged = (Object.keys(next) as SecretName[]).some((name) => {
      if (name === MSP360_REQUESTS_PER_MINUTE_SECRET) return false;
      if (name === MSP360_BACKUP_AUTH_HEADER_SECRET) return next[name] !== previousHeader;
      return next[name] !== previous[name];
    });
    if (credentialsChanged) next[MSP360_CONNECTION_VERSION_SECRET] = randomUUID();

    const written: SecretName[] = [];
    try {
      for (const [name, value] of Object.entries(next) as Array<[SecretName, string]>) {
        if (value === previous[name]) continue;
        await secrets.setTenantSecret(tenant, name, value);
        written.push(name);
      }
    } catch (error) {
      for (const name of written) {
        await secrets.setTenantSecret(tenant, name, previous[name]).catch(() => undefined);
      }
      throw error instanceof Msp360Error
        ? error
        : new Msp360Error('rmm', 'configuration', 'Unable to save the MSP360 connection. Please try again.');
    }
    const consumers = await readConsumers(tenantDb(trx, tenant));
    return { status: statusOf(fromSecrets({ ...previous, ...next }), consumers), credentialsChanged };
  });
}

/**
 * Turn one MSP360 integration off, then remove the shared connection only if
 * every other integration is off too. `turnOff` runs under the connection
 * lock so the check and the removal see its change.
 */
export async function releaseMsp360Connection(
  tenant: string,
  consumer: Msp360ConnectionConsumer,
  turnOff: (trx: Knex.Transaction) => Promise<void>,
): Promise<{ credentialsRemoved: boolean }> {
  return withConnectionLock(tenant, async (trx) => {
    await turnOff(trx);
    const db = tenantDb(trx, tenant);
    for (const other of MSP360_CONNECTION_CONSUMERS) {
      if (other.key !== consumer && await other.isOn(db)) return { credentialsRemoved: false };
    }
    const secrets = await getSecretProviderInstance();
    const previous = await readSecrets(tenant);
    const cleared: SecretName[] = [];
    try {
      for (const name of SECRET_NAMES) {
        if (previous[name] === null) continue;
        await secrets.setTenantSecret(tenant, name, null);
        cleared.push(name);
      }
    } catch {
      // Restore what was cleared; the thrown error also rolls back `turnOff`.
      for (const name of cleared) {
        await secrets.setTenantSecret(tenant, name, previous[name]).catch(() => undefined);
      }
      throw new Msp360Error('rmm', 'configuration', 'Unable to remove the MSP360 credentials. Please try again.');
    }
    return { credentialsRemoved: true };
  });
}
