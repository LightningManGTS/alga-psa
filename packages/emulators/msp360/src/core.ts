import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import {
  MSP360_SEED_STATES,
  companyRecord,
  createSeedAccounts,
  createSeedBillingDetails,
  createSeedCompanies,
  createSeedComputers,
  createSeedLicenses,
  createSeedPackages,
  createSeedUsers,
  defaultSummary,
  isWindowsPlatform,
  seedAlert,
  seedUser,
  type BackupListing,
  type Msp360AppId,
  type Msp360SeedAccount,
  type Msp360SeedAlert,
  type Msp360SeedBillingDetails,
  type Msp360SeedCompany,
  type Msp360SeedComputer,
  type Msp360SeedDestination,
  type Msp360SeedDetailRow,
  type Msp360SeedLicense,
  type Msp360SeedPackage,
  type Msp360SeedSoftware,
  type Msp360SeedSummary,
  type Msp360SeedUser,
} from './seed';

export const MSP360_DEFAULT_CREDENTIALS = {
  rmmToken: 'algasim-msp360-rmm-token',
  backupUsername: 'algasim-msp360-backup',
  backupPassword: 'algasim-msp360-backup-password',
} as const;

export const MSP360_BACKUP_TOKEN_TTL_SECONDS = 3600;
/** Served when a fleet request omits `pageSize`. */
export const MSP360_DEFAULT_PAGE_SIZE = 100;
/** MSP360 honours page sizes up to 200 and serves 50 rows to any larger request. */
export const MSP360_DEFAULT_MAX_PAGE_SIZE = 200;
export const MSP360_OVERSIZE_PAGE_SIZE = 50;

export type BackupAuthHeader = 'Token' | 'Bearer';
/**
 * `all` lists every computer, as MSP360 does, with a null company on unassigned rows. `windows` narrows the
 * listing to Windows computers that have a company, as the vendor method documents.
 */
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
  /** Largest fleet page honoured; a larger `pageSize` gets 50 rows, or this size if smaller. The envelope echoes the served size. */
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
  /** Rotate the default fleet order on every request, as the vendor does without `orderBy`. */
  unstableOrder: boolean;
  /** Added to the fleet `total` and Backup `Count` from the second page onwards. */
  totalDrift: number;
  slowStat: { ms: number; kinds: StatKind[] } | null;
  rateLimit: { remaining: number; retryAfterSeconds: number } | null;
  /** Narrows the listing to Windows computers with a company even when it is configured for every platform. */
  backupListingWindowsOnly: boolean;
}

export interface SeedComputerInput {
  hid?: string;
  info: Record<string, unknown> & { computerName: string; osName: string };
  companyId?: string | null;
  backupListing?: BackupListing;
  apps?: Msp360AppId[];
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
  apps?: Msp360AppId[];
  disks?: Msp360SeedComputer['disks'];
  software?: Msp360SeedSoftware[] | null;
}

export type AlertInput = Partial<Omit<Msp360SeedAlert, 'beginUtcTime'>>;

const defaultConfig = (): Msp360Config => ({
  ...MSP360_DEFAULT_CREDENTIALS,
  rmmTokenLifetimeSeconds: null,
  backupAuthHeader: 'Bearer',
  backupPlatforms: 'all',
  maxPageSize: MSP360_DEFAULT_MAX_PAGE_SIZE,
});

const noFaults = (): Msp360Faults => ({
  flatShape: false,
  malformedPage: false,
  duplicateIds: false,
  unstableOrder: false,
  totalDrift: 0,
  slowStat: null,
  rateLimit: null,
  backupListingWindowsOnly: false,
});

const zeroCounters = () => ({ token: 0, company: 0, computer: 0, alert: 0 });

export const normalizeHid = (hid: string): string => hid.trim().replace(/^\{|\}$/g, '').toLowerCase();

/** MSP360 publishes Windows HIDs braced and upper-cased, and other platforms bare and lower-cased, on both APIs. */
export const publishedHid = (computer: Msp360SeedComputer): string =>
  isWindowsPlatform(String(computer.info.osName)) ? `{${computer.hid.toUpperCase()}}` : computer.hid;

/** The Backup listing's `OSTypeString` vocabulary. */
const osTypeString = (osName: string): string =>
  isWindowsPlatform(osName) ? 'windows' : osName === 'macOS' ? 'apple' : osName === 'Linux' ? 'linux' : 'undefined';

/** Synthetic agent versions; the listing reports one per application. */
const APP_VERSIONS: Record<Msp360AppId, string> = { rmm: '2.9.0', backup: '7.9.0', ra: '6.3.0' };

/** `orderBy` accepts only the HID field; the vendor answers 500 for any other field. */
const HID_ORDER = /^(header\.)?hid$/i;

export class Msp360EmulatorCore implements EmulatorCore {
  config: Msp360Config = defaultConfig();
  faults: Msp360Faults = noFaults();
  readonly operationFaults: OperationFault[] = [];
  companies: Msp360SeedCompany[] = createSeedCompanies();
  computers: Msp360SeedComputer[] = createSeedComputers();
  licenses: Msp360SeedLicense[] = createSeedLicenses();
  users: Msp360SeedUser[] = createSeedUsers();
  accounts: Msp360SeedAccount[] = createSeedAccounts();
  packages: Msp360SeedPackage[] = createSeedPackages();
  billingDetails: Msp360SeedBillingDetails = createSeedBillingDetails();
  private readonly backupSessions = new Map<string, number>();
  private counters = zeroCounters();
  private orderTurn = 0;
  private rmmTokenConfiguredAt: number;

  constructor(private readonly env: HostEnv) {
    this.rmmTokenConfiguredAt = this.now();
  }

  reset(): void {
    this.config = defaultConfig();
    this.faults = noFaults();
    this.orderTurn = 0;
    this.operationFaults.length = 0;
    this.companies = createSeedCompanies();
    this.computers = createSeedComputers();
    this.licenses = createSeedLicenses();
    this.users = createSeedUsers();
    this.accounts = createSeedAccounts();
    this.packages = createSeedPackages();
    this.billingDetails = createSeedBillingDetails();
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

  /** Detaches the company's computers, which stay in the RMM fleet and in the Backup listing without a company. */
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
    const computer: Msp360SeedComputer = {
      hid,
      statTime: input.statTime ?? this.isoNow(),
      info: { computerState: MSP360_SEED_STATES.hostOnline, ...input.info },
      disks: input.disks ?? [],
      software: input.software === undefined ? [] : input.software,
      summary: { ...defaultSummary(), ...input.summary },
      backupListing: input.backupListing ?? (isWindowsPlatform(input.info.osName) ? 'windows' : 'extended'),
      companyId,
      apps: input.apps ?? ['rmm'],
    };
    this.computers.push(computer);
    return computer;
  }

  /** Patches the computer and stamps a new hourly sample unless the patch sets `statTime` itself. */
  updateHost(hid: string, patch: HostPatch): Msp360SeedComputer {
    const computer = this.computer(hid);
    const { info, summary, statTime, companyId, backupListing, apps, disks, software } = patch;
    if (companyId !== undefined) computer.companyId = this.companyIdOrNull(companyId);
    if (backupListing !== undefined) computer.backupListing = backupListing;
    if (apps !== undefined) computer.apps = apps;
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
      header: { hid: publishedHid(computer), computerName: computer.info.computerName },
      data,
    };
  }

  private rows(kind: StatKind, orderBy?: string): unknown[] {
    let ordered = this.computers.map((computer, index) => ({ computer, id: index + 1 }));
    if (orderBy !== undefined) {
      if (!HID_ORDER.test(orderBy)) throw new Msp360WireError(500, 'The requested sort field is not supported.');
      ordered.sort((a, b) => (publishedHid(a.computer) < publishedHid(b.computer) ? -1 : 1));
    } else if (this.faults.unstableOrder && ordered.length > 0) {
      // Shift one row later per request, so the next offset page repeats a row the previous page served.
      const turn = ++this.orderTurn % ordered.length;
      ordered = [...ordered.slice(-turn), ...ordered.slice(0, -turn)];
    }
    if (this.faults.flatShape) return ordered.flatMap(({ computer }) => this.statData(computer, kind) ?? []);
    return ordered.flatMap(({ computer, id }) => {
      const report = this.report(computer, kind, id);
      return report ? [report] : [];
    });
  }

  pageStat(kind: StatKind, pageNumber: number, pageSize: number, orderBy?: string) {
    const { maxPageSize } = this.config;
    const served = pageSize <= maxPageSize ? pageSize : Math.min(MSP360_OVERSIZE_PAGE_SIZE, maxPageSize);
    if (this.faults.malformedPage) return { items: 'malformed', total: 0, pageNumber, pageSize: served };
    const rows = this.rows(kind, orderBy);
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

  /**
   * One computer as `{ aggregations, data, total }`. The route matches only the HID as published; any
   * other casing or bracing is unknown. A known computer without this kind answers with no rows.
   */
  deviceStat(kind: StatKind, hid: string) {
    const computer = this.computers.find((candidate) => publishedHid(candidate) === hid);
    if (!computer) throw new Msp360WireError(404, `Unknown computer ${hid}.`);
    if (this.faults.malformedPage) return { aggregations: [], data: 'malformed', total: 0 };
    const data = this.faults.flatShape
      ? this.statData(computer, kind) ?? []
      : [this.report(computer, kind, this.computers.indexOf(computer) + 1)].filter((report) => report !== null);
    return { aggregations: [], data, total: data.length };
  }

  backupComputers(offset: number, count: number) {
    const everyComputer = this.config.backupPlatforms === 'all' && !this.faults.backupListingWindowsOnly;
    const rows = this.computers
      .filter(({ backupListing, companyId }) => everyComputer
        ? backupListing !== 'none'
        : backupListing === 'windows' && companyId !== null)
      .map((computer) => {
        const company = this.companies.find(({ Id }) => Id === computer.companyId);
        const online = computer.info.computerState !== MSP360_SEED_STATES.hostOffline;
        return {
          ComputerHID: publishedHid(computer),
          ComputerName: computer.info.computerName,
          ComputerDisplayName: computer.info.computerName,
          CompanyId: company?.Id ?? null,
          CompanyName: company?.Name ?? null,
          OSTypeString: osTypeString(String(computer.info.osName)),
          HasBackupApp: computer.apps.includes('backup'),
          Apps: computer.apps.map((id) => ({ ApplicationId: id, Version: APP_VERSIONS[id], Online: online })),
        };
      });
    const page = rows.slice(offset, offset + count);
    if (this.faults.duplicateIds && offset > 0 && page.length > 0) page[0] = rows[0];
    return {
      Computers: this.faults.malformedPage ? 'malformed' : page,
      Count: rows.length + (offset > 0 ? this.faults.totalDrift : 0),
    };
  }

  // ── Licensing and storage ─────────────────────────────────────────────

  listLicenses(isAvailable: boolean): Msp360SeedLicense[] {
    return isAvailable ? this.licenses.filter(({ IsTaken }) => !IsTaken) : this.licenses;
  }

  setLicenseRows(rows: Msp360SeedLicense[]): Msp360SeedLicense[] {
    const ids = new Set(rows.map(({ ID }) => ID));
    if (ids.size !== rows.length) throw new Msp360WireError(400, 'License ids must be unique.');
    this.licenses = rows.map((row) => ({ ...row }));
    return this.licenses;
  }

  user(id: string): Msp360SeedUser {
    const user = this.users.find(({ ID }) => ID === id.toLowerCase());
    if (!user) throw new Msp360WireError(404, `Unknown user ${id}.`);
    return user;
  }

  /** `Company` is the company name, as the Backup API serves it. */
  addUser(input: { id: string; company: string; alias: string; destinations?: Msp360SeedDestination[] }): Msp360SeedUser {
    const id = input.id.toLowerCase();
    if (this.users.some(({ ID }) => ID === id)) throw new Msp360WireError(409, `User ${id} already exists.`);
    const user = seedUser(id, input.company, input.alias, input.destinations ?? []);
    this.users.push(user);
    return user;
  }

  /** `SpaceUsed` is the sum of the user's `CurrentVolume` bytes, as live, despite the swagger's "(KB)". */
  listUsers() {
    return this.users.map((user) => ({
      ...user,
      SpaceUsed: user.DestinationList.reduce((sum, { CurrentVolume }) => sum + CurrentVolume, 0),
    }));
  }

  setStorageAccounts(accounts: Msp360SeedAccount[]): Msp360SeedAccount[] {
    const ids = new Set(accounts.map(({ AccountID }) => AccountID));
    if (ids.size !== accounts.length) throw new Msp360WireError(400, 'Account ids must be unique.');
    this.accounts = accounts.map((account) => ({ ...account, Destinations: [...account.Destinations] }));
    return this.accounts;
  }

  setUserDestinations(userId: string, destinations: Msp360SeedDestination[]): Msp360SeedUser {
    const user = this.user(userId);
    user.DestinationList = destinations.map((destination) => ({ ...destination }));
    return user;
  }

  /** Replaces one user's rows for one `YYYY-MM`; `null` removes them, so the user has no rows that month. */
  setBillingDetails(userId: string, month: string, rows: Msp360SeedDetailRow[] | null): Msp360SeedDetailRow[] | null {
    const id = this.user(userId).ID;
    const byUser = this.billingDetails[month] ?? {};
    if (rows === null) delete byUser[id];
    else byUser[id] = rows.map((row) => ({ ...row }));
    this.billingDetails[month] = byUser;
    return byUser[id] ?? null;
  }

  /** `Date` selects the month; empty or missing means the current UTC month, as the vendor documents. */
  billingMonth(date: unknown): string {
    if (date === undefined || date === null || date === '') return this.isoNow().slice(0, 7);
    const match = typeof date === 'string' ? /^(\d{4})-(\d{2})-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(date) : null;
    if (!match || Number.isNaN(Date.parse(date as string)) || Number(match[2]) < 1 || Number(match[2]) > 12) {
      throw new Msp360WireError(400, 'Expected Date as yyyy-MM-ddTHH:mm:ss.');
    }
    return `${match[1]}-${match[2]}`;
  }

  billingDetailsFor(userId: unknown, date: unknown) {
    if (typeof userId !== 'string' || !userId) throw new Msp360WireError(400, 'Expected UserID.');
    const id = this.user(userId).ID;
    const rows = this.billingDetails[this.billingMonth(date)]?.[id] ?? [];
    return {
      TotalBackupBytes: rows.reduce((sum, row) => sum + (row.SizeBackup ?? 0), 0),
      TotalRestoreBytes: rows.reduce((sum, row) => sum + row.SizeRestore, 0),
      UserID: id,
      UserDetailList: rows.map((row) => ({ ...row })),
    };
  }

  /**
   * A filtered report: users of the named company (every user when the name is empty, as the vendor documents)
   * with rows that month. A user without rows gets no `StatisticBilling` row, as live. Costs are synthetic zeros.
   */
  billingReport(companyName: unknown, date: unknown) {
    if (companyName !== undefined && companyName !== null && typeof companyName !== 'string') {
      throw new Msp360WireError(400, 'Expected CompanyName as a string.');
    }
    const month = this.billingMonth(date);
    const users = companyName ? this.users.filter(({ Company }) => Company === companyName) : this.users;
    const statistics = users.flatMap((user) => {
      const rows = this.billingDetails[month]?.[user.ID];
      if (!rows || rows.length === 0) return [];
      const listed = rows.filter(({ AccountID }) => this.accounts.some((account) => account.AccountID === AccountID));
      return [{
        UserId: user.ID,
        Email: user.Email,
        FirstName: user.FirstName,
        LastName: user.LastName,
        CompanyName: user.Company,
        AverageSpace: listed.reduce((sum, row) => sum + (row.SizeBackup ?? 0), 0),
        TotalVolumeRestore: rows.reduce((sum, row) => sum + row.SizeRestore, 0),
        PlanCost: 0,
        StorageCost: 0,
        RestoreCost: 0,
        TotalCost: 0,
      }];
    });
    return {
      CurrentSpaceUsed: users.reduce(
        (sum, user) => sum + user.DestinationList.reduce((total, { CurrentVolume }) => total + CurrentVolume, 0),
        0,
      ),
      AverageSpaceUsed: statistics.reduce((sum, { AverageSpace }) => sum + AverageSpace, 0),
      TotalRestore: statistics.reduce((sum, { TotalVolumeRestore }) => sum + TotalVolumeRestore, 0),
      StatisticBilling: statistics,
    };
  }
}
