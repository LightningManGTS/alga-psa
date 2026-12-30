import { z } from 'zod';
import { Msp360Error } from '../contracts';
import type { Msp360BackupApiClient } from '../backupApiClient';

/**
 * Typed reads of the Backup API lists the Marketplace integration uses.
 *
 * A changed envelope or a missing join key is drift and fails the whole read.
 * Measured values (`CurrentVolume`, `SizeBackup`, license flags and type) are
 * passed on undecoded so `records.ts` can reject or hold a single row instead.
 * Contact fields are dropped here and never leave this module.
 */

const idSchema = z.string().trim().min(1).transform((value) => value.toLowerCase());
const optionalIdSchema = z.string().nullable().optional()
  .transform((value) => (value?.trim() ? value.trim().toLowerCase() : null));

const userSchema = z.object({
  ID: idSchema,
  Company: z.string().nullable().optional().transform((value) => value?.trim() ?? ''),
  DestinationList: z.array(z.object({
    AccountID: optionalIdSchema,
    CurrentVolume: z.unknown().optional(),
  })),
});

const accountSchema = z.object({
  AccountID: idSchema,
  StorageType: z.string().trim().min(1),
});

const licenseSchema = z.object({
  ID: idSchema,
  LicenseType: z.unknown().optional(),
  IsTaken: z.unknown().optional(),
  IsTrial: z.unknown().optional(),
  UserID: optionalIdSchema,
});

const billingDetailsSchema = z.object({
  UserID: idSchema,
  UserDetailList: z.array(z.object({
    AccountID: optionalIdSchema,
    SizeBackup: z.unknown().optional(),
  })),
});

/** The one Backup client method these reads need. */
export type Msp360BackupReader = Pick<Msp360BackupApiClient, 'read'>;

export type Msp360MarketplaceUser = {
  id: string;
  /** The company name as `GET /api/Companies` serves it; empty when MSP360 has none. */
  companyName: string;
  destinations: { accountId: string | null; currentVolume: unknown }[];
};

export type Msp360StorageAccount = { accountId: string; storageType: string };

export type Msp360License = {
  id: string;
  licenseType: unknown;
  isTaken: unknown;
  isTrial: unknown;
  userId: string | null;
};

export type Msp360BillingDetails = {
  userId: string;
  rows: { accountId: string | null; sizeBackup: unknown }[];
};

function drift(what: string): never {
  throw new Msp360Error('backup', 'invalid-response', `MSP360 returned an unreadable ${what}. Nothing was synced.`);
}

function decodeList<T extends z.ZodType>(body: unknown, schema: T, what: string): z.infer<T>[] {
  const parsed = z.array(schema).safeParse(body);
  if (!parsed.success) drift(what);
  return parsed.data;
}

function assertUnique(ids: string[], what: string): void {
  if (new Set(ids).size !== ids.length) {
    throw new Msp360Error('backup', 'invalid-response', `MSP360 returned duplicate ${what} IDs. Nothing was synced.`);
  }
}

export async function listMarketplaceUsers(backup: Msp360BackupReader): Promise<Msp360MarketplaceUser[]> {
  const users = decodeList(await backup.read('/api/Users'), userSchema, 'user list').map((user) => ({
    id: user.ID,
    companyName: user.Company,
    destinations: user.DestinationList.map(({ AccountID, CurrentVolume }) => ({
      accountId: AccountID,
      currentVolume: CurrentVolume,
    })),
  }));
  assertUnique(users.map(({ id }) => id), 'user');
  return users;
}

export async function listStorageAccounts(backup: Msp360BackupReader): Promise<Msp360StorageAccount[]> {
  const accounts = decodeList(await backup.read('/api/Accounts'), accountSchema, 'storage account list')
    .map(({ AccountID, StorageType }) => ({ accountId: AccountID, storageType: StorageType }));
  assertUnique(accounts.map(({ accountId }) => accountId), 'storage account');
  return accounts;
}

/** Every license row, taken or not. The documented default of `isAvailable` is `false`, so it is sent explicitly. */
export async function listLicenses(backup: Msp360BackupReader): Promise<Msp360License[]> {
  const licenses = decodeList(await backup.read('/api/Licenses?isAvailable=false'), licenseSchema, 'license list')
    .map((license) => ({
      id: license.ID,
      licenseType: license.LicenseType,
      isTaken: license.IsTaken,
      isTrial: license.IsTrial,
      userId: license.UserID,
    }));
  assertUnique(licenses.map(({ id }) => id), 'license');
  return licenses;
}

/** One user's storage for one `YYYY-MM`. The report is a filtered read sent as PUT; it changes nothing. */
export async function readBillingDetails(
  backup: Msp360BackupReader,
  userId: string,
  month: string,
): Promise<Msp360BillingDetails> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Msp360Error('backup', 'configuration', `Billing month must be YYYY-MM, got ${month}.`);
  }
  const body = await backup.read('/api/Billing/Details', {
    method: 'PUT',
    json: { Date: `${month}-01T00:00:00`, UserID: userId },
  });
  const parsed = billingDetailsSchema.safeParse(body);
  if (!parsed.success) drift('billing details report');
  if (parsed.data.UserID !== userId.toLowerCase()) {
    throw new Msp360Error('backup', 'invalid-response',
      'MSP360 returned billing details for a different user. Nothing was synced.');
  }
  return {
    userId: parsed.data.UserID,
    rows: parsed.data.UserDetailList.map(({ AccountID, SizeBackup }) => ({ accountId: AccountID, sizeBackup: SizeBackup })),
  };
}
