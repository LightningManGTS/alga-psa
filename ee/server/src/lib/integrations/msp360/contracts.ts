import { z } from 'zod';

const origins = {
  rmm: { origin: 'https://api.rmm.mspbackups.com', env: 'MSP360_RMM_API_BASE_URL' },
  backup: { origin: 'https://api.mspbackups.com', env: 'MSP360_BACKUP_API_BASE_URL' },
} as const;

export type Msp360Api = keyof typeof origins;
export type Msp360BackupAuthHeader = 'Token' | 'Bearer';

type Msp360ErrorKind = 'configuration' | 'authentication' | 'invalid-response' | 'request' | 'rate-limited';

export const MSP360_PROVIDER = 'msp360';
// Every MSP360 integration reads the same tenant secrets; none of them is
// owned by the RMM or Marketplace integration row.
export const MSP360_RMM_TOKEN_SECRET = 'msp360_rmm_api_token';
export const MSP360_BACKUP_USERNAME_SECRET = 'msp360_backup_api_username';
export const MSP360_BACKUP_PASSWORD_SECRET = 'msp360_backup_api_password';
export const MSP360_BACKUP_AUTH_HEADER_SECRET = 'msp360_backup_api_auth_header';
export const MSP360_REQUESTS_PER_MINUTE_SECRET = 'msp360_requests_per_minute';
export const MSP360_CONNECTION_VERSION_SECRET = 'msp360_connection_version';
export const MSP360_REQUESTS_PER_MINUTE_DEFAULT = 30;
export const MSP360_REQUESTS_PER_MINUTE_MIN = 5;
export const MSP360_REQUESTS_PER_MINUTE_MAX = 120;

export class Msp360Error extends Error {
  constructor(
    readonly api: Msp360Api,
    readonly kind: Msp360ErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'Msp360Error';
  }
}

export function msp360ErrorMessage(error: unknown): string {
  return error instanceof Msp360Error
    ? error.message
    : 'The MSP360 operation failed. Please try again.';
}

export function msp360Origin(api: Msp360Api): string {
  const { origin, env } = origins[api];
  const override = process.env[env];
  if (override === undefined) return origin;
  try {
    const url = new URL(override);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
    // An invalid override must not send test credentials to the live service.
  }
  throw new Msp360Error(api, 'configuration', `${env} must be an HTTP(S) origin.`);
}

export const accessTokenSchema = z.string().max(8192).regex(/^[A-Za-z0-9._~+/-]+=*$/);

export const backupCredentialsSchema = z.object({
  UserName: z.string().trim().min(1),
  Password: z.string().min(3).max(100),
});

export const backupLoginSchema = z.object({ access_token: accessTokenSchema });

export const companyDirectorySchema = z.array(z.object({
  Id: z.uuid(),
  Name: z.string().trim().min(1),
}));

export const backupApplicationIdSchema = z.enum(['backup', 'rmm', 'ra']);
export type Msp360BackupApplicationId = z.infer<typeof backupApplicationIdSchema>;

export const backupComputerPageSchema = z.object({
  Computers: z.array(z.object({
    ComputerHID: z.string().trim().min(1),
    // A computer without a company assignment returns empty id and name, which is
    // an unresolved host rather than a page that failed to parse.
    CompanyId: z.union([z.uuid(), z.string().trim()]).nullable().optional(),
    CompanyName: z.string().trim().min(1).nullable().optional(),
    ComputerName: z.string().nullable().optional(),
    ComputerDisplayName: z.string().nullable().optional(),
    OSTypeString: z.string().trim().min(1).nullable().optional(),
    LastActivity: z.string().trim().min(1).nullable().optional(),
    RemoteManagementAvailable: z.boolean().nullable().optional(),
    HasBackupApp: z.boolean().nullable().optional(),
    Apps: z.array(z.object({
      ApplicationId: z.string().trim().min(1).optional(),
      Online: z.boolean().nullable().optional(),
    }).passthrough()).nullable().optional(),
  }).passthrough()),
  // The computer listing reports its fleet size in `Count`; `Total` is kept for
  // endpoints that spell the field that way.
  Count: z.number().int().nonnegative().optional(),
  Total: z.number().int().nonnegative().optional(),
}).passthrough();

export const statKindSchema = z.enum(['host', 'hdd', 'software', 'summary']);
export type Msp360StatKind = z.infer<typeof statKindSchema>;

export const statReportSchema = z.object({
  id: z.number().int().nonnegative().optional(),
  time: z.string().optional(),
  header: z.object({ hid: z.string().trim().min(1) }).passthrough(),
  data: z.array(z.record(z.string(), z.unknown())),
}).passthrough();

export const statPageSchema = z.object({
  items: z.array(z.unknown()),
  total: z.number().int().nonnegative().optional(),
  pageNumber: z.number().int().positive(),
  pageSize: z.number().int().positive(),
}).passthrough();

/** The per-computer stat route answers `{ aggregations, data, total }`, with no paging fields. */
export const hidStatSchema = z.object({
  data: z.array(z.unknown()),
  total: z.number().int().nonnegative().optional(),
}).passthrough();

export function normalizeMsp360Hid(value: string, api: Msp360Api = 'rmm'): string {
  const normalized = value.trim().replace(/^\{|\}$/g, '').toLowerCase();
  if (!z.uuid().safeParse(normalized).success) {
    throw new Msp360Error(api, 'invalid-response', 'MSP360 returned an invalid computer HID.');
  }
  return normalized;
}

/** A company id is usable only when it is a UUID; empty or malformed ids count as absent. */
export function normalizeMsp360CompanyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return z.uuid().safeParse(normalized).success ? normalized : null;
}

export const hostProbeSchema = z.object({
  // The probe verifies authentication only. Fleet inventory requires an HID
  // envelope, which the published HostInfo item schema does not establish.
  items: z.array(z.record(z.string(), z.unknown())).max(1),
  total: z.number().int().nonnegative(),
  pageNumber: z.number().int().positive(),
  pageSize: z.literal(1),
}).refine(({ items, total }) => items.length === Math.min(total, 1));
