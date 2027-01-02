import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { Msp360EmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const msp360Emulator: EmulatorPackage<Msp360EmulatorCore> = {
  id: 'msp360',
  displayName: 'MSP360',
  defaultPort: 4170,
  createCore: (env) => new Msp360EmulatorCore(env),
  register,
  wire,
};

export default msp360Emulator;
export { msp360Emulator as emulator };
export {
  MSP360_BACKUP_TOKEN_TTL_SECONDS,
  MSP360_DEFAULT_CREDENTIALS,
  MSP360_DEFAULT_MAX_PAGE_SIZE,
  MSP360_DEFAULT_PAGE_SIZE,
  Msp360EmulatorCore,
  Msp360WireError,
  STAT_KINDS,
  normalizeHid,
  publishedHid,
} from './core';
export type {
  BackupAuthHeader,
  BackupPlatforms,
  Msp360Config,
  Msp360Faults,
  OperationFault,
  StatKind,
} from './core';
export {
  MSP360_SEED_COMPUTER_COUNT,
  MSP360_SEED_STATES,
  SEED_AGED_STAT_TIME,
  SEED_STAT_TIME,
  createSeedCompanies,
  createSeedComputers,
  seedHid,
} from './seed';
export type {
  BackupListing,
  Msp360AppId,
  Msp360SeedAlert,
  Msp360SeedCompany,
  Msp360SeedComputer,
  Msp360SeedSoftware,
  Msp360SeedSummary,
} from './seed';
