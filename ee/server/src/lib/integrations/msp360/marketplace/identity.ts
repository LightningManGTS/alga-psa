import { createHash } from 'node:crypto';
import { MSP360_BACKUP_PASSWORD_SECRET, MSP360_BACKUP_USERNAME_SECRET, MSP360_PROVIDER } from '../contracts';

export const MSP360_MARKETPLACE_PROVIDER_KEY = MSP360_PROVIDER;
/** MSP360 Managed Backup REST API v2, the only namespace this provider reads. */
export const MSP360_MARKETPLACE_NAMESPACE = 'mbs-v2';

/**
 * The Backup API has no provider-account id, so the scope is derived from the
 * login. The username is not stored; a different login gives a different scope.
 */
export function msp360MarketplaceAccountScope(backupUsername: string): string {
  const normalized = backupUsername.trim().toLowerCase();
  if (!normalized) throw new Error('An MSP360 Backup API username is required to derive the account scope.');
  return `login-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
}

/** The secret refs a connection must carry: each slot names the shared connection secret of the same name. */
export const MSP360_MARKETPLACE_SECRET_REFS: Readonly<Record<string, string>> = Object.freeze({
  [MSP360_BACKUP_USERNAME_SECRET]: MSP360_BACKUP_USERNAME_SECRET,
  [MSP360_BACKUP_PASSWORD_SECRET]: MSP360_BACKUP_PASSWORD_SECRET,
});

export function hasMsp360SecretRefs(refs: Readonly<Record<string, string>> | null | undefined): boolean {
  return !!refs && Object.keys(refs).length === Object.keys(MSP360_MARKETPLACE_SECRET_REFS).length
    && Object.entries(MSP360_MARKETPLACE_SECRET_REFS).every(([key, value]) => refs[key] === value);
}
