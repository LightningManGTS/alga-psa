export const SEED_STAT_TIME = '2026-12-01T00:00:00Z';
/** Latest hourly sample of the two seeded offline hosts, three days before the seed clock. */
export const SEED_AGED_STAT_TIME = '2026-11-28T00:00:00Z';

/**
 * Synthetic state values. MSP360 publishes `HostInfo.computerState` only as
 * the int32 enum [0,1,2,3] and `SummaryInfo.computerState` and
 * `SummaryStateInfo.state` as nullable strings, with no meanings (RF00). These
 * are the emulator's choices; Alga tests inject a matching vocabulary instead
 * of treating them as production facts.
 */
export const MSP360_SEED_STATES = {
  hostOnline: 1,
  hostOffline: 0,
  summaryOnline: 'Online',
  summaryOffline: 'Offline',
  smartHealthy: 'Ok',
  smartCritical: 'Critical',
} as const;

export interface Msp360SeedCompany {
  Id: string;
  Name: string;
  StorageLimit: number;
  LicenseSettings: 0 | 1 | 2;
  DefaultLicense: number;
  AllowedLicenses: number[];
}

export function companyRecord(id: string, name: string): Msp360SeedCompany {
  return { Id: id, Name: name, StorageLimit: 0, LicenseSettings: 0, DefaultLicense: -1, AllowedLicenses: [] };
}

export const createSeedCompanies = (): Msp360SeedCompany[] =>
  ['A', 'B', 'C', 'D'].map((suffix, index) => companyRecord(`00000000-0000-4000-8000-00000000000${index + 1}`, `Fixture ${suffix}`));

export type Msp360Platform = 'Windows' | 'Windows Server' | 'macOS' | 'Linux';
/** `extended` rows leave the Backup listing when it is narrowed to Windows; `none` rows are never listed. */
export type BackupListing = 'windows' | 'extended' | 'none';
/** Agent applications the Backup listing reports in `Apps`. */
export type Msp360AppId = 'rmm' | 'backup' | 'ra';

export interface Msp360SeedDisk {
  basic: { deviceId: string; pnpDeviceId: string; model: string; type: string; serial: string };
  driveLetters: {
    letterName: string;
    fileSystem: string;
    totalSpace: number;
    freeSpace: number;
    availableFreeSpace: number;
    volumeLabel: string;
    currentPercent: number;
    currentState: string;
    currentDescription: string;
  }[];
  status: string;
  isStatusOk: string;
  hasSmartInfo: boolean;
}

export interface Msp360SeedSoftware {
  identifyingNumber: string;
  name: string;
  description: string;
  vendor: string;
  version: string;
  canUninstall: 0 | 1 | 2;
  user: string;
  packageID: string;
  availableVersion: string;
  packageSource: string;
  dataDeleted: boolean;
}

export interface Msp360SeedAlert {
  alertId: string;
  type: string;
  state: string;
  title: string;
  message: string;
  data: string;
  beginUtcTime: string;
  endUtcTime: string | null;
  isLiveAlert: boolean;
  isNewAlert: boolean;
  postAction: string;
}

export interface Msp360SummaryState {
  title: string;
  state: string | null;
  value: string;
  description: string;
}

export interface Msp360SeedSummary {
  computerState: string | null;
  pendingReboot: boolean | null;
  alerts: Msp360SeedAlert[];
  hdd: Msp360SummaryState;
  smart: Msp360SummaryState;
}

export interface Msp360SeedComputer {
  /** Normalized: unbraced and lower-case. Fleet headers serve it braced and upper-case. */
  hid: string;
  /** Time of the latest hourly sample, served as every stat report's `time`. */
  statTime: string;
  info: Record<string, unknown> & { computerName: string; osName: string };
  disks: Msp360SeedDisk[];
  /** `null` models a computer the software walk omits; `[]` is an explicitly empty inventory. */
  software: Msp360SeedSoftware[] | null;
  summary: Msp360SeedSummary;
  backupListing: BackupListing;
  companyId: string | null;
  apps: Msp360AppId[];
}

const GIB = 1024 ** 3;

export const isWindowsPlatform = (osName: string) => osName.startsWith('Windows');

function platformOf(number: number): Msp360Platform {
  if ([17, 24].includes(number)) return 'macOS';
  if ([18, 25].includes(number)) return 'Linux';
  return [9, 10].includes(number) ? 'Windows Server' : 'Windows';
}

// H17 and H18 carry the only cross-platform attributions, both to company B.
function companyIndexOf(number: number): number | null {
  if (number <= 10) return 0;
  if (number <= 18) return 1;
  if (number <= 21) return 2;
  if (number <= 23) return 3;
  return null;
}

// Every seed computer runs the RMM agent; a few also run Backup, at least one per company.
const BACKUP_AGENTS = [1, 2, 11, 19, 22];

function disksOf(number: number, platform: Msp360Platform): Msp360SeedDisk[] {
  const volumes = isWindowsPlatform(platform) ? ['C:', 'D:'] : ['/', '/data'];
  const count = number === 1 || number % 5 === 0 ? 2 : 1;
  return Array.from({ length: count }, (_, diskIndex) => ({
    basic: {
      deviceId: `disk-${number}-${diskIndex}`,
      pnpDeviceId: `PNP-${number}-${diskIndex}`,
      model: `Fixture Disk ${diskIndex + 1}`,
      type: 'SSD',
      serial: `fixture-disk-serial-${number}-${diskIndex}`,
    },
    driveLetters: [{
      letterName: volumes[diskIndex],
      fileSystem: platform === 'macOS' ? 'APFS' : platform === 'Linux' ? 'ext4' : 'NTFS',
      totalSpace: 500 * GIB,
      freeSpace: (100 + number) * GIB,
      availableFreeSpace: (90 + number) * GIB,
      volumeLabel: `Volume ${diskIndex + 1}`,
      currentPercent: 80 - number / 2,
      currentState: 'Ok',
      currentDescription: 'Healthy',
    }],
    status: 'OK',
    isStatusOk: 'true',
    hasSmartInfo: true,
  }));
}

function packageSourceOf(platform: Msp360Platform): string {
  if (platform === 'macOS') return 'homebrew';
  return platform === 'Linux' ? '' : 'winget';
}

function softwareOf(number: number, platform: Msp360Platform): Msp360SeedSoftware[] | null {
  if (number === 3) return null;
  if (number === 2) return [];
  const rows: Msp360SeedSoftware[] = [{
    identifyingNumber: `{fixture-app-${number}}`,
    name: 'Fixture Editor',
    description: 'Synthetic software row',
    vendor: 'Fixture Vendor',
    version: `1.${number}.0`,
    canUninstall: 1,
    user: '',
    packageID: `fixture.editor.${number}`,
    availableVersion: number % 4 === 0 ? `2.${number}.0` : '',
    packageSource: packageSourceOf(platform),
    dataDeleted: false,
  }];
  if (number === 5) {
    rows.push({
      ...rows[0],
      identifyingNumber: '{fixture-legacy-5}',
      name: 'Fixture Legacy Tool',
      version: '0.9.0',
      packageID: 'fixture.legacy.5',
      availableVersion: '',
      dataDeleted: true,
    });
  }
  return rows;
}

export function defaultSummary(): Msp360SeedSummary {
  return {
    computerState: MSP360_SEED_STATES.summaryOnline,
    pendingReboot: false,
    alerts: [],
    hdd: { title: 'Disk', state: 'Ok', value: '', description: '' },
    smart: { title: 'SMART', state: MSP360_SEED_STATES.smartHealthy, value: '', description: '' },
  };
}

export function seedAlert(id: string, beginUtcTime: string, patch: Partial<Msp360SeedAlert> = {}): Msp360SeedAlert {
  return {
    alertId: id,
    type: 'Fixture',
    state: 'Warning',
    title: 'Synthetic alert',
    message: 'Synthetic alert raised by the emulator',
    data: '',
    beginUtcTime,
    endUtcTime: null,
    isLiveAlert: true,
    isNewAlert: true,
    postAction: '',
    ...patch,
  };
}

const OFFLINE = [7, 13];

// Hourly-signal variety on mapped companies A and B, away from the RF05 and RF06 hosts H01–H05.
function summaryOf(number: number): Msp360SeedSummary {
  const summary = defaultSummary();
  if (OFFLINE.includes(number)) summary.computerState = MSP360_SEED_STATES.summaryOffline;
  if (number === 6 || number === 12) summary.pendingReboot = true;
  if (number === 8) {
    summary.alerts = [
      seedAlert('algasim-alert-8-1', '2026-11-30T22:00:00Z'),
      seedAlert('algasim-alert-8-2', '2026-11-30T23:00:00Z', { title: 'Second synthetic alert' }),
    ];
  }
  if (number === 14) {
    summary.alerts = [
      seedAlert('algasim-alert-14-1', '2026-11-30T23:00:00Z'),
      seedAlert('algasim-alert-14-2', '2026-11-29T00:00:00Z', {
        endUtcTime: '2026-11-29T01:00:00Z', isLiveAlert: false, isNewAlert: false, title: 'Ended synthetic alert',
      }),
    ];
  }
  if (number === 9) {
    summary.smart = { title: 'SMART', state: MSP360_SEED_STATES.smartCritical, value: '', description: 'Synthetic failing disk' };
  }
  if (number === 16) {
    summary.computerState = null;
    summary.pendingReboot = null;
  }
  return summary;
}

export const MSP360_SEED_COMPUTER_COUNT = 25;

export const seedHid = (number: number) => `00000000-0000-4000-800a-${String(number).padStart(12, '0')}`;

export function createSeedComputers(): Msp360SeedComputer[] {
  const companies = createSeedCompanies();
  return Array.from({ length: MSP360_SEED_COMPUTER_COUNT }, (_, index) => {
    const number = index + 1;
    const platform = platformOf(number);
    const companyIndex = companyIndexOf(number);
    const offline = OFFLINE.includes(number);
    return {
      hid: seedHid(number),
      statTime: offline ? SEED_AGED_STAT_TIME : SEED_STAT_TIME,
      info: {
        computerName: `H${String(number).padStart(2, '0')}`,
        osName: platform,
        osType: platform === 'macOS' ? 'macOS' : platform === 'Linux' ? 'Linux' : 'Windows',
        productType: platform === 'Windows Server' ? 'Server' : platform === 'Windows' ? 'Workstation' : '',
        version: `10.0.${19000 + number}`,
        userName: `fixture.user${number}`,
        userDomainName: 'FIXTURE',
        network: { ip4Address: `10.0.0.${number}`, macAddress: `02:00:00:00:00:${number.toString(16).padStart(2, '0')}` },
        timeZone: 'UTC',
        lastBoot: '2026-11-28T08:00:00Z',
        cpuName: 'Fixture CPU',
        // The schema types this as a nullable string without a unit; the seed serves bytes.
        totalPhysicalMemory: String(16 * GIB),
        manufactured: 'Fixture Systems',
        serialNumber: `fixture-serial-${number}`,
        model: `Fixture ${platform} Host`,
        computerState: offline ? MSP360_SEED_STATES.hostOffline : MSP360_SEED_STATES.hostOnline,
        updatesInfo: { updateServiceFound: true, availableUpdatesCount: number === 1 ? 3 : number % 3 },
      },
      disks: disksOf(number, platform),
      software: softwareOf(number, platform),
      summary: summaryOf(number),
      backupListing: isWindowsPlatform(platform) ? 'windows' : 'extended',
      companyId: companyIndex === null ? null : companies[companyIndex].Id,
      apps: BACKUP_AGENTS.includes(number) ? ['backup', 'rmm'] : ['rmm'],
    };
  });
}

// ── Licensing and storage (MF02, MF16) ─────────────────────────────────────

/** Backup users: UA and UA2 belong to Fixture A, UB to B and UC to C. */
export const MSP360_SEED_USER_IDS = {
  UA: '00000000-0000-4000-800c-000000000001',
  UA2: '00000000-0000-4000-800c-000000000002',
  UB: '00000000-0000-4000-800c-000000000003',
  UC: '00000000-0000-4000-800c-000000000004',
} as const;

export interface Msp360SeedLicense {
  ID: string;
  Number: number;
  ComputerName: string;
  OperatingSystem: string;
  IsTrial: boolean;
  IsTaken: boolean;
  LicenseType: string;
  DateExpired: string | null;
  Transaction: string;
  User: string;
  UserID: string;
}

export interface Msp360SeedDestination {
  ID: string;
  /** Bytes, as on the live tenant. */
  CurrentVolume: number;
  PackageID: number;
  AccountID: string;
  AccountDisplayName: string;
  Destination: string;
  DestinationDisplayName: string;
}

export interface Msp360SeedUser {
  ID: string;
  Email: string;
  FirstName: string;
  LastName: string;
  NotificationEmails: string[];
  /** The company name, as `GET /api/Companies` serves it. */
  Company: string;
  Enabled: boolean;
  LicenseManagmentMode: number;
  DestinationList: Msp360SeedDestination[];
}

export interface Msp360SeedAccount {
  ResellerAccountID: string | null;
  AccountID: string;
  DateCreated: string;
  DisplayName: string;
  StorageType: string;
  Destinations: string[];
}

export interface Msp360SeedPackage {
  ID: number;
  Cost: number;
  Description: string;
  Enabled: boolean;
  Name: string;
  StorageLimit: number;
  isGlacierRestoreLimit: boolean;
  RestoreLimit: number;
  GlacierRestoreType: number;
  UseRestoreLimit: boolean;
}

/** A `PUT /api/Billing/Details` row. `SizeBackup` is bytes; omitting it models the missing-field case. */
export interface Msp360SeedDetailRow {
  Computer: string;
  SizeBackup?: number;
  SizeRestore: number;
  Prefix: string;
  AccountID: string;
  Destination: string;
}

/** Billing/Details rows by `YYYY-MM`, then by user id. A user absent from a month has no rows. */
export type Msp360SeedBillingDetails = Record<string, Record<string, Msp360SeedDetailRow[]>>;

export const createSeedLicenses = (): Msp360SeedLicense[] => Array.from({ length: 45 }, (_, index) => {
  const number = index + 1;
  const isTrial = number > 40;
  const isTaken = number <= 36 || isTrial;
  const userId = isTaken ? (number <= 20 || isTrial ? MSP360_SEED_USER_IDS.UA : MSP360_SEED_USER_IDS.UB) : '';
  return {
    ID: `L${String(number).padStart(2, '0')}`,
    Number: number,
    ComputerName: isTaken ? `H${String(number).padStart(2, '0')}` : '',
    OperatingSystem: isTaken ? 'Windows' : '',
    IsTrial: isTrial,
    IsTaken: isTaken,
    LicenseType: 'FixtureSeat',
    DateExpired: isTrial ? '2027-01-15T00:00:00' : null,
    Transaction: '',
    User: '',
    UserID: userId,
  };
});

export function seedDestination(accountId: string, currentVolume: number, suffix: string): Msp360SeedDestination {
  return {
    ID: `dest-${suffix}`,
    CurrentVolume: currentVolume,
    PackageID: 1,
    AccountID: accountId,
    AccountDisplayName: accountId,
    Destination: `fixture-${suffix}`,
    DestinationDisplayName: `Fixture ${suffix}`,
  };
}

export function seedUser(id: string, company: string, alias: string, destinations: Msp360SeedDestination[]): Msp360SeedUser {
  return {
    ID: id,
    Email: `${alias.toLowerCase()}@fixture.invalid`,
    FirstName: 'Fixture',
    LastName: alias,
    NotificationEmails: [],
    Company: company,
    Enabled: true,
    LicenseManagmentMode: 0,
    DestinationList: destinations,
  };
}

export const createSeedUsers = (): Msp360SeedUser[] => [
  seedUser(MSP360_SEED_USER_IDS.UA, 'Fixture A', 'UA', [
    seedDestination('ACC-B2', 1_100_000_000, 'ua-b2'),
    seedDestination('ACC-L', 0, 'ua-local'),
  ]),
  seedUser(MSP360_SEED_USER_IDS.UA2, 'Fixture A', 'UA2', [seedDestination('ACC-B2', 400_000_000, 'ua2-b2')]),
  seedUser(MSP360_SEED_USER_IDS.UB, 'Fixture B', 'UB', [
    seedDestination('ACC-B2', 2_000_000_000, 'ub-b2'),
    seedDestination('ACC-S3', 1, 'ub-s3'),
  ]),
  seedUser(MSP360_SEED_USER_IDS.UC, 'Fixture C', 'UC', [seedDestination('ACC-B2', 3_000_000_000, 'uc-b2')]),
];

const account = (AccountID: string, StorageType: string): Msp360SeedAccount => ({
  ResellerAccountID: null,
  AccountID,
  DateCreated: '2026-01-01T00:00:00',
  DisplayName: `Fixture ${StorageType}`,
  StorageType,
  Destinations: [],
});

/** Live storage type strings (MF00). `ACC-X` is deliberately unlisted. */
export const createSeedAccounts = (): Msp360SeedAccount[] => [
  account('ACC-B2', 'BackblazeB2'),
  account('ACC-S3', 'AmazonS3'),
  account('ACC-AZ', 'Azure'),
  account('ACC-L', 'LocalFS'),
];

export const createSeedPackages = (): Msp360SeedPackage[] => [
  {
    ID: 1, Cost: 0, Description: 'Synthetic package', Enabled: true, Name: 'Fixture Plan', StorageLimit: 1000,
    isGlacierRestoreLimit: false, RestoreLimit: 0, GlacierRestoreType: 0, UseRestoreLimit: false,
  },
  {
    ID: 2, Cost: 0, Description: 'Disabled synthetic package', Enabled: false, Name: 'Fixture Retired Plan', StorageLimit: 0,
    isGlacierRestoreLimit: false, RestoreLimit: 0, GlacierRestoreType: 0, UseRestoreLimit: false,
  },
];

const detailRow = (AccountID: string, SizeBackup: number | undefined, Destination: string): Msp360SeedDetailRow => ({
  Computer: 'H01',
  ...(SizeBackup === undefined ? {} : { SizeBackup }),
  SizeRestore: 0,
  Prefix: 'H01',
  AccountID,
  Destination,
});

/** December 2026 (MF16). Destinations are formatted differently from the Users ones, as live. */
export const createSeedBillingDetails = (): Msp360SeedBillingDetails => ({
  '2026-12': {
    [MSP360_SEED_USER_IDS.UA]: [
      detailRow('ACC-B2', 1_200_000_000, 'b2://fixture-bucket/ua'),
      detailRow('ACC-L', 0, 'D:\\Backups\\ua'),
      detailRow('ACC-X', 5_000_000_000, 'E:\\LocalBackup\\ua'),
    ],
    [MSP360_SEED_USER_IDS.UB]: [
      detailRow('ACC-B2', 999_999_999, 'b2://fixture-bucket/ub'),
      detailRow('ACC-S3', undefined, 's3://fixture-bucket/ub'),
    ],
    [MSP360_SEED_USER_IDS.UC]: [detailRow('ACC-B2', 3_000_000_000, 'b2://fixture-bucket/uc')],
  },
});
