import type {
  MarketplaceIdentityPartitionOutcome,
  MarketplaceIdentityPartitionResolver,
} from '../../marketplace/poolAllocationContracts';
import { msp360CoverageAllows, type Msp360Coverage, type Msp360CoverageKind } from './coverage';

/**
 * Attributes a company's share of one MSP360 pool to the Alga client the
 * company is mapped to, when its coverage toggle for the pool's type is on
 * (PRD "Company attribution", items 2 and 5). Pure: the sync loads mappings
 * and coverage once and passes them in.
 */

export const MSP360_PARTITION_RESOLVER_KEY = 'msp360-coverage';
export const MSP360_EXCLUDED_BY_COVERAGE = 'msp360_excluded_by_coverage';
export const MSP360_NO_CLIENT_MAPPING = 'no_client_mapping';

const SUBJECT_PREFIX = 'company:';

export const msp360AllocationSubjectKey = (companyId: string) => `${SUBJECT_PREFIX}${companyId}`;

export function msp360CompanyIdFromSubjectKey(subjectKey: string): string {
  if (!subjectKey.startsWith(SUBJECT_PREFIX) || subjectKey.length === SUBJECT_PREFIX.length) {
    throw new Error(`MSP360 allocation subjects must be "${SUBJECT_PREFIX}<company id>", got "${subjectKey}".`);
  }
  return subjectKey.slice(SUBJECT_PREFIX.length);
}

export interface Msp360PartitionResolverInput {
  coverage: Msp360Coverage;
  coverageVersion: string;
  /** MSP360 company id → Alga client id, from the MSP360 RMM company mappings. */
  companyClients: ReadonlyMap<string, string>;
  kind: Msp360CoverageKind;
  type: string;
}

export function createMsp360PartitionResolver(input: Msp360PartitionResolverInput): MarketplaceIdentityPartitionResolver {
  const { coverage, coverageVersion, companyClients, kind, type } = input;
  return {
    resolverKey: MSP360_PARTITION_RESOLVER_KEY,
    resolvePartition(request) {
      return request.subjects.map((subject): MarketplaceIdentityPartitionOutcome => {
        const allocationSubjectKey = subject.allocationSubjectKey;
        const companyId = msp360CompanyIdFromSubjectKey(allocationSubjectKey);
        const metadata = { coverageVersion, kind, type, companyId };
        const clientId = companyClients.get(companyId);
        if (!clientId) {
          return {
            allocationSubjectKey,
            status: 'unallocated',
            clientId: null,
            reasonCode: MSP360_NO_CLIENT_MAPPING,
            reasonDetail: 'The MSP360 company is not mapped to an Alga client.',
            partitionRuleRef: MSP360_PARTITION_RESOLVER_KEY,
            metadata,
          };
        }
        if (!msp360CoverageAllows(coverage, companyId, kind, type)) {
          return {
            allocationSubjectKey,
            status: 'unallocated',
            clientId: null,
            reasonCode: MSP360_EXCLUDED_BY_COVERAGE,
            reasonDetail: `Coverage for ${type} is off for this company on the MSP360 card.`,
            partitionRuleRef: MSP360_PARTITION_RESOLVER_KEY,
            metadata,
          };
        }
        return {
          allocationSubjectKey,
          status: 'unique',
          clientId,
          partitionRuleRef: MSP360_PARTITION_RESOLVER_KEY,
          metadata,
        };
      });
    },
  };
}
