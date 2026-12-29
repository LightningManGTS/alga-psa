export const SEED_STAT_TIME = '2026-12-01T00:00:00Z';

export const companies = ['A', 'B', 'C', 'D'].map((suffix, index) => ({
  Id: `00000000-0000-4000-8000-00000000000${index + 1}`,
  Name: `Fixture ${suffix}`,
  StorageLimit: 0,
  LicenseSettings: 0,
  DefaultLicense: -1,
  AllowedLicenses: [],
}));

export type Msp360Platform = 'Windows' | 'Windows Server' | 'macOS' | 'Linux';
export type BackupListing = 'windows' | 'extended' | 'none';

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

export interface Msp360SeedSummary {
  computerState: string;
  pendingReboot: boolean | null;
  alerts: {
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
  }[];
  hdd: { title: string; state: string; value: string; description: string };
  smart: { title: string; state: string; value: string; description: string };
}

export interface Msp360SeedDevice {
  hid: string;
  statTime: string;
  info: Record<string, unknown> & { computerName: string; osName: string };
  disks: Msp360SeedDisk[];
  /** `null` models a device the software walk omits; `[]` is an explicitly empty inventory. */
  software: Msp360SeedSoftware[] | null;
  summary: Msp360SeedSummary;
  /** Which Backup computer listings include this device. */
  backupListing: BackupListing;
  companyId: string | null;
}

const GIB = 1024 ** 3;

function platformOf(number: number): Msp360Platform {
  if ([17, 24].includes(number)) return 'macOS';
  if ([18, 25].includes(number)) return 'Linux';
  return [9, 10].includes(number) ? 'Windows Server' : 'Windows';
}

// Devices 17 and 18 carry the only verified cross-platform attributions, both to company B.
function companyIndexOf(number: number): number | null {
  if (number <= 10) return 0;
  if (number <= 18) return 1;
  if (number >= 19 && number <= 21) return 2;
  if (number === 22 || number === 23) return 3;
  return null;
}

function backupListingOf(number: number): BackupListing {
  if (number === 17 || number === 18) return 'extended';
  return companyIndexOf(number) === null ? 'none' : 'windows';
}

function disksOf(number: number, platform: Msp360Platform): Msp360SeedDisk[] {
  const volumes = platform === 'Windows' || platform === 'Windows Server' ? ['C:', 'D:'] : ['/', '/data'];
  const count = number % 5 === 0 ? 2 : 1;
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

function softwareOf(number: number): Msp360SeedSoftware[] | null {
  if (number === 3) return null;
  if (number === 2) return [];
  return [{
    identifyingNumber: `{fixture-app-${number}}`,
    name: 'Fixture Editor',
    description: 'Synthetic software row',
    vendor: 'Fixture Vendor',
    version: `1.${number}.0`,
    canUninstall: 1,
    user: '',
    packageID: `fixture.editor.${number}`,
    availableVersion: number % 4 === 0 ? `2.${number}.0` : '',
    packageSource: 'fixture',
    dataDeleted: false,
  }];
}

export const MSP360_DEVICE_COUNT = 25;

export function defaultSummary(): Msp360SeedSummary {
  return {
    computerState: 'Online',
    pendingReboot: false,
    alerts: [],
    hdd: { title: 'Disk', state: 'Ok', value: '', description: '' },
    smart: { title: 'SMART', state: 'Ok', value: '', description: '' },
  };
}

export function createSeedDevices(): Msp360SeedDevice[] {
  return Array.from({ length: MSP360_DEVICE_COUNT }, (_, index) => {
    const number = index + 1;
    const platform = platformOf(number);
    const computerName = `H${String(number).padStart(2, '0')}`;
    const companyIndex = companyIndexOf(number);
    return {
      hid: `00000000-0000-4000-800a-${String(number).padStart(12, '0')}`,
      statTime: SEED_STAT_TIME,
      info: {
        computerName,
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
        totalPhysicalMemory: '16 GB',
        manufactured: 'Fixture Systems',
        serialNumber: `fixture-serial-${number}`,
        model: `Fixture ${platform} Host`,
        computerState: 1,
        updatesInfo: { updateServiceFound: true, availableUpdatesCount: number % 3 },
      },
      disks: disksOf(number, platform),
      software: softwareOf(number),
      summary: defaultSummary(),
      backupListing: backupListingOf(number),
      companyId: companyIndex === null ? null : companies[companyIndex].Id,
    };
  });
}

export const licenses = Array.from({ length: 45 }, (_, index) => {
  const number = index + 1;
  const isTrial = number > 40;
  const isTaken = number <= 36 || isTrial;
  return {
    ID: `L${String(number).padStart(2, '0')}`,
    Number: number,
    LicenseType: 'FixtureSeat',
    IsTrial: isTrial,
    IsTaken: isTaken,
    UserID: isTaken ? (number <= 20 || isTrial ? 'fixture-user-a' : 'fixture-user-b') : '',
  };
});
