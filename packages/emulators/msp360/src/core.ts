import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import {
  MSP360_SEED_STATES,
  companyRecord,
  createSeedCompanies,
  createSeedComputers,
  defaultSummary,
  isWindowsPlatform,
  seedAlert,
  type BackupListing,
  type Msp360SeedAlert,
  type Msp360SeedCompany,
  type Msp360SeedComputer,
  type Msp360SeedSoftware,
  type Msp360SeedSummary,
} from './seed';

export const MSP360_DEFAULT_CREDENTIALS = {
  rmmToken: 'algasim-msp360-rmm-token',
  backupUsername: 'algasim-msp360-backup',
  backupPassword: 'algasim-msp360-backup-password',
} as const;

export const MSP360_BACKUP_TOKEN_TTL_SECONDS = 3600;
/** Served when a fleet request omits `pageSize`. */
export const MSP360_DEFAULT_PAGE_SIZE = 100;
export const MSP360_DEFAULT_MAX_PAGE_SIZE = 100;

export type BackupAuthHeader = 'Token' | 'Bearer';
/** `windows` serves the documented Windows-only listing; `all` adds the cross-platform rows. */
export type BackupPlatforms = 'windows' | 'all';
export type StatKind = 'host' | 'hdd' | 'software' | 'summary';
export const STAT_KINDS: readonly StatKind[] = ['host', 'hdd', 'software', 'summary'];

export class Msp360WireError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'Msp360WireError';
  }
}

export interface Msp360Config {
  rmmToken: string;
  /** Seconds the RMM bearer stays valid after it was configured; `null` never expires. */
  rmmTokenLifetimeSeconds: number | null;
  backupUsername: string;
  backupPassword: string;
  backupAuthHeader: BackupAuthHeader;
  backupPlatforms: BackupPlatforms;
  /** Largest fleet page served whatever `pageSize` asked for; the envelope echoes the served size. */
  maxPageSize: number;
}

export interface OperationFault {
  /** `GET /api/Companies`, a trailing-`*` prefix, or `*`. */
  operation: string;
  status: number;
  message: string;
  retryAfterSeconds: number | null;
  remaining: number;
}

export interface Msp360Faults {
  /** Serve the published flat stat rows, which carry no HID. */
  flatShape: boolean;
  malformedPage: boolean;
  duplicateIds: boolean;
  /** Added to the fleet `total` and Backup `Total` from the second page onwards. */
  totalDrift: number;
  slowStat: { ms: number; kinds: StatKind[] } | null;
  rateLimit: { remaining: number; retryAfterSeconds: number } | null;
  /** Drops the cross-platform rows even when the listing is configured for every platform. */
  backupListingWindowsOnly: boolean;
}

export interface SeedComputerInput {
  hid?: string;
  info: Record<string, unknown> & { computerName: string; osName: string };
  companyId?: string | null;
  backupListing?: BackupListing;
  statTime?: string;
  disks?: Msp360SeedComputer['disks'];
  software?: Msp360SeedSoftware[] | null;
  summary?: Partial<Msp360SeedSummary>;
}

export interface HostPatch {
  info?: Record<string, unknown>;
  summary?: Partial<Msp360SeedSummary>;
  statTime?: string;
  companyId?: string | null;
  backupListing?: BackupListing;
  disks?: Msp360SeedComputer['disks'];
  software?: Msp360SeedSoftware[] | null;
}

export type AlertInput = Partial<Omit<Msp360SeedAlert, 'beginUtcTime'>>;

const defaultConfig = (): Msp360Config => ({
  ...MSP360_DEFAULT_CREDENTIALS,
  rmmTokenLifetimeSeconds: null,
  backupAuthHeader: 'Token',
  backupPlatforms: 'windows',
  maxPageSize: MSP360_DEFAULT_MAX_PAGE_SIZE,
});

const noFaults = (): Msp360Faults => ({
  flatShape: false,
  malformedPage: false,
  duplicateIds: false,
  totalDrift: 0,
  slowStat: null,
  rateLimit: null,
  backupListingWindowsOnly: false,
});

const zeroCounters = () => ({ token: 0, company: 0, computer: 0, alert: 0 });

export const normalizeHid = (hid: string): string => hid.trim().replace(/^\{|\}$/g, '').toLowerCase();

export class Msp360EmulatorCore implements EmulatorCore {
  config: Msp360Config = defaultConfig();
  faults: Msp360Faults = noFaults();
  readonly operationFaults: OperationFault[] = [];
  companies: Msp360SeedCompany[] = createSeedCompanies();
  computers: Msp360SeedComputer[] = createSeedComputers();
  private readonly backupSessions = new Map<string, number>();
  private counters = zeroCounters();
  private rmmTokenConfiguredAt: number;

  constructor(private readonly env: HostEnv) {
    this.rmmTokenConfiguredAt = this.now();
  }

  reset(): void {
    this.config = defaultConfig();
    this.faults = noFaults();
    this.operationFaults.length = 0;
    this.companies = createSeedCompanies();
    this.computers = createSeedComputers();
    this.backupSessions.clear();
    this.counters = zeroCounters();
    this.rmmTokenConfiguredAt = this.now();
  }

  private now(): number {
    return this.env.clock.now().getTime();
  }

  private isoNow(minutesAgo = 0): string {
    return new Date(this.now() - minutesAgo * 60_000).toISOString();
  }

  // ── Configuration and auth ────────────────────────────────────────────

  configure(patch: Partial<Msp360Config>): Msp360Config {
    if (patch.rmmToken !== undefined || patch.rmmTokenLifetimeSeconds !== undefined) {
      this.rmmTokenConfiguredAt = this.now();
    }
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) Object.assign(this.config, { [key]: value });
    }
    return this.config;
  }

  rmmTokenExpiresAt(): string | null {
    const lifetime = this.config.rmmTokenLifetimeSeconds;
    return lifetime === null ? null : new Date(this.rmmTokenConfiguredAt + lifetime * 1000).toISOString();
  }

  acceptsRmmToken(token: string | undefined): boolean {
    const expiresAt = this.rmmTokenExpiresAt();
    return token === this.config.rmmToken && (expiresAt === null || this.now() < Date.parse(expiresAt));
  }

  revokeTokens(): number {
    const revoked = this.backupSessions.size;
    this.backupSessions.clear();
    return revoked;
  }

  login(user: string, password: string): string | null {
    if (user !== this.config.backupUsername || password !== this.config.backupPassword) return null;
    const now = this.now();
    for (const [token, expires] of this.backupSessions) {
      if (expires <= now) this.backupSessions.delete(token);
    }
    const nonce = Math.floor(this.env.rng() * 2 ** 32).toString(16);
    const token = `algasim-msp360-backup-${this.counters.token++}-${nonce}`;
    this.backupSessions.set(token, now + MSP360_BACKUP_TOKEN_TTL_SECONDS * 1000);
    return token;
  }

  acceptsBackupToken(token: string | undefined): boolean {
    const expires = token === undefined ? undefined : this.backupSessions.get(token);
    return expires !== undefined && expires > this.now();
  }

  backupSessionExpiries(): string[] {
    return [...this.backupSessions.values()].map((expires) => new Date(expires).toISOString());
  }

  // ── Faults ────────────────────────────────────────────────────────────

  /** Consumes one armed 429, returning the Retry-After seconds to serve. */
  takeRateLimit(): number | null {
    const limit = this.faults.rateLimit;
    if (!limit) return null;
    limit.remaining -= 1;
    if (limit.remaining <= 0) this.faults.rateLimit = null;
    return limit.retryAfterSeconds;
  }

  armOperationFault(fault: OperationFault): OperationFault {
    this.operationFaults.push({ ...fault });
    return fault;
  }

  disarmOperationFaults(): void {
    this.operationFaults.length = 0;
  }

  consumeOperationFault(operation: string): OperationFault | null {
    const index = this.operationFaults.findIndex(
      (fault) =>
        fault.operation === '*' ||
        fault.operation === operation ||
        (fault.operation.endsWith('*') && operation.startsWith(fault.operation.slice(0, -1))),
    );
    if (index < 0) return null;
    const fault = this.operationFaults[index];
    fault.remaining -= 1;
    if (fault.remaining <= 0) this.operationFaults.splice(index, 1);
    return fault;
  }

  slowStatMs(kind: StatKind): number {
    const slow = this.faults.slowStat;
    return slow && slow.kinds.includes(kind) ? slow.ms : 0;
  }

  // ── Companies ─────────────────────────────────────────────────────────

  company(id: string): Msp360SeedCompany {
    const company = this.companies.find(({ Id }) => Id === id.toLowerCase());
    if (!company) throw new Msp360WireError(404, `Unknown company ${id}.`);
    return company;
  }

  /** Names need not be unique: a duplicate name is the RF04 ambiguity case. */
  seedCompany(input: { id?: string; name: string }): Msp360SeedCompany {
    const id = input.id?.toLowerCase()
      ?? `00000000-0000-4000-8000-${String(100 + ++this.counters.company).padStart(12, '0')}`;
    if (this.companies.some(({ Id }) => Id === id)) throw new Msp360WireError(409, `Company ${id} already exists.`);
    const company = companyRecord(id, input.name);
    this.companies.push(company);
    return company;
  }

  renameCompany(id: string, name: string): Msp360SeedCompany {
    const company = this.company(id);
    company.Name = name;
    return company;
  }

  /** Detaches the company's computers, which leave the Backup listing but stay in the RMM fleet. */
  removeCompany(id: string): { company: Msp360SeedCompany; detached: string[] } {
    const company = this.company(id);
    this.companies = this.companies.filter((candidate) => candidate !== company);
    const detached = this.computers.filter(({ companyId }) => companyId === company.Id);
    for (const computer of detached) computer.companyId = null;
    return { company, detached: detached.map(({ hid }) => hid) };
  }

  // ── Computers ─────────────────────────────────────────────────────────

  findComputer(hid: string): Msp360SeedComputer | undefined {
    const wanted = normalizeHid(hid);
    return this.computers.find((computer) => computer.hid === wanted);
  }

  computer(hid: string): Msp360SeedComputer {
    const computer = this.findComputer(hid);
    if (!computer) throw new Msp360WireError(404, `Unknown computer ${hid}.`);
    return computer;
  }

  private companyIdOrNull(companyId: string | null | undefined): string | null {
    return companyId === undefined || companyId === null ? null : this.company(companyId).Id;
  }

  seedComputer(input: SeedComputerInput): Msp360SeedComputer {
    const hid = input.hid === undefined
      ? `00000000-0000-4000-800b-${String(++this.counters.computer).padStart(12, '0')}`
      : normalizeHid(input.hid);
    if (this.findComputer(hid)) throw new Msp360WireError(409, `Computer ${hid} already exists.`);
    const companyId = this.companyIdOrNull(input.companyId);
    const windows = isWindowsPlatform(input.info.osName);
    const computer: Msp360SeedComputer = {
      hid,
      statTime: input.statTime ?? this.isoNow(),
      info: { computerState: MSP360_SEED_STATES.hostOnline, ...input.info },
      disks: input.disks ?? [],
      software: input.software === undefined ? [] : input.software,
      summary: { ...defaultSummary(), ...input.summary },
      backupListing: input.backupListing ?? (companyId === null ? 'none' : windows ? 'windows' : 'extended'),
      companyId,
    };
    this.computers.push(computer);
    return computer;
  }

  /** Patches the computer and stamps a new hourly sample unless the patch sets `statTime` itself. */
  updateHost(hid: string, patch: HostPatch): Msp360SeedComputer {
    const computer = this.computer(hid);
    const { info, summary, statTime, companyId, backupListing, disks, software } = patch;
    if (companyId !== undefined) computer.companyId = this.companyIdOrNull(companyId);
    if (backupListing !== undefined) computer.backupListing = backupListing;
    if (disks !== undefined) computer.disks = disks;
    if (software !== undefined) computer.software = software;
    if (info) Object.assign(computer.info, info);
    if (summary) Object.assign(computer.summary, summary);
    computer.statTime = statTime ?? this.isoNow();
    return computer;
  }

  removeHost(hid: string): Msp360SeedComputer {
    const computer = this.computer(hid);
    this.computers = this.computers.filter((candidate) => candidate !== computer);
    return computer;
  }

  setHostState(hid: string, online: boolean, sampleMinutesAgo = 0): Msp360SeedComputer {
    const computer = this.computer(hid);
    computer.info.computerState = online ? MSP360_SEED_STATES.hostOnline : MSP360_SEED_STATES.hostOffline;
    computer.summary.computerState = online ? MSP360_SEED_STATES.summaryOnline : MSP360_SEED_STATES.summaryOffline;
    computer.statTime = this.isoNow(sampleMinutesAgo);
    return computer;
  }

  setPendingReboot(hid: string, pendingReboot: boolean | null): Msp360SeedComputer {
    return this.updateHost(hid, { summary: { pendingReboot } });
  }

  setSmartState(hid: string, state: string | null): Msp360SeedComputer {
    const computer = this.computer(hid);
    return this.updateHost(hid, { summary: { smart: { ...computer.summary.smart, state } } });
  }

  setPatchState(hid: string, availableUpdatesCount: number, status?: string): Msp360SeedComputer {
    const computer = this.computer(hid);
    const current = (computer.info.updatesInfo ?? {}) as Record<string, unknown>;
    return this.updateHost(hid, {
      info: { updatesInfo: { ...current, availableUpdatesCount, ...(status === undefined ? {} : { status }) } },
    });
  }

  /** Replaces the software rows without a new sample; `null` omits the computer from the software walk. */
  setSoftware(hid: string, rows: Msp360SeedSoftware[] | null): Msp360SeedComputer {
    const computer = this.computer(hid);
    computer.software = rows;
    return computer;
  }

  /** Adds an alert stamped now. Alerts are not hourly statistics, so the sample time is unchanged. */
  addAlert(hid: string, input: AlertInput): Msp360SeedAlert {
    const computer = this.computer(hid);
    const alert = seedAlert(input.alertId ?? `algasim-alert-${++this.counters.alert}`, this.isoNow(), input);
    computer.summary.alerts.push(alert);
    return alert;
  }

  // ── Wire projections ──────────────────────────────────────────────────

  private statData(computer: Msp360SeedComputer, kind: StatKind): unknown[] | null {
    if (kind === 'host') return [computer.info];
    if (kind === 'hdd') return computer.disks;
    if (kind === 'software') return computer.software;
    return [computer.summary];
  }

  private report(computer: Msp360SeedComputer, kind: StatKind, id: number) {
    const data = this.statData(computer, kind);
    if (data === null) return null;
    return {
      id,
      time: computer.statTime,
      header: { hid: `{${computer.hid.toUpperCase()}}`, computerName: computer.info.computerName },
      data,
    };
  }

  private rows(kind: StatKind): unknown[] {
    if (this.faults.flatShape) return this.computers.flatMap((computer) => this.statData(computer, kind) ?? []);
    return this.computers.flatMap((computer, index) => {
      const report = this.report(computer, kind, index + 1);
      return report ? [report] : [];
    });
  }

  pageStat(kind: StatKind, pageNumber: number, pageSize: number) {
    const served = Math.min(pageSize, this.config.maxPageSize);
    if (this.faults.malformedPage) return { items: 'malformed', total: 0, pageNumber, pageSize: served };
    const rows = this.rows(kind);
    const start = (pageNumber - 1) * served;
    const items = rows.slice(start, start + served);
    if (this.faults.duplicateIds && pageNumber > 1 && items.length > 0) items[0] = rows[0];
    return {
      items,
      total: rows.length + (pageNumber > 1 ? this.faults.totalDrift : 0),
      pageNumber,
      pageSize: served,
    };
  }

  /** Per-HID routes publish no response schema; the emulator answers a one-row page for the computer. */
  deviceStat(kind: StatKind, hid: string) {
    const computer = this.computer(hid);
    if (this.faults.malformedPage) return { items: 'malformed', total: 0, pageNumber: 1, pageSize: 1 };
    const items = this.faults.flatShape
      ? this.statData(computer, kind) ?? []
      : [this.report(computer, kind, this.computers.indexOf(computer) + 1)].filter((report) => report !== null);
    return { items, total: items.length, pageNumber: 1, pageSize: Math.max(items.length, 1) };
  }

  backupComputers(offset: number, count: number) {
    const crossPlatform = this.config.backupPlatforms === 'all' && !this.faults.backupListingWindowsOnly;
    const rows = this.computers
      .filter(({ backupListing, companyId }) => companyId !== null &&
        (backupListing === 'windows' || (backupListing === 'extended' && crossPlatform)))
      .map((computer) => ({
        ComputerHID: computer.hid,
        CompanyName: this.companies.find(({ Id }) => Id === computer.companyId)?.Name ?? '',
      }));
    const page = rows.slice(offset, offset + count);
    if (this.faults.duplicateIds && offset > 0 && page.length > 0) page[0] = rows[0];
    return {
      Computers: this.faults.malformedPage ? 'malformed' : page,
      Total: rows.length + (offset > 0 ? this.faults.totalDrift : 0),
    };
  }
}
