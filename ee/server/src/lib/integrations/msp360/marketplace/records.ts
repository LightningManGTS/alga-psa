import { createHash } from 'node:crypto';
import { z } from 'zod';
import { computeMarketplaceContentFingerprint, normalizeExactDecimal } from '../../marketplace/fingerprint';
import type {
  MarketplaceAssignmentRecord,
  MarketplaceNormalizedRecord,
  MarketplacePoolRecord,
  MarketplaceRowRejection,
  MarketplaceStatementRecord,
} from '../../marketplace/contracts';
import type { Msp360Company } from '../companyResolution';
import { isMsp360CustomerLicense } from './licenseCatalog';
import type {
  Msp360BillingDetails,
  Msp360License,
  Msp360MarketplaceUser,
  Msp360StorageAccount,
} from './client';

/**
 * Turns one read of the MSP360 Backup API into Marketplace records and the
 * per-company totals the partition resolver allocates. Pure: no database, no
 * network, no clock. The PRD sections "Capability matrix", "Identity" and
 * "Storage by type and whole-GB quantities" define every rule used here.
 */

export const MSP360_MARKETPLACE_STREAM_KEYS = ['balances', 'assignments', 'usage', 'storage_pools'] as const;
export type Msp360MarketplaceStreamKey = typeof MSP360_MARKETPLACE_STREAM_KEYS[number];

export const MSP360_LICENSE_POOL_MEASURES = ['taken_seats', 'available_seats', 'trial_seats'] as const;
export const MSP360_ASSIGNMENT_MEASURE = 'assigned_seats' as const;
export const MSP360_STORAGE_MEASURES = ['storage_current', 'storage_monthly'] as const;
export type Msp360StorageMeasure = typeof MSP360_STORAGE_MEASURES[number];

export const MSP360_SEAT_UNIT = 'seat' as const;
export const MSP360_STORAGE_UNIT = 'GB' as const;

const BYTES_PER_GB = 1_000_000_000n;
const BYTES_PER_MICRO_GB = 1_000n;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const expirationSchema = z.string().datetime({ offset: true });

const enc = encodeURIComponent;

export const msp360LicensePoolExternalId = (licenseType: string) => `pool:${enc(licenseType)}`;
export const msp360AssignmentExternalId = (companyId: string, licenseType: string) =>
  `assignment:${enc(companyId)}:${enc(licenseType)}`;
export const msp360StoragePoolExternalId = (storageType: string, measure: Msp360StorageMeasure) =>
  `storage_pool:${enc(storageType)}:${measure}`;
export const msp360StorageUsageExternalId = (
  companyId: string,
  storageType: string,
  measure: Msp360StorageMeasure,
  period: string,
) => `storage_usage:${enc(companyId)}:${enc(storageType)}:${measure}:${period}`;

export type Msp360PoolRef =
  | { kind: 'license'; type: string }
  | { kind: 'storage'; type: string; measure: Msp360StorageMeasure };

/** Reads a pool external id this provider wrote; anything else is null. */
export function parseMsp360PoolExternalId(externalId: string): Msp360PoolRef | null {
  const decode = (value: string) => {
    try {
      const decoded = decodeURIComponent(value);
      return decoded && enc(decoded) === value ? decoded : null;
    } catch {
      return null;
    }
  };
  const license = /^pool:([^:]+)$/.exec(externalId);
  if (license) {
    const type = decode(license[1]);
    return type ? { kind: 'license', type } : null;
  }
  const storage = /^storage_pool:([^:]+):([a-z_]+)$/.exec(externalId);
  if (storage && (MSP360_STORAGE_MEASURES as readonly string[]).includes(storage[2])) {
    const type = decode(storage[1]);
    return type ? { kind: 'storage', type, measure: storage[2] as Msp360StorageMeasure } : null;
  }
  return null;
}

/** Bytes as decimal GB, rounded up at the sixth decimal (the most `numeric(20,6)` holds). */
export function msp360BytesToGb(bytes: bigint): string {
  const micro = (bytes + BYTES_PER_MICRO_GB - 1n) / BYTES_PER_MICRO_GB;
  return `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, '0')}`;
}

/** Bytes as whole decimal GB, rounded up once. Any partial GB bills as 1; zero stays 0. */
export function msp360BytesToWholeGb(bytes: bigint): string {
  return ((bytes + BYTES_PER_GB - 1n) / BYTES_PER_GB).toString();
}

/** `[month start, next month start)` in UTC for a `YYYY-MM` reporting month. */
export function msp360MonthBounds(month: string): { start: string; end: string } {
  if (!MONTH_PATTERN.test(month)) throw new Error(`MSP360 reporting month must be YYYY-MM, got ${month}.`);
  const [year, monthIndex] = month.split('-').map(Number);
  return {
    start: new Date(Date.UTC(year, monthIndex - 1, 1)).toISOString(),
    end: new Date(Date.UTC(year, monthIndex, 1)).toISOString(),
  };
}

export type Msp360UserAttribution =
  | { status: 'resolved'; companyId: string; companyName: string }
  | { status: 'unattributed'; reason: 'no_company' | 'unknown_company' | 'ambiguous_company' };

/** A user belongs to a company when its `Company` name matches exactly one directory entry. */
export function attributeMsp360Users(
  companies: readonly Msp360Company[],
  users: readonly Pick<Msp360MarketplaceUser, 'id' | 'companyName'>[],
): Map<string, Msp360UserAttribution> {
  const byName = new Map<string, Msp360Company[]>();
  for (const company of companies) {
    const name = company.name.trim();
    byName.set(name, [...(byName.get(name) ?? []), company]);
  }
  const result = new Map<string, Msp360UserAttribution>();
  for (const user of users) {
    const name = user.companyName.trim();
    const matches = name ? byName.get(name) ?? [] : [];
    if (matches.length === 1) {
      result.set(user.id, { status: 'resolved', companyId: matches[0].id, companyName: matches[0].name.trim() });
    } else {
      result.set(user.id, {
        status: 'unattributed',
        reason: !name ? 'no_company' : matches.length > 1 ? 'ambiguous_company' : 'unknown_company',
      });
    }
  }
  return result;
}

export type Msp360StorageAmount =
  | { status: 'value'; bytes: bigint; gb: string; wholeGb: string }
  | { status: 'held' };

export interface Msp360LicenseTotals {
  licenseType: string;
  /** A license row of this type could not be read, so none of its totals may be used. */
  held: boolean;
  paidTaken: number;
  available: number;
  trial: number;
  /** Paid taken seats per company, with an explicit 0 for every company that has users. */
  byCompany: ReadonlyMap<string, number>;
  /** Opaque references distinguish an explicit release from a missing list row. */
  listedRefs: ReadonlySet<string>;
  paidRefs: ReadonlySet<string>;
  assignedRefs: ReadonlyMap<string, readonly string[]>;
  /** Paid taken seats whose user is unknown or has no single company. */
  unattributed: number;
}

export interface Msp360StorageTotals {
  storageType: string;
  measure: Msp360StorageMeasure;
  /** `YYYY-MM-DD` of the observation for current storage, `YYYY-MM` for monthly. */
  period: string;
  byCompany: ReadonlyMap<string, Msp360StorageAmount>;
  unattributed: Msp360StorageAmount | null;
  total: Msp360StorageAmount;
}

export interface Msp360UnclassifiedStorage {
  companyId: string | null;
  accountId: string | null;
  measure: Msp360StorageMeasure;
  period: string;
  amount: Msp360StorageAmount;
}

export interface Msp360CompanyActivity {
  companyId: string;
  companyName: string;
  /** License types with at least one taken seat (paid or trial). */
  licenseTypes: string[];
  /** Storage types with at least one destination or monthly row. */
  storageTypes: string[];
}

export interface Msp360MarketplaceSourceData {
  companies: readonly Msp360Company[];
  users: readonly Msp360MarketplaceUser[];
  storageAccounts: readonly Msp360StorageAccount[];
  licenses: readonly Msp360License[];
  /** Completed reporting months, each with the Billing/Details reports of the users that were read. */
  months: readonly { month: string; reports: readonly Msp360BillingDetails[] }[];
}

export interface Msp360MarketplaceSnapshotScope {
  accountScope: string;
  providerNamespace: string;
  observedAt: string;
}

export interface Msp360MarketplaceSnapshot {
  observedAt: string;
  /** UTC date of the observation; the period of current storage and the day in evidence references. */
  day: string;
  records: Readonly<Record<Msp360MarketplaceStreamKey, readonly MarketplaceNormalizedRecord[]>>;
  rowRejections: Readonly<Record<Msp360MarketplaceStreamKey, readonly MarketplaceRowRejection[]>>;
  licenses: readonly Msp360LicenseTotals[];
  storage: readonly Msp360StorageTotals[];
  unclassifiedStorage: readonly Msp360UnclassifiedStorage[];
  companies: readonly Msp360CompanyActivity[];
  /** Every company in the Backup directory, users or not, sorted by id. */
  directory: readonly { companyId: string; companyName: string }[];
  /** False when a license had no readable type, so a type missing from `licenses` may still hold seats. */
  licenseTypesComplete: boolean;
  /** Every license type in the license list, sorted. */
  licenseTypes: readonly string[];
  /** Every storage type in the account list, sorted. */
  storageTypes: readonly string[];
  /** Users attributed to a company, for choosing whose Billing/Details to read. */
  userCompanies: ReadonlyMap<string, Msp360UserAttribution>;
}

type ByteReading = { status: 'value'; bytes: bigint } | { status: 'missing' } | { status: 'invalid' };

function readBytes(value: unknown): ByteReading {
  if (value === undefined || value === null) return { status: 'missing' };
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? { status: 'value', bytes: BigInt(value) } : { status: 'invalid' };
  }
  if (typeof value === 'string' && /^\d{1,20}$/.test(value.trim())) return { status: 'value', bytes: BigInt(value.trim()) };
  return { status: 'invalid' };
}

const amountOf = (bytes: bigint): Msp360StorageAmount => ({
  status: 'value',
  bytes,
  gb: msp360BytesToGb(bytes),
  wholeGb: msp360BytesToWholeGb(bytes),
});

function addAmount(current: Msp360StorageAmount | undefined, reading: ByteReading): Msp360StorageAmount {
  if (reading.status !== 'value' || current?.status === 'held') return { status: 'held' };
  return amountOf((current?.bytes ?? 0n) + reading.bytes);
}

function sumAmounts(amounts: readonly Msp360StorageAmount[]): Msp360StorageAmount {
  let total = 0n;
  for (const amount of amounts) {
    if (amount.status === 'held') return { status: 'held' };
    total += amount.bytes;
  }
  return amountOf(total);
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function withFingerprint<T extends MarketplaceNormalizedRecord>(draft: Omit<T, 'contentFingerprint'>): T {
  return Object.freeze({ ...draft, contentFingerprint: computeMarketplaceContentFingerprint(draft) }) as T;
}

function rejection(
  sourceEvidenceRef: string,
  reason: string,
  field: string,
  extra: Partial<Pick<MarketplaceRowRejection, 'externalId' | 'entityFamily' | 'details'>> = {},
): MarketplaceRowRejection {
  return Object.freeze({ code: 'row_rejection', sourceEvidenceRef, reason, field, ...extra });
}

function storageValue(amount: Msp360StorageAmount) {
  return amount.status === 'held'
    ? { quantityValue: null, valueStatus: 'missing' as const, metadata: { held: true } }
    : {
      quantityValue: normalizeExactDecimal(amount.gb),
      valueStatus: amount.bytes === 0n ? 'explicit_zero' as const : 'present' as const,
      metadata: { bytes: amount.bytes.toString(), wholeGb: amount.wholeGb },
    };
}

function seatValue(held: boolean, count: number) {
  return held
    ? { quantityValue: null, valueStatus: 'missing' as const }
    : {
      quantityValue: normalizeExactDecimal(String(count), { requireInteger: true }),
      valueStatus: count === 0 ? 'explicit_zero' as const : 'present' as const,
    };
}

export function buildMsp360MarketplaceSnapshot(
  source: Msp360MarketplaceSourceData,
  scope: Msp360MarketplaceSnapshotScope,
): Msp360MarketplaceSnapshot {
  const observedMs = Date.parse(scope.observedAt);
  if (Number.isNaN(observedMs)) throw new Error(`observedAt must be an ISO timestamp, got ${scope.observedAt}.`);
  const observedAt = new Date(observedMs).toISOString();
  const day = observedAt.slice(0, 10);
  const { accountScope, providerNamespace } = scope;
  const subject = <F extends MarketplaceNormalizedRecord['entityFamily']>(
    entityFamily: F,
    externalId: string,
    displayName: string,
    externalParentId?: string,
  ) => ({ accountScope, providerNamespace, entityFamily, externalId, displayName, externalParentId: externalParentId ?? null });

  const records: Record<Msp360MarketplaceStreamKey, MarketplaceNormalizedRecord[]> = {
    balances: [], assignments: [], usage: [], storage_pools: [],
  };
  const rowRejections: Record<Msp360MarketplaceStreamKey, MarketplaceRowRejection[]> = {
    balances: [], assignments: [], usage: [], storage_pools: [],
  };

  const userCompanies = attributeMsp360Users(source.companies, source.users);
  const companyNames = new Map<string, string>();
  for (const attribution of userCompanies.values()) {
    if (attribution.status === 'resolved') companyNames.set(attribution.companyId, attribution.companyName);
  }
  for (const user of source.users) {
    const attribution = userCompanies.get(user.id)!;
    if (attribution.status === 'unattributed' && attribution.reason === 'ambiguous_company') {
      rowRejections.assignments.push(rejection(
        `msp360:user:${digest(user.id)}`,
        'The user\'s company name matches more than one MSP360 company, so its licenses and storage are unattributed.',
        'Company',
      ));
    }
  }
  const activeCompanyIds = [...companyNames.keys()].sort(byText);
  const companyLicenseTypes = new Map<string, Set<string>>();
  const companyStorageTypes = new Map<string, Set<string>>();
  const noteActivity = (target: Map<string, Set<string>>, companyId: string, type: string) => {
    target.set(companyId, (target.get(companyId) ?? new Set()).add(type));
  };

  // ── Licenses ─────────────────────────────────────────────────────────────
  type LicenseTally = {
    held: boolean; paidTaken: number; available: number; trial: number; unattributed: number;
    listedRefs: Set<string>; paidRefs: Set<string>; assignedRefs: Map<string, string[]>;
  };
  const tallies = new Map<string, LicenseTally>();
  let everyTypeHeld = false;
  for (const license of source.licenses) {
    const ref = `msp360:license:${digest(license.id)}`;
    const type = typeof license.licenseType === 'string' ? license.licenseType.trim() : '';
    if (!type) {
      everyTypeHeld = true;
      rowRejections.balances.push(rejection(ref, 'The license has no readable license type, so no license totals were used.', 'LicenseType', { entityFamily: 'pool' }));
      continue;
    }
    const tally: LicenseTally = tallies.get(type) ?? {
      held: false, paidTaken: 0, available: 0, trial: 0, unattributed: 0, listedRefs: new Set(), paidRefs: new Set(), assignedRefs: new Map(),
    };
    tallies.set(type, tally);
    tally.listedRefs.add(ref);
    if (typeof license.isTaken !== 'boolean' || typeof license.isTrial !== 'boolean') {
      tally.held = true;
      rowRejections.balances.push(rejection(ref, `A ${type} license has unreadable taken or trial flags, so ${type} totals were held.`,
        typeof license.isTaken !== 'boolean' ? 'IsTaken' : 'IsTrial',
        { entityFamily: 'pool', externalId: msp360LicensePoolExternalId(type), details: { licenseType: type } }));
      continue;
    }
    if (!license.isTrial && license.dateExpired != null) {
      const expiration = expirationSchema.safeParse(license.dateExpired);
      if (!expiration.success || !Number.isFinite(Date.parse(expiration.data))) {
        tally.held = true;
        rowRejections.balances.push(rejection(ref, `The ${type} expiration needs an unambiguous timestamp.`, 'DateExpired'));
        continue;
      }
      if (Date.parse(expiration.data) <= observedMs) continue;
    }
    if (!license.isTaken) {
      if (license.isTrial) continue;
      tally.available += 1;
      continue;
    }
    const attribution = license.userId ? userCompanies.get(license.userId) : undefined;
    const companyId = attribution?.status === 'resolved' ? attribution.companyId : null;
    if (companyId && isMsp360CustomerLicense(type)) noteActivity(companyLicenseTypes, companyId, type);
    if (license.isTrial) {
      tally.trial += 1;
      continue;
    }
    tally.paidTaken += 1;
    tally.paidRefs.add(ref);
    if (companyId) {
      const refs = tally.assignedRefs.get(companyId) ?? [];
      refs.push(ref);
      tally.assignedRefs.set(companyId, refs);
    } else tally.unattributed += 1;
  }

  const licenseTypes = [...tallies.keys()].sort(byText);
  const licenses: Msp360LicenseTotals[] = licenseTypes.map((licenseType) => {
    const tally = tallies.get(licenseType)!;
    const byCompany = new Map(activeCompanyIds.map(companyId => [companyId, tally.assignedRefs.get(companyId)?.length ?? 0] as const));
    return { ...tally, licenseType, held: tally.held || everyTypeHeld, byCompany };
  });

  for (const totals of licenses) {
    const poolId = msp360LicensePoolExternalId(totals.licenseType);
    const counts = { taken_seats: totals.paidTaken, available_seats: totals.available, trial_seats: totals.trial };
    for (const measure of MSP360_LICENSE_POOL_MEASURES) {
      records.balances.push(withFingerprint<MarketplacePoolRecord>({
        entityFamily: 'pool',
        subject: subject('pool', poolId, `MSP360 ${totals.licenseType}`),
        measure,
        unit: MSP360_SEAT_UNIT,
        ...seatValue(totals.held, counts[measure]),
        unitAmount: null,
        totalAmount: null,
        currencyCode: null,
        effective: { effectiveDateBasis: 'first_observed' },
        observedAt,
        sourceEvidenceRef: `msp360:${poolId}:${measure}:${day}`,
        sourceRevision: null,
        metadata: measure === 'taken_seats' ? { unattributedTakenSeats: totals.unattributed } : undefined,
      }));
    }
    if (!isMsp360CustomerLicense(totals.licenseType)) continue;
    for (const [companyId, seats] of totals.byCompany) {
      const externalId = msp360AssignmentExternalId(companyId, totals.licenseType);
      records.assignments.push(withFingerprint<MarketplaceAssignmentRecord>({
        entityFamily: 'assignment',
        subject: subject('assignment', externalId, `${companyNames.get(companyId)} · ${totals.licenseType}`, poolId),
        measure: MSP360_ASSIGNMENT_MEASURE,
        unit: MSP360_SEAT_UNIT,
        ...seatValue(totals.held, seats),
        unitAmount: null,
        totalAmount: null,
        currencyCode: null,
        effective: { effectiveDateBasis: 'first_observed' },
        observedAt,
        sourceEvidenceRef: `msp360:${externalId}:${day}`,
        sourceRevision: null,
        poolExternalId: poolId,
        assigneeExternalId: `company:${companyId}`,
      }));
    }
  }

  // ── Storage ──────────────────────────────────────────────────────────────
  const storageTypeByAccount = new Map(source.storageAccounts.map(({ accountId, storageType }) => [accountId, storageType.trim()] as const));
  const storageTypes = [...new Set(storageTypeByAccount.values())].sort(byText);
  const storage: Msp360StorageTotals[] = [];
  const unclassifiedStorage: Msp360UnclassifiedStorage[] = [];

  type Row = { userId: string; accountId: string | null; value: unknown };
  const tallyStorage = (measure: Msp360StorageMeasure, period: string, rows: readonly Row[], field: string) => {
    type StorageTally = { byCompany: Map<string, Msp360StorageAmount>; unattributed?: Msp360StorageAmount };
    const byType = new Map<string, StorageTally>();
    const unclassified = new Map<string, Msp360UnclassifiedStorage>();
    for (const row of rows) {
      const reading = readBytes(row.value);
      const attribution = userCompanies.get(row.userId);
      const companyId = attribution?.status === 'resolved' ? attribution.companyId : null;
      const storageType = row.accountId ? storageTypeByAccount.get(row.accountId) : undefined;
      if (!storageType) {
        const key = `${companyId ?? ''}|${row.accountId ?? ''}`;
        const previous = unclassified.get(key);
        unclassified.set(key, { companyId, accountId: row.accountId, measure, period, amount: addAmount(previous?.amount, reading) });
        continue;
      }
      if (reading.status !== 'value') {
        rowRejections.usage.push(rejection(
          `msp360:storage:${digest(`${row.userId}|${row.accountId}`)}:${measure}:${period}`,
          `${field} is ${reading.status === 'missing' ? 'missing' : 'not a whole number of bytes'}, so this ${storageType} storage was held.`,
          field,
          {
            entityFamily: 'statement',
            externalId: companyId ? msp360StorageUsageExternalId(companyId, storageType, measure, period) : null,
            details: { storageType, measure, period },
          },
        ));
      }
      const tally: StorageTally = byType.get(storageType) ?? { byCompany: new Map() };
      byType.set(storageType, tally);
      if (companyId) {
        tally.byCompany.set(companyId, addAmount(tally.byCompany.get(companyId), reading));
        noteActivity(companyStorageTypes, companyId, storageType);
      } else {
        tally.unattributed = addAmount(tally.unattributed, reading);
      }
    }
    unclassifiedStorage.push(...[...unclassified.values()]);
    for (const storageType of [...byType.keys()].sort(byText)) {
      const tally = byType.get(storageType)!;
      const byCompany = new Map([...tally.byCompany].sort(([a], [b]) => byText(a, b)));
      const unattributed = tally.unattributed ?? null;
      const total = sumAmounts([...byCompany.values(), ...(unattributed ? [unattributed] : [])]);
      storage.push({ storageType, measure, period, byCompany, unattributed, total });
    }
  };

  tallyStorage('storage_current', day, source.users.flatMap((user) =>
    user.destinations.map(({ accountId, currentVolume }) => ({ userId: user.id, accountId, value: currentVolume }))), 'CurrentVolume');

  const months = new Set<string>();
  for (const { month, reports } of [...source.months].sort((a, b) => byText(a.month, b.month))) {
    msp360MonthBounds(month);
    if (months.has(month)) throw new Error(`MSP360 reporting month ${month} was supplied twice.`);
    if (new Set(reports.map(r => r.userId)).size !== reports.length) throw new Error('Duplicate MSP360 user report for the same month.');
    months.add(month);
    tallyStorage('storage_monthly', month, reports.flatMap(({ userId, rows }) =>
      rows.map(({ accountId, sizeBackup }) => ({ userId, accountId, value: sizeBackup }))), 'SizeBackup');
  }

  for (const totals of storage) {
    const poolId = msp360StoragePoolExternalId(totals.storageType, totals.measure);
    const monthly = totals.measure === 'storage_monthly';
    const bounds = monthly ? msp360MonthBounds(totals.period) : null;
    const effective = bounds
      ? { effectiveStart: bounds.start, effectiveEnd: bounds.end, effectiveDateBasis: 'source_effective' as const }
      : { effectiveDateBasis: 'first_observed' as const };
    const evidencePeriod = monthly ? totals.period : day;
    const poolValue = storageValue(totals.total);
    records.storage_pools.push(withFingerprint<MarketplacePoolRecord>({
      entityFamily: 'pool',
      subject: subject('pool', poolId, `MSP360 ${totals.storageType} storage`),
      measure: totals.measure,
      unit: MSP360_STORAGE_UNIT,
      quantityValue: poolValue.quantityValue,
      valueStatus: poolValue.valueStatus,
      unitAmount: null,
      totalAmount: null,
      currencyCode: null,
      effective,
      observedAt,
      sourceEvidenceRef: `msp360:${poolId}:${evidencePeriod}`,
      sourceRevision: null,
      metadata: {
        ...poolValue.metadata,
        unattributed: totals.unattributed?.status === 'value' ? totals.unattributed.bytes.toString() : totals.unattributed ? 'held' : '0',
      },
    }));
    for (const [companyId, amount] of totals.byCompany) {
      const externalId = msp360StorageUsageExternalId(companyId, totals.storageType, totals.measure, totals.period);
      const value = storageValue(amount);
      records.usage.push(withFingerprint<MarketplaceStatementRecord>({
        entityFamily: 'statement',
        subject: subject('statement', externalId, `${companyNames.get(companyId)} · ${totals.storageType}`, poolId),
        measure: totals.measure,
        unit: MSP360_STORAGE_UNIT,
        quantityValue: value.quantityValue,
        valueStatus: value.valueStatus,
        unitAmount: null,
        totalAmount: null,
        currencyCode: null,
        effective,
        observedAt,
        sourceEvidenceRef: `msp360:${externalId}`,
        sourceRevision: null,
        metadata: value.metadata,
        ...(bounds ? { statementPeriodStart: bounds.start, statementPeriodEnd: bounds.end, isFinal: false } : {}),
      }));
    }
  }

  const byRecordKey = (a: MarketplaceNormalizedRecord, b: MarketplaceNormalizedRecord) =>
    byText(a.subject.externalId, b.subject.externalId) || byText(a.measure, b.measure);
  for (const key of MSP360_MARKETPLACE_STREAM_KEYS) records[key].sort(byRecordKey);

  const companies = activeCompanyIds.map((companyId) => ({
    companyId,
    companyName: companyNames.get(companyId)!,
    licenseTypes: [...(companyLicenseTypes.get(companyId) ?? [])].sort(byText),
    storageTypes: [...(companyStorageTypes.get(companyId) ?? [])].sort(byText),
  }));

  const directoryNames = new Map<string, string>();
  for (const { id, name } of source.companies) if (!directoryNames.has(id)) directoryNames.set(id, name.trim());
  const directory = [...directoryNames]
    .sort(([a], [b]) => byText(a, b))
    .map(([companyId, companyName]) => ({ companyId, companyName }));

  return {
    observedAt,
    day,
    records,
    rowRejections,
    licenses,
    storage,
    unclassifiedStorage,
    companies,
    directory,
    licenseTypesComplete: !everyTypeHeld,
    licenseTypes,
    storageTypes,
    userCompanies,
  };
}
