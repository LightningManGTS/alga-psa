import { ControlError } from '@alga-psa/emulator-host';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { z } from 'zod';
import { Msp360WireError, STAT_KINDS } from './core';
import type { Msp360EmulatorCore } from './core';

/**
 * Control inputs are typed from the core methods they feed rather than from
 * the zod schemas: EE's tsc compiles this package's sources without
 * strictNullChecks, where every z.infer key reads as optional.
 */
// LEVERAGE: friction ee-tsc-compiles-foreign-package-sources-nonstrict — ee/server/tsconfig.json (strict:false) type-checks emulator src through package `types`, so zod inference cannot be the control signature.
type ConfigurePatch = Parameters<Msp360EmulatorCore['configure']>[0];
type SeedComputerInput = Parameters<Msp360EmulatorCore['seedComputer']>[0];
type HostPatch = Parameters<Msp360EmulatorCore['updateHost']>[1];
type SoftwareRows = Parameters<Msp360EmulatorCore['setSoftware']>[1];
type AlertInput = Parameters<Msp360EmulatorCore['addAlert']>[1];
type LicenseRows = Parameters<Msp360EmulatorCore['setLicenseRows']>[0];
type UserInput = Parameters<Msp360EmulatorCore['addUser']>[0];
type StorageAccounts = Parameters<Msp360EmulatorCore['setStorageAccounts']>[0];
type Destinations = Parameters<Msp360EmulatorCore['setUserDestinations']>[1];
type DetailRows = Parameters<Msp360EmulatorCore['setBillingDetails']>[2];

function mask(value: string): string {
  return value.length <= 8 ? '••••' : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** Core errors surface as control errors with the same status. */
function control<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof Msp360WireError) throw new ControlError(error.status, error.message);
    throw error;
  }
}

function presentConfig(core: Msp360EmulatorCore) {
  return {
    ...core.config,
    rmmToken: mask(core.config.rmmToken),
    backupPassword: mask(core.config.backupPassword),
    rmmTokenExpiresAt: core.rmmTokenExpiresAt(),
  };
}

const Hid = z.string().min(1);
const BackupListing = z.enum(['windows', 'extended', 'none']);
const Apps = z.array(z.enum(['rmm', 'backup', 'ra']));
const HostInfo = z.object({ computerName: z.string().min(1), osName: z.string().min(1) }).passthrough();
const SummaryState = z.object({
  title: z.string(),
  state: z.string().nullable(),
  value: z.string().default(''),
  description: z.string().default(''),
});
const SummaryPatch = z.object({
  computerState: z.string().nullable().optional(),
  pendingReboot: z.boolean().nullable().optional(),
  alerts: z.array(z.object({
    alertId: z.string(),
    type: z.string(),
    state: z.string(),
    title: z.string(),
    message: z.string(),
    data: z.string(),
    beginUtcTime: z.iso.datetime(),
    endUtcTime: z.iso.datetime().nullable(),
    isLiveAlert: z.boolean(),
    isNewAlert: z.boolean(),
    postAction: z.string(),
  })).optional(),
  hdd: SummaryState.optional(),
  smart: SummaryState.optional(),
}).strict();
const Disk = z.object({
  basic: z.object({
    deviceId: z.string(),
    pnpDeviceId: z.string(),
    model: z.string(),
    type: z.string(),
    serial: z.string(),
  }).passthrough(),
  driveLetters: z.array(z.object({
    letterName: z.string(),
    fileSystem: z.string(),
    totalSpace: z.number(),
    freeSpace: z.number(),
    availableFreeSpace: z.number(),
    volumeLabel: z.string(),
    currentPercent: z.number(),
    currentState: z.string(),
    currentDescription: z.string(),
  }).passthrough()),
  status: z.string(),
  isStatusOk: z.string(),
  hasSmartInfo: z.boolean(),
}).passthrough();
const SoftwareRow = z.object({
  identifyingNumber: z.string().default(''),
  name: z.string().min(1),
  description: z.string().default(''),
  vendor: z.string().default(''),
  version: z.string().default(''),
  canUninstall: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(1),
  user: z.string().default(''),
  packageID: z.string().default(''),
  availableVersion: z.string().default(''),
  packageSource: z.string().default(''),
  dataDeleted: z.boolean().default(false),
});
const HostPatchSchema = z.object({
  info: z.record(z.string(), z.unknown()).optional(),
  summary: SummaryPatch.optional(),
  statTime: z.iso.datetime().optional(),
  companyId: z.string().min(1).nullable().optional(),
  backupListing: BackupListing.optional(),
  apps: Apps.optional(),
  disks: z.array(Disk).optional(),
  software: z.array(SoftwareRow).nullable().optional(),
}).strict();
const License = z.object({
  ID: z.string().min(1),
  Number: z.number().int(),
  ComputerName: z.string().default(''),
  OperatingSystem: z.string().default(''),
  IsTrial: z.boolean(),
  IsTaken: z.boolean(),
  LicenseType: z.string().min(1),
  DateExpired: z.string().nullable().default(null),
  Transaction: z.string().default(''),
  User: z.string().default(''),
  UserID: z.string().default(''),
});
const Destination = z.object({
  ID: z.string().min(1),
  CurrentVolume: z.number().int().min(0),
  PackageID: z.number().int().default(1),
  AccountID: z.string().min(1),
  AccountDisplayName: z.string().default(''),
  Destination: z.string().default(''),
  DestinationDisplayName: z.string().default(''),
});
const StorageAccount = z.object({
  ResellerAccountID: z.string().nullable().default(null),
  AccountID: z.string().min(1),
  DateCreated: z.string().default('2026-01-01T00:00:00'),
  DisplayName: z.string().default(''),
  StorageType: z.string().min(1),
  Destinations: z.array(z.string()).default([]),
});
const DetailRow = z.object({
  Computer: z.string().default(''),
  SizeBackup: z.number().int().min(0).optional(),
  SizeRestore: z.number().int().min(0).default(0),
  Prefix: z.string().default(''),
  AccountID: z.string().min(1),
  Destination: z.string().default(''),
});
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export function register(reg: ControlRegistry, core: Msp360EmulatorCore): void {
  // ── Configuration and credentials ──────────────────────────────────────

  reg.action({
    name: 'configure',
    description:
      'Set the accepted RMM bearer and its lifetime in seconds from now (null never expires), the Backup API username/password, the Backup header mode (Bearer, the default and live behaviour, or Token), whether the Backup computer listing serves every computer (all, the default and live behaviour) or only Windows computers with a company (windows), and maxPageSize — the largest fleet page honoured (default 200); a larger pageSize is served 50 rows, or maxPageSize if smaller, and the envelope echoes the served size',
    params: z.object({
      rmmToken: z.string().min(1).optional(),
      rmmTokenLifetimeSeconds: z.number().int().min(1).max(31_536_000).nullable().optional(),
      backupUsername: z.string().min(1).optional(),
      backupPassword: z.string().min(1).optional(),
      backupAuthHeader: z.enum(['Token', 'Bearer']).optional(),
      backupPlatforms: z.enum(['windows', 'all']).optional(),
      maxPageSize: z.number().int().min(1).max(1000).optional(),
    }),
    run: (patch) => {
      core.configure(patch as ConfigurePatch);
      return presentConfig(core);
    },
  });

  reg.action({
    name: 'revoke-tokens',
    description: 'Revoke every exchanged Backup token. The RMM bearer is configured, not exchanged: rotate or expire it with configure',
    params: z.object({}),
    run: () => ({ revoked: core.revokeTokens() }),
  });

  // ── Companies ──────────────────────────────────────────────────────────

  reg.seeder({
    name: 'company',
    description: 'Add a Backup company (name, optional id); `count` seeds that many numbered companies. Names may repeat, which is the ambiguous-name case',
    params: z.object({
      id: z.string().min(1).optional(),
      name: z.string().min(1),
      count: z.number().int().min(1).max(5000).optional(),
    }),
    run: ({ id, name, count }) =>
      control(() => {
        if (!count || count === 1) return { created: 1, companies: [core.seedCompany({ id, name })] };
        if (id) throw new ControlError(400, 'Omit id when seeding more than one company.');
        const companies = Array.from({ length: count }, (_, index) => core.seedCompany({ name: `${name} ${index + 1}` }));
        return { created: companies.length, companies };
      }),
  });

  reg.action({
    name: 'rename-company',
    description: 'Rename a Backup company — the drift a rediscovery has to pick up without losing its client mapping',
    params: z.object({ companyId: z.string().min(1), name: z.string().min(1) }),
    run: ({ companyId, name }) => control(() => ({ company: core.renameCompany(companyId, name) })),
  });

  reg.action({
    name: 'remove-company',
    description: 'Remove a Backup company. Its computers stay in the RMM fleet and in the Backup listing without a company, so Alga must keep their assets',
    params: z.object({ companyId: z.string().min(1) }),
    run: ({ companyId }) => control(() => core.removeCompany(companyId)),
  });

  // ── Computers ──────────────────────────────────────────────────────────

  reg.seeder({
    name: 'computer',
    description:
      'Add a computer (hid optional; host `info` needs computerName and osName) with optional companyId, backupListing (default: windows for a Windows computer, extended for other platforms, which leave a Windows-only listing; none is never listed), apps (agents the Backup listing reports, default [rmm]), statTime, disks, software (null omits it from the software walk) and summary; `count` seeds that many numbered computers with generated HIDs',
    params: z.object({
      hid: Hid.optional(),
      count: z.number().int().min(1).max(5000).optional(),
      info: HostInfo,
      companyId: z.string().min(1).nullable().optional(),
      backupListing: BackupListing.optional(),
      apps: Apps.optional(),
      statTime: z.iso.datetime().optional(),
      disks: z.array(Disk).optional(),
      software: z.array(SoftwareRow).nullable().optional(),
      summary: SummaryPatch.optional(),
    }),
    run: (raw) =>
      control(() => {
        const { count, ...input } = raw as SeedComputerInput & { count?: number };
        if (!count || count === 1) return { created: 1, computers: [core.seedComputer(input)] };
        if (input.hid) throw new ControlError(400, 'Omit hid when seeding more than one computer.');
        const computers = Array.from({ length: count }, (_, index) => core.seedComputer({
          ...input,
          info: { ...input.info, computerName: `${input.info.computerName}-${index + 1}` },
        }));
        return { created: computers.length, hids: computers.map(({ hid }) => hid) };
      }),
  });

  reg.seeder({
    name: 'software',
    description: 'Replace one computer\'s software rows without a new sample; null omits the computer from the software walk',
    params: z.object({ hid: Hid, rows: z.array(SoftwareRow).nullable() }),
    run: ({ hid, rows }) => control(() => ({ software: core.setSoftware(hid, (rows ?? null) as SoftwareRows).software })),
  });

  reg.seeder({
    name: 'alert',
    description: 'Add a summary alert stamped now (live by default). Alerts are not hourly statistics, so the sample time does not move',
    params: z.object({
      hid: Hid,
      alertId: z.string().min(1).optional(),
      type: z.string().optional(),
      state: z.string().optional(),
      title: z.string().optional(),
      message: z.string().optional(),
      data: z.string().optional(),
      endUtcTime: z.iso.datetime().nullable().optional(),
      isLiveAlert: z.boolean().optional(),
      isNewAlert: z.boolean().optional(),
      postAction: z.string().optional(),
    }),
    run: ({ hid, ...alert }) => control(() => ({ alert: core.addAlert(hid, alert as AlertInput) })),
  });

  reg.action({
    name: 'host-offline',
    description:
      'Mark a computer offline in host and summary state with a new sample stamped sampleMinutesAgo before now (default 0). The state values are the emulator\'s; MSP360 publishes none',
    params: z.object({ hid: Hid, sampleMinutesAgo: z.number().int().min(0).max(525_600).default(0) }),
    run: ({ hid, sampleMinutesAgo }) => control(() => ({ computer: core.setHostState(hid, false, sampleMinutesAgo ?? 0) })),
  });

  reg.action({
    name: 'host-online',
    description: 'Mark a computer online in host and summary state with a new sample stamped now',
    params: z.object({ hid: Hid }),
    run: ({ hid }) => control(() => ({ computer: core.setHostState(hid, true) })),
  });

  reg.action({
    name: 'set-pending-reboot',
    description: 'Set summary pendingReboot (true, false or null for unknown) with a new sample stamped now',
    params: z.object({ hid: Hid, pendingReboot: z.boolean().nullable().default(true) }),
    run: ({ hid, pendingReboot }) =>
      control(() => ({ computer: core.setPendingReboot(hid, pendingReboot === undefined ? true : pendingReboot) })),
  });

  reg.action({
    name: 'set-smart-state',
    description: 'Set the summary SMART state string (the seed uses Ok and Critical; null is unknown) with a new sample stamped now',
    params: z.object({ hid: Hid, state: z.string().min(1).nullable() }),
    run: ({ hid, state }) => control(() => ({ computer: core.setSmartState(hid, state ?? null) })),
  });

  reg.action({
    name: 'set-patch-state',
    description: 'Set host updatesInfo.availableUpdatesCount (and optionally its status) with a new sample stamped now',
    params: z.object({ hid: Hid, availableUpdatesCount: z.number().int().min(0), status: z.string().optional() }),
    run: ({ hid, availableUpdatesCount, status }) =>
      control(() => ({ computer: core.setPatchState(hid, availableUpdatesCount, status) })),
  });

  reg.action({
    name: 'update-host',
    description:
      'Patch a computer: shallow-merge host `info` and `summary` (summary.alerts replaces the list, so [] clears it), or set statTime, companyId, backupListing, apps, disks or software. Stamps a new sample now unless the patch sets statTime; an empty patch just stamps a new sample',
    params: z.object({ hid: Hid, patch: HostPatchSchema }),
    run: ({ hid, patch }) => control(() => ({ computer: core.updateHost(hid, patch as HostPatch) })),
  });

  reg.action({
    name: 'remove-host',
    description: 'Drop a computer from every listing — Alga must leave its asset alone rather than delete it',
    params: z.object({ hid: Hid }),
    run: ({ hid }) => control(() => ({ computer: core.removeHost(hid) })),
  });

  // ── Licensing and storage ──────────────────────────────────────────────

  reg.seeder({
    name: 'user',
    description: 'Add a Backup user to a company by name (as `UsersModels.Company` carries it) with optional DestinationList rows (CurrentVolume in bytes)',
    params: z.object({
      id: z.string().min(1),
      company: z.string().min(1),
      alias: z.string().min(1),
      destinations: z.array(Destination).optional(),
    }),
    run: (input) => control(() => ({ user: core.addUser(input as UserInput) })),
  });

  reg.action({
    name: 'set-license-rows',
    description: 'Replace every GET /api/Licenses row. Ids must be unique; UserID links a taken license to a Backup user',
    params: z.object({ rows: z.array(License) }),
    run: ({ rows }) => control(() => ({ licenses: core.setLicenseRows(rows as LicenseRows).length })),
  });

  reg.action({
    name: 'set-storage-accounts',
    description: 'Replace the GET /api/Accounts rows and their StorageType strings (live: BackblazeB2, AmazonS3, Azure, AzureVM, LocalFS)',
    params: z.object({ accounts: z.array(StorageAccount) }),
    run: ({ accounts }) => control(() => ({ accounts: core.setStorageAccounts(accounts as StorageAccounts) })),
  });

  reg.action({
    name: 'set-user-destinations',
    description: 'Replace one user\'s DestinationList; CurrentVolume is bytes and SpaceUsed follows their sum',
    params: z.object({ userId: z.string().min(1), destinations: z.array(Destination) }),
    run: ({ userId, destinations }) =>
      control(() => ({ user: core.setUserDestinations(userId, destinations as Destinations) })),
  });

  reg.action({
    name: 'set-billing-details',
    description:
      'Replace one user\'s PUT /api/Billing/Details rows for one month (YYYY-MM); SizeBackup is bytes and may be omitted, and null rows leave the user with none that month',
    params: z.object({ userId: z.string().min(1), month: Month, rows: z.array(DetailRow).nullable() }),
    run: ({ userId, month, rows }) =>
      control(() => ({ rows: core.setBillingDetails(userId, month, (rows ?? null) as DetailRows) })),
  });

  // ── Faults ─────────────────────────────────────────────────────────────

  reg.fault({
    name: 'rate-limit',
    description: 'Answer the next N API requests on either surface with 429 and a Retry-After header; MSP360 publishes no quota',
    params: z.object({
      remaining: z.number().int().positive().default(1),
      retryAfterSeconds: z.number().int().min(0).max(3600).default(1),
    }),
    arm: ({ remaining, retryAfterSeconds }) => {
      core.faults.rateLimit = { remaining: remaining ?? 1, retryAfterSeconds: retryAfterSeconds ?? 1 };
    },
    disarm: () => { core.faults.rateLimit = null; },
  });

  reg.fault({
    name: 'operation-fault',
    description:
      'Fail one operation ("GET /api/v1/computers/stat/host/latest", "GET /api/Computers/:offset/:count", "POST /api/Provider/Login", a trailing-* prefix, or "*") N times with a status and the surface\'s error body',
    params: z.object({
      operation: z.string().min(1),
      status: z.number().int().min(400).max(599).default(500),
      message: z.string().default('Internal Server Error'),
      retryAfterSeconds: z.number().int().min(0).nullable().optional(),
      remaining: z.number().int().positive().default(1),
    }),
    arm: ({ operation, status, message, retryAfterSeconds, remaining }) =>
      void core.armOperationFault({
        operation,
        status: status ?? 500,
        message: message ?? 'Internal Server Error',
        retryAfterSeconds: retryAfterSeconds ?? null,
        remaining: remaining ?? 1,
      }),
    disarm: () => core.disarmOperationFaults(),
  });

  reg.fault({
    name: 'slow-stat',
    description: 'Delay fleet and per-HID stat responses of the given kinds (default every kind) by N milliseconds, to exercise the request timeout',
    params: z.object({
      ms: z.number().int().min(0).max(120_000).default(1000),
      kinds: z.array(z.enum(['host', 'hdd', 'software', 'summary'])).min(1).optional(),
    }),
    arm: ({ ms, kinds }) => { core.faults.slowStat = { ms: ms ?? 1000, kinds: kinds ?? [...STAT_KINDS] }; },
    disarm: () => { core.faults.slowStat = null; },
  });

  reg.fault({
    name: 'total-drift',
    description: 'Inflate the fleet `total` and Backup `Count` from the second page onwards, so a walk cannot prove it read everything',
    params: z.object({ by: z.number().int().min(1).max(10_000).default(1) }),
    arm: ({ by }) => { core.faults.totalDrift = by ?? 1; },
    disarm: () => { core.faults.totalDrift = 0; },
  });

  reg.fault({
    name: 'duplicate-ids',
    description: 'Repeat the first row on every fleet and Backup page after the first, so a walk sees one HID twice',
    params: z.object({}),
    arm: () => { core.faults.duplicateIds = true; },
    disarm: () => { core.faults.duplicateIds = false; },
  });

  reg.fault({
    name: 'unstable-order',
    description: 'Rotate the default fleet order on every request, as MSP360 does without `orderBy`, so offset paging repeats some HIDs and skips others. `orderBy=hid` is unaffected',
    params: z.object({}),
    arm: () => { core.faults.unstableOrder = true; },
    disarm: () => { core.faults.unstableOrder = false; },
  });

  reg.fault({
    name: 'malformed-page',
    description: 'Serve fleet `items` and Backup `Computers` as a string instead of an array',
    params: z.object({}),
    arm: () => { core.faults.malformedPage = true; },
    disarm: () => { core.faults.malformedPage = false; },
  });

  reg.fault({
    name: 'backup-listing-windows-only',
    description: 'Narrow the Backup computer listing to Windows computers with a company even when configure lists every computer, as the vendor method documents',
    params: z.object({}),
    arm: () => { core.faults.backupListingWindowsOnly = true; },
    disarm: () => { core.faults.backupListingWindowsOnly = false; },
  });

  reg.fault({
    name: 'hid-shape-mismatch',
    description: 'Serve the published flat stat rows without the assumed HID envelope on every stat route',
    params: z.object({}),
    arm: () => { core.faults.flatShape = true; },
    disarm: () => { core.faults.flatShape = false; },
  });

  // ── State views ────────────────────────────────────────────────────────

  reg.stateView({
    name: 'config',
    description: 'Accepted credentials (secrets masked), RMM bearer expiry, Backup header mode, listing platforms, page cap and live Backup sessions',
    get: () => ({ ...presentConfig(core), backupSessions: core.backupSessionExpiries().length }),
  });
  reg.stateView({
    name: 'companies',
    description: 'Backup companies as GET /api/Companies serves them',
    get: () => core.companies,
  });
  reg.stateView({
    name: 'hosts',
    description: 'Computers with company attribution, Backup listing and apps, sample time, states and alert counts',
    get: () => core.computers.map(({ hid, info, companyId, backupListing, apps, statTime, software, summary }) => ({
      hid,
      computerName: info.computerName,
      osName: info.osName,
      companyId,
      backupListing,
      apps,
      statTime,
      hostState: info.computerState,
      summaryState: summary.computerState,
      pendingReboot: summary.pendingReboot,
      smartState: summary.smart.state,
      liveAlerts: summary.alerts.filter(({ isLiveAlert }) => isLiveAlert).length,
      softwareRows: software === null ? null : software.length,
    })),
  });
  reg.stateView({
    name: 'faults',
    description: 'Armed listing, rate-limit and operation faults',
    get: () => ({ ...core.faults, operationFaults: core.operationFaults }),
  });
  reg.stateView({
    name: 'storage',
    description: 'Users with company name and destination bytes, storage accounts and the months that have Billing/Details rows (contact fields omitted)',
    get: () => ({
      users: core.users.map(({ ID, Company, DestinationList }) => ({
        id: ID,
        company: Company,
        destinations: DestinationList.map(({ AccountID, CurrentVolume }) => ({ accountId: AccountID, bytes: CurrentVolume })),
      })),
      accounts: core.accounts.map(({ AccountID, StorageType }) => ({ accountId: AccountID, storageType: StorageType })),
      detailMonths: Object.keys(core.billingDetails).sort(),
      licenses: core.licenses.length,
    }),
  });
}
