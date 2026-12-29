import type { tenantDb } from '@alga-psa/db';
import { normalizeMsp360Hid } from './contracts';
import type { Msp360BackupComputer } from './backupApiClient';

export type Msp360Company = { id: string; name: string };

export interface Msp360CompanyMapping {
  mapping_id: string;
  external_organization_id: string;
  external_organization_name: string | null;
  client_id: string;
  auto_sync_assets: boolean;
  contact_assignment_mode: string | null;
}

/** MSP360 companies the tenant has mapped to an Alga client. */
export async function listMsp360MappedCompanies(
  db: ReturnType<typeof tenantDb>,
  integrationId: string,
): Promise<Msp360CompanyMapping[]> {
  return db.table('rmm_organization_mappings')
    .where({ integration_id: integrationId })
    .whereNotNull('client_id')
    .select('mapping_id', 'external_organization_id', 'external_organization_name', 'client_id',
      'auto_sync_assets', 'contact_assignment_mode');
}

export type Msp360CompanyAttribution =
  | { status: 'resolved'; companyId: string; companyName: string }
  | { status: 'unmatched' | 'ambiguous' | 'conflicting'; companyId: null; companyName: string };

/**
 * The Backup computer feed supplies a company name, not a stable company id.
 * Resolve only an exact, unique name from the current company directory.
 */
export function resolveMsp360CompanyAttribution(
  companies: Msp360Company[],
  computers: Msp360BackupComputer[],
): Map<string, Msp360CompanyAttribution> {
  const byName = new Map<string, Msp360Company[]>();
  for (const company of companies) {
    const matches = byName.get(company.name) ?? [];
    matches.push(company);
    byName.set(company.name, matches);
  }

  const result = new Map<string, Msp360CompanyAttribution>();
  for (const computer of computers) {
    const hid = normalizeMsp360Hid(computer.hid, 'backup');
    const previous = result.get(hid);
    if (previous) {
      result.set(hid, { status: 'conflicting', companyId: null, companyName: computer.companyName });
      continue;
    }
    const matches = byName.get(computer.companyName) ?? [];
    if (matches.length === 1) {
      result.set(hid, {
        status: 'resolved',
        companyId: matches[0].id,
        companyName: computer.companyName,
      });
    } else {
      result.set(hid, {
        status: matches.length > 1 ? 'ambiguous' : 'unmatched',
        companyId: null,
        companyName: computer.companyName,
      });
    }
  }
  return result;
}
