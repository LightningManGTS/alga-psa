import { createHash } from 'node:crypto';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { MSP360_RMM_TOKEN_SECRET, Msp360Error } from './contracts';
import { Msp360BackupApiClient } from './backupApiClient';
import { readMsp360Connection, type Msp360StoredConnection } from './credentials';
import { Msp360RmmApiClient } from './rmmApiClient';
import { Msp360Throttle } from './transport';

type CacheEntry<T> = { key: string; throttle: Msp360Throttle; client: T };

const throttles = new Map<string, { requestsPerMinute: number; throttle: Msp360Throttle }>();
const backupClients = new Map<string, CacheEntry<Msp360BackupApiClient>>();
const rmmClients = new Map<string, CacheEntry<Msp360RmmApiClient>>();

/**
 * Drop cached request budgets and API sessions. Builders also rebuild on their
 * own when the stored connection changes, so this only releases them sooner.
 */
export function clearMsp360ConnectionCache(tenant?: string): void {
  for (const cache of [throttles, backupClients, rmmClients]) {
    if (tenant) cache.delete(tenant);
    else cache.clear();
  }
}

/** Every MSP360 client built for a tenant shares one request budget. */
export function msp360TenantThrottle(tenant: string, requestsPerMinute: number): Msp360Throttle {
  const cached = throttles.get(tenant);
  if (cached?.requestsPerMinute === requestsPerMinute) return cached.throttle;
  const throttle = new Msp360Throttle(requestsPerMinute);
  throttles.set(tenant, { requestsPerMinute, throttle });
  return throttle;
}

function cacheKey(values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function reuse<T>(
  cache: Map<string, CacheEntry<T>>,
  tenant: string,
  key: string,
  throttle: Msp360Throttle,
  build: () => T,
): T {
  const cached = cache.get(tenant);
  if (cached?.key === key && cached.throttle === throttle) return cached.client;
  const client = build();
  cache.set(tenant, { key, throttle, client });
  return client;
}

export async function buildMsp360BackupClient(
  tenant: string,
  stored?: Msp360StoredConnection,
): Promise<{ backup: Msp360BackupApiClient; throttle: Msp360Throttle; version: string | null }> {
  const connection = stored ?? await readMsp360Connection(tenant);
  const { backupUsername: username, backupPassword: password, backupAuthHeader: authHeader } = connection;
  if (!username || !password) {
    throw new Msp360Error('backup', 'configuration', 'Enter the MSP360 Backup API username and password.');
  }
  const throttle = msp360TenantThrottle(tenant, connection.requestsPerMinute);
  const key = cacheKey([connection.version, username, password, authHeader,
    process.env.MSP360_BACKUP_API_BASE_URL ?? null]);
  const backup = reuse(backupClients, tenant, key, throttle,
    () => new Msp360BackupApiClient({ username, password, authHeader, throttle }));
  return { backup, throttle, version: connection.version };
}

export async function buildMsp360RmmClient(
  tenant: string,
  stored?: Msp360StoredConnection,
): Promise<{ rmm: Msp360RmmApiClient; throttle: Msp360Throttle; version: string | null }> {
  const connection = stored ?? await readMsp360Connection(tenant);
  if (!connection.rmmToken) throw new Msp360Error('rmm', 'configuration', 'Enter the MSP360 RMM API token.');
  const throttle = msp360TenantThrottle(tenant, connection.requestsPerMinute);
  const key = cacheKey([connection.version, connection.rmmToken, process.env.MSP360_RMM_API_BASE_URL ?? null]);
  const rmm = reuse(rmmClients, tenant, key, throttle, () => new Msp360RmmApiClient({
    // A 401 reloads the current token, so a token saved from either surface is used without a restart.
    loadRmmToken: async () => (await getSecretProviderInstance()).getTenantSecret(tenant, MSP360_RMM_TOKEN_SECRET),
    throttle,
  }));
  return { rmm, throttle, version: connection.version };
}
