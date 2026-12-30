import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  type MarketplaceCredentialRequirement,
  type MarketplaceMeasureDescriptor,
  type MarketplaceProviderRegistration,
  type MarketplaceStreamDescriptor,
} from '../../marketplace/contracts';
import { MSP360_BACKUP_PASSWORD_SECRET, MSP360_BACKUP_USERNAME_SECRET } from '../contracts';
import { MSP360_MARKETPLACE_PROVIDER_KEY } from './identity';
import {
  MSP360_ASSIGNMENT_MEASURE,
  MSP360_LICENSE_POOL_MEASURES,
  MSP360_SEAT_UNIT,
  MSP360_STORAGE_MEASURES,
  MSP360_STORAGE_UNIT,
} from './records';
import { createMsp360ConsumptionReader, type Msp360ConsumptionReaderDeps } from './consumption';

/**
 * The MSP360 Marketplace provider descriptor. Pure metadata: building it reads
 * nothing, so capability discovery never touches the network or secrets.
 * PRD "Capability matrix and normalized records" defines every entry.
 */

const seatMeasure = (
  measure: string,
  displayName: string,
  entityFamilies: MarketplaceMeasureDescriptor['entityFamilies'],
  description: string,
): MarketplaceMeasureDescriptor => ({
  measure,
  displayName,
  entityFamilies,
  valueType: 'integer_seat',
  supportedUnits: [MSP360_SEAT_UNIT],
  currencyRequirement: 'none',
  description,
});

const storageMeasure = (measure: string, displayName: string, description: string): MarketplaceMeasureDescriptor => ({
  measure,
  displayName,
  entityFamilies: ['statement', 'pool'],
  valueType: 'fractional_usage',
  supportedUnits: [MSP360_STORAGE_UNIT],
  currencyRequirement: 'none',
  description,
});

const [TAKEN_SEATS, AVAILABLE_SEATS, TRIAL_SEATS] = MSP360_LICENSE_POOL_MEASURES;
const [STORAGE_CURRENT, STORAGE_MONTHLY] = MSP360_STORAGE_MEASURES;

export const MSP360_MARKETPLACE_MEASURES: readonly MarketplaceMeasureDescriptor[] = [
  seatMeasure(TAKEN_SEATS, 'Paid taken licenses', ['pool'], 'Paid MSP360 licenses of one type that are assigned to a user.'),
  seatMeasure(AVAILABLE_SEATS, 'Available licenses', ['pool'], 'MSP360 licenses of one type that no user holds.'),
  seatMeasure(TRIAL_SEATS, 'Trial licenses', ['pool'], 'Taken MSP360 trial licenses. Informational; never billed.'),
  seatMeasure(MSP360_ASSIGNMENT_MEASURE, 'Assigned licenses', ['assignment'],
    'Paid taken licenses of one type held by one MSP360 company.'),
  storageMeasure(STORAGE_CURRENT, 'Current storage',
    'Backup storage in use at the observation, per storage type, from user destinations.'),
  storageMeasure(STORAGE_MONTHLY, 'Monthly storage',
    'Billing/Details SizeBackup for a completed month, per storage type.'),
];

const stream = (
  streamKey: string,
  displayName: string,
  entityFamilies: MarketplaceStreamDescriptor['entityFamilies'],
  measures: readonly string[],
  description: string,
): MarketplaceStreamDescriptor => ({
  streamKey,
  readerKind: 'consumption',
  displayName,
  entityFamilies,
  feedModes: ['snapshot'],
  removalSemantics: 'explicit_only',
  measures,
  description,
});

export const MSP360_MARKETPLACE_STREAMS: readonly MarketplaceStreamDescriptor[] = [
  stream('balances', 'License balances', ['pool'], MSP360_LICENSE_POOL_MEASURES,
    'Paid taken, available and trial licenses per license type.'),
  stream('assignments', 'License assignments', ['assignment'], [MSP360_ASSIGNMENT_MEASURE],
    'Paid taken licenses per company and license type.'),
  stream('usage', 'Storage usage', ['statement'], MSP360_STORAGE_MEASURES,
    'Current and completed-month storage per company and storage type.'),
  stream('storage_pools', 'Storage totals', ['pool'], MSP360_STORAGE_MEASURES,
    'Storage per storage type across all companies, including unattributed storage.'),
];

export const MSP360_MARKETPLACE_CREDENTIALS: readonly MarketplaceCredentialRequirement[] = [
  {
    key: MSP360_BACKUP_USERNAME_SECRET,
    label: 'MSP360 Backup API username',
    required: true,
    storageMode: 'tenant_secret_ref',
    secretKind: 'custom',
    description: 'The shared MSP360 connection Backup API username.',
  },
  {
    key: MSP360_BACKUP_PASSWORD_SECRET,
    label: 'MSP360 Backup API password',
    required: true,
    storageMode: 'tenant_secret_ref',
    secretKind: 'custom',
    description: 'The shared MSP360 connection Backup API password.',
  },
];

export function createMsp360MarketplaceProvider(
  deps: Msp360ConsumptionReaderDeps = {},
): MarketplaceProviderRegistration {
  return {
    providerKey: MSP360_MARKETPLACE_PROVIDER_KEY,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: 'MSP360',
    readerKinds: ['consumption'],
    streams: MSP360_MARKETPLACE_STREAMS,
    measures: MSP360_MARKETPLACE_MEASURES,
    feedModes: ['snapshot'],
    removalSemantics: ['explicit_only'],
    credentialRequirements: MSP360_MARKETPLACE_CREDENTIALS,
    readers: { consumption: createMsp360ConsumptionReader(deps) },
  };
}
