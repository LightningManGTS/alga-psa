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

/** Why a host resolved to its company. */
export type Msp360ResolvedReason = 'company_id' | 'unique_name';

/** Why a host could not be attributed to exactly one company. */
export type Msp360UnresolvedReasonCode =
  | 'no_company_evidence'
  | 'unknown_company_id'
  | 'ambiguous_name'
  | 'conflicting_company_evidence'
  | 'repeated_hid';

export type Msp360CompanyAttribution =
  | { status: 'resolved'; companyId: string; companyName: string; reason: Msp360ResolvedReason }
  | {
    status: 'unmatched' | 'ambiguous' | 'conflicting';
    companyId: null;
    companyName: string | null;
    reason: Msp360UnresolvedReasonCode;
  };

/**
 * Attribute a Backup computer to one company in the current directory.
 *
 * The Backup computer feed carries a company id and a company name. The id is
 * the stable key, so it wins when it is present and present in the directory;
 * the name is used only as a fallback when the feed supplied no id. Inconsistent
 * evidence stays unresolved instead of guessing, and the reason is returned so
 * the sync can report the host to the operator.
 */
export function resolveMsp360CompanyAttribution(
  companies: Msp360Company[],
  computers: Msp360BackupComputer[],
): Map<string, Msp360CompanyAttribution> {
  const byName = new Map<string, Msp360Company[]>();
  const byId = new Map<string, Msp360Company>();
  for (const company of companies) {
    byId.set(company.id, company);
    const matches = byName.get(company.name) ?? [];
    matches.push(company);
    byName.set(company.name, matches);
  }

  const unresolved = (
    status: 'unmatched' | 'ambiguous' | 'conflicting',
    reason: Msp360UnresolvedReasonCode,
    companyName: string | null,
  ): Msp360CompanyAttribution => ({ status, companyId: null, companyName, reason });

  const result = new Map<string, Msp360CompanyAttribution>();
  for (const computer of computers) {
    const hid = normalizeMsp360Hid(computer.hid, 'backup');
    const previous = result.get(hid);
    if (previous) {
      const sameCompany = previous.companyId !== null && previous.companyId === computer.companyId;
      if (!sameCompany) {
        result.set(hid, unresolved('conflicting', 'repeated_hid', computer.companyName ?? previous.companyName));
      }
      continue;
    }

    if (computer.companyId) {
      const company = byId.get(computer.companyId);
      if (company) {
        result.set(hid, {
          status: 'resolved',
          companyId: company.id,
          companyName: company.name,
          reason: 'company_id',
        });
      } else {
        result.set(hid, unresolved('unmatched', 'unknown_company_id', computer.companyName));
      }
      continue;
    }

    const name = computer.companyName?.trim() ?? '';
    if (!name) {
      result.set(hid, unresolved('unmatched', 'no_company_evidence', null));
      continue;
    }
    const matches = byName.get(name) ?? [];
    if (matches.length === 1) {
      result.set(hid, {
        status: 'resolved',
        companyId: matches[0].id,
        companyName: matches[0].name,
        reason: 'unique_name',
      });
    } else {
      result.set(hid, unresolved(
        matches.length > 1 ? 'ambiguous' : 'unmatched',
        matches.length > 1 ? 'ambiguous_name' : 'no_company_evidence',
        name,
      ));
    }
  }
  return result;
}
