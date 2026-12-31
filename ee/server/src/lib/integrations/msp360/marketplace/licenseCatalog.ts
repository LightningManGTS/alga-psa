import type { Msp360PriceRow } from 'server/src/lib/api/schemas/msp360Pricing';

// The purchase catalog includes products that never appear in the assignment feed.
const scopes = new Map<string, Msp360PriceRow['scope']>([
  ['Server', 'customer'],
  ['Desktop', 'customer'],
  ['VM Server', 'customer'],
  ['VM Server Socket', 'customer'],
  ['Microsoft 365 / Google Workspace', 'customer'],
  ['File Backup', 'customer'],
  ['MS SQL Server', 'customer'],
  ['Ultimate', 'customer'],
  ['MS Exchange', 'customer'],
  ['MS SQL Server + MS Exchange', 'customer'],
  ['SharePoint / Teams / Shared Drives', 'organization'],
  ['Deep Instinct', 'customer'],
  ['RMM (per administrator)', 'administrator'],
  ['Connect (per administrator)', 'administrator'],
  ['Advanced Rebranding & Custom SSL', 'tenant'],
  ['Restore to EC2 / Azure VM', 'tenant'],
  ['Premium Support', 'tenant'],
]);

export const msp360QuoteCatalog = Array.from(scopes.keys());

export function msp360LicenseScope(type: string): Msp360PriceRow['scope'] {
  return scopes.get(type) ?? 'customer';
}

export function isMsp360CustomerLicense(type: string): boolean {
  const scope = msp360LicenseScope(type);
  return scope === 'customer' || scope === 'organization';
}
