import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import {
  SEED_STAT_TIME,
  companies,
  createSeedDevices,
  defaultSummary,
  type Msp360SeedDevice,
} from './seed';

export const MSP360_FIXTURE_CREDENTIALS = {
  rmmToken: 'algasim-msp360-rmm-token',
  backupUsername: 'algasim-msp360-backup',
  backupPassword: 'algasim-msp360-backup-password',
} as const;

const BACKUP_TOKEN_LIFETIME_MS = 60 * 60 * 1000;

export type BackupAuthHeader = 'Token' | 'Bearer';
/** `windows` serves the documented Windows-only listing; `all` adds the two verified cross-platform joins. */
export type BackupPlatforms = 'windows' | 'all';
export type StatKind = 'host' | 'hdd' | 'software' | 'summary';

export interface Msp360Faults {
  /** Serve the published flat stat rows, which carry no HID, on every stat route. */
  flatShape: boolean;
  malformedPage: boolean;
  duplicateHid: boolean;
  /** Added to `total` from the second page onwards. */
  pageDrift: number;
  slowMs: number;
  rateLimit: { remaining: number; retryAfterSeconds: number } | null;
}

const noFaults = (): Msp360Faults => ({
  flatShape: false,
  malformedPage: false,
  duplicateHid: false,
  pageDrift: 0,
  slowMs: 0,
  rateLimit: null,
});

export const normalizeHid = (hid: string): string => hid.trim().replace(/^\{|\}$/g, '').toLowerCase();

export class Msp360EmulatorCore implements EmulatorCore {
  backupAuthHeader: BackupAuthHeader = 'Token';
  backupPlatforms: BackupPlatforms = 'windows';
  faults: Msp360Faults = noFaults();
  devices: Msp360SeedDevice[] = createSeedDevices();
  private readonly backupSessions = new Map<string, number>();
  private nextTokenId = 0;

  constructor(private readonly env: HostEnv) {}

  reset(): void {
    this.backupAuthHeader = 'Token';
    this.backupPlatforms = 'windows';
    this.faults = noFaults();
    this.devices = createSeedDevices();
    this.revokeTokens();
  }

  revokeTokens(): number {
    const revoked = this.backupSessions.size;
    this.backupSessions.clear();
    return revoked;
  }

  login(user: string, password: string): string | null {
    if (user !== MSP360_FIXTURE_CREDENTIALS.backupUsername || password !== MSP360_FIXTURE_CREDENTIALS.backupPassword) {
      return null;
    }
    const now = this.env.clock.now().getTime();
    for (const [token, expires] of this.backupSessions) {
      if (expires <= now) this.backupSessions.delete(token);
    }
    const nonce = Math.floor(this.env.rng() * 2 ** 32).toString(16);
    const token = `algasim-msp360-backup-${this.nextTokenId++}-${nonce}`;
    this.backupSessions.set(token, now + BACKUP_TOKEN_LIFETIME_MS);
    return token;
  }

  acceptsBackupToken(token: string | undefined): boolean {
    const expires = token === undefined ? undefined : this.backupSessions.get(token);
    return expires !== undefined && expires > this.env.clock.now().getTime();
  }

  /** Consumes one armed 429, returning the Retry-After seconds to serve. */
  takeRateLimit(): number | null {
    const limit = this.faults.rateLimit;
    if (!limit) return null;
    limit.remaining -= 1;
    if (limit.remaining <= 0) this.faults.rateLimit = null;
    return limit.retryAfterSeconds;
  }

  findDevice(hid: string): Msp360SeedDevice | undefined {
    const wanted = normalizeHid(hid);
    return this.devices.find((device) => device.hid === wanted);
  }

  seedDevice(input: Partial<Msp360SeedDevice> & { hid: string; info: Msp360SeedDevice['info'] }): Msp360SeedDevice {
    const hid = normalizeHid(input.hid);
    if (this.findDevice(hid)) throw new Error(`Device ${hid} already exists.`);
    const device: Msp360SeedDevice = {
      statTime: this.env.clock.now().toISOString(),
      disks: [],
      software: [],
      summary: defaultSummary(),
      companyId: null,
      backupListing: 'none',
      ...input,
      hid,
    };
    this.devices.push(device);
    return device;
  }

  updateDevice(hid: string, patch: Partial<Omit<Msp360SeedDevice, 'hid' | 'info'>> & { info?: Record<string, unknown> }) {
    const device = this.findDevice(hid);
    if (!device) throw new Error(`Unknown device ${hid}.`);
    const { info, ...rest } = patch;
    Object.assign(device, rest);
    if (info) Object.assign(device.info, info);
    device.statTime = this.env.clock.now().toISOString();
    return device;
  }

  removeDevice(hid: string): boolean {
    const wanted = normalizeHid(hid);
    const before = this.devices.length;
    this.devices = this.devices.filter((device) => device.hid !== wanted);
    return this.devices.length !== before;
  }

  private report(device: Msp360SeedDevice, kind: StatKind, id: number) {
    const data = kind === 'host' ? [device.info]
      : kind === 'hdd' ? device.disks
        : kind === 'software' ? device.software
          : [{ ...device.summary, computerState: device.summary.computerState }];
    if (data === null) return null;
    return {
      id,
      time: device.statTime || SEED_STAT_TIME,
      header: { hid: `{${device.hid.toUpperCase()}}`, computerName: device.info.computerName },
      data,
    };
  }

  private reports(kind: StatKind) {
    return this.devices.flatMap((device, index) => {
      const report = this.report(device, kind, index + 1);
      return report ? [report] : [];
    });
  }

  private flatRows(device: Msp360SeedDevice, kind: StatKind): unknown[] {
    if (kind === 'host') return [device.info];
    if (kind === 'hdd') return device.disks;
    if (kind === 'software') return device.software ?? [];
    return [device.summary];
  }

  pageStat(kind: StatKind, pageNumber: number, pageSize: number) {
    if (this.faults.malformedPage) return { items: 'malformed', total: 0, pageNumber, pageSize };
    const rows: unknown[] = this.faults.flatShape
      ? this.devices.flatMap((device) => this.flatRows(device, kind))
      : this.reports(kind);
    const start = (pageNumber - 1) * pageSize;
    const items = rows.slice(start, start + pageSize);
    if (this.faults.duplicateHid && pageNumber > 1 && items.length > 0) items[0] = rows[0];
    return {
      items,
      total: rows.length + (pageNumber > 1 ? this.faults.pageDrift : 0),
      pageNumber,
      pageSize,
    };
  }

  /** Per-HID routes publish no response schema; the emulator answers a one-row page for the device. */
  deviceStat(kind: StatKind, hid: string) {
    const device = this.findDevice(hid);
    if (!device) return null;
    if (this.faults.malformedPage) return { items: 'malformed', total: 0, pageNumber: 1, pageSize: 1 };
    const report = this.faults.flatShape ? null : this.report(device, kind, this.devices.indexOf(device) + 1);
    const items = this.faults.flatShape ? this.flatRows(device, kind) : report === null ? [] : [report];
    return { items, total: items.length, pageNumber: 1, pageSize: Math.max(items.length, 1) };
  }

  backupComputers(offset: number, count: number) {
    const listed = this.devices.filter(({ backupListing, companyId }) => companyId !== null &&
      (backupListing === 'windows' || (backupListing === 'extended' && this.backupPlatforms === 'all')));
    const rows = listed.map((device) => ({
      ComputerHID: device.hid,
      CompanyName: companies.find(({ Id }) => Id === device.companyId)?.Name ?? '',
    }));
    return {
      Computers: this.faults.malformedPage ? 'malformed' : rows.slice(offset, offset + count),
      Total: rows.length,
    };
  }
}
