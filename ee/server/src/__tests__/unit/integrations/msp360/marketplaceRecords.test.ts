import { describe, expect, it } from 'vitest';
import {
  buildMsp360MarketplaceSnapshot,
  msp360BytesToGb,
  msp360BytesToWholeGb,
  msp360MonthBounds,
  type Msp360MarketplaceSourceData,
  type Msp360StorageAmount,
} from '@ee/lib/integrations/msp360/marketplace/records';

const company = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const A = company(1);
const B = company(2);
const C = company(3);
const UA = '00000000-0000-4000-800c-000000000001';
const UA2 = '00000000-0000-4000-800c-000000000002';
const UB = '00000000-0000-4000-800c-000000000003';
const UC = '00000000-0000-4000-800c-000000000004';
const scope = { accountScope: 'login-0123456789abcdef', providerNamespace: 'mbs-v2', observedAt: '2027-01-02T09:30:00Z' };

function seed(): Msp360MarketplaceSourceData {
  const license = (n: number) => {
    const taken = n <= 36 || n >= 41;
    return {
      id: `00000000-0000-4000-800d-${String(n).padStart(12, '0')}`,
      licenseType: 'FixtureSeat',
      isTaken: taken,
      isTrial: n >= 41,
      userId: !taken ? null : n <= 20 || n >= 41 ? UA : UB,
    };
  };
  return {
    companies: ['A', 'B', 'C', 'D'].map((suffix, index) => ({ id: company(index + 1), name: `Fixture ${suffix}` })),
    users: [
      { id: UA, companyName: 'Fixture A', destinations: [{ accountId: 'acc-b2', currentVolume: 1_100_000_000 }, { accountId: 'acc-l', currentVolume: 0 }] },
      { id: UA2, companyName: 'Fixture A', destinations: [{ accountId: 'acc-b2', currentVolume: 400_000_000 }] },
      { id: UB, companyName: 'Fixture B', destinations: [{ accountId: 'acc-b2', currentVolume: 2_000_000_000 }, { accountId: 'acc-s3', currentVolume: 1 }] },
      { id: UC, companyName: 'Fixture C', destinations: [{ accountId: 'acc-b2', currentVolume: 3_000_000_000 }] },
    ],
    storageAccounts: [
      { accountId: 'acc-b2', storageType: 'BackblazeB2' },
      { accountId: 'acc-s3', storageType: 'AmazonS3' },
      { accountId: 'acc-az', storageType: 'Azure' },
      { accountId: 'acc-l', storageType: 'LocalFS' },
    ],
    licenses: Array.from({ length: 45 }, (_, index) => license(index + 1)),
    months: [{
      month: '2026-12',
      reports: [
        { userId: UA, rows: [{ accountId: 'acc-b2', sizeBackup: 1_200_000_000 }, { accountId: 'acc-l', sizeBackup: 0 }, { accountId: 'acc-x', sizeBackup: 5_000_000_000 }] },
        { userId: UA2, rows: [] },
        { userId: UB, rows: [{ accountId: 'acc-b2', sizeBackup: 999_999_999 }, { accountId: 'acc-s3', sizeBackup: undefined }] },
      ],
    }],
  };
}

const whole = (amount: Msp360StorageAmount | null | undefined) =>
  amount?.status === 'value' ? amount.wholeGb : amount?.status;

describe('MSP360 marketplace records', () => {
  it('rounds bytes up to six decimals for evidence and to whole GB once for allocation', () => {
    expect(msp360BytesToGb(0n)).toBe('0.000000');
    expect(msp360BytesToGb(1n)).toBe('0.000001');
    expect(msp360BytesToGb(999_999_999n)).toBe('1.000000');
    expect(msp360BytesToGb(1_500_000_000n)).toBe('1.500000');
    expect(msp360BytesToWholeGb(0n)).toBe('0');
    expect(msp360BytesToWholeGb(1n)).toBe('1');
    expect(msp360BytesToWholeGb(1_000_000_000n)).toBe('1');
    expect(msp360BytesToWholeGb(1_000_000_001n)).toBe('2');
    expect(msp360BytesToWholeGb(90_071_992_547_409_930_001n)).toBe('90071992548');
    expect(msp360MonthBounds('2026-12')).toEqual({ start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' });
    expect(() => msp360MonthBounds('2026-13')).toThrow('YYYY-MM');
  });

  it('counts paid, available and trial seats and assigns paid seats per company (MF02)', () => {
    const snapshot = buildMsp360MarketplaceSnapshot(seed(), scope);
    const [seat] = snapshot.licenses;
    expect(snapshot.licenseTypes).toEqual(['FixtureSeat']);
    expect(seat).toMatchObject({ licenseType: 'FixtureSeat', held: false, paidTaken: 36, available: 4, trial: 5, unattributed: 0 });
    expect(Object.fromEntries(seat.byCompany)).toEqual({ [A]: 20, [B]: 16, [C]: 0 });

    expect(snapshot.records.balances.map((r) => [r.subject.externalId, r.measure, r.quantityValue, r.valueStatus])).toEqual([
      ['pool:FixtureSeat', 'available_seats', '4.000000', 'present'],
      ['pool:FixtureSeat', 'taken_seats', '36.000000', 'present'],
      ['pool:FixtureSeat', 'trial_seats', '5.000000', 'present'],
    ]);
    expect(snapshot.records.assignments.map((r) => [r.subject.externalId, r.subject.externalParentId, r.quantityValue, r.valueStatus])).toEqual([
      [`assignment:${A}:FixtureSeat`, 'pool:FixtureSeat', '20.000000', 'present'],
      [`assignment:${B}:FixtureSeat`, 'pool:FixtureSeat', '16.000000', 'present'],
      [`assignment:${C}:FixtureSeat`, 'pool:FixtureSeat', '0.000000', 'explicit_zero'],
    ]);
    expect(snapshot.records.balances[0].subject.displayName).toBe('MSP360 FixtureSeat');
    expect(JSON.stringify(snapshot.records)).not.toContain('800d-');
  });

  it('groups storage by company and storage type, rounding each group once (MF16)', () => {
    const snapshot = buildMsp360MarketplaceSnapshot(seed(), scope);
    const totals = (storageType: string, measure: string) =>
      snapshot.storage.find((t) => t.storageType === storageType && t.measure === measure)!;

    const currentB2 = totals('BackblazeB2', 'storage_current');
    expect(currentB2.period).toBe('2027-01-02');
    expect([whole(currentB2.byCompany.get(A)), whole(currentB2.byCompany.get(B)), whole(currentB2.byCompany.get(C))]).toEqual(['2', '2', '3']);
    expect(whole(totals('LocalFS', 'storage_current').byCompany.get(A))).toBe('0');
    expect(whole(totals('AmazonS3', 'storage_current').byCompany.get(B))).toBe('1');

    const monthlyB2 = totals('BackblazeB2', 'storage_monthly');
    expect(monthlyB2.period).toBe('2026-12');
    expect([whole(monthlyB2.byCompany.get(A)), whole(monthlyB2.byCompany.get(B))]).toEqual(['2', '1']);
    expect(monthlyB2.byCompany.has(C)).toBe(false);
    expect(whole(totals('LocalFS', 'storage_monthly').byCompany.get(A))).toBe('0');
    expect(whole(totals('AmazonS3', 'storage_monthly').byCompany.get(B))).toBe('held');
    expect(whole(totals('AmazonS3', 'storage_monthly').total)).toBe('held');
    expect(snapshot.storage.some((t) => t.storageType === 'Azure')).toBe(false);

    expect(snapshot.unclassifiedStorage).toEqual([
      { companyId: A, accountId: 'acc-x', measure: 'storage_monthly', period: '2026-12', amount: expect.objectContaining({ bytes: 5_000_000_000n }) },
    ]);
    expect(snapshot.rowRejections.usage).toHaveLength(1);
    expect(snapshot.rowRejections.usage[0]).toMatchObject({ field: 'SizeBackup', externalId: `storage_usage:${B}:AmazonS3:storage_monthly:2026-12` });

    const usage = Object.fromEntries(snapshot.records.usage.map((r) => [r.subject.externalId, r]));
    const a = usage[`storage_usage:${A}:BackblazeB2:storage_current:2027-01-02`];
    expect(a).toMatchObject({ quantityValue: '1.500000', valueStatus: 'present', unit: 'GB', metadata: { bytes: '1500000000', wholeGb: '2' } });
    expect(a.effective).toEqual({ effectiveDateBasis: 'first_observed' });
    const b = usage[`storage_usage:${B}:BackblazeB2:storage_monthly:2026-12`];
    expect(b).toMatchObject({
      quantityValue: '1.000000',
      effective: { effectiveStart: '2026-12-01T00:00:00.000Z', effectiveEnd: '2027-01-01T00:00:00.000Z', effectiveDateBasis: 'source_effective' },
      statementPeriodStart: '2026-12-01T00:00:00.000Z',
      isFinal: false,
    });

    expect(usage[`storage_usage:${A}:LocalFS:storage_monthly:2026-12`].valueStatus).toBe('explicit_zero');
    expect(usage[`storage_usage:${B}:AmazonS3:storage_monthly:2026-12`]).toMatchObject({ quantityValue: null, valueStatus: 'missing' });

    const pools = Object.fromEntries(snapshot.records.storage_pools.map((r) => [`${r.subject.externalId}`, r]));
    expect(pools['storage_pool:BackblazeB2:storage_current']).toMatchObject({ quantityValue: '6.500000', subject: { displayName: 'MSP360 BackblazeB2 storage' } });
    expect(pools['storage_pool:AmazonS3:storage_monthly'].valueStatus).toBe('missing');

    expect(snapshot.companies).toEqual([
      { companyId: A, companyName: 'Fixture A', licenseTypes: ['FixtureSeat'], storageTypes: ['BackblazeB2', 'LocalFS'] },
      { companyId: B, companyName: 'Fixture B', licenseTypes: ['FixtureSeat'], storageTypes: ['AmazonS3', 'BackblazeB2'] },
      { companyId: C, companyName: 'Fixture C', licenseTypes: [], storageTypes: ['BackblazeB2'] },
    ]);
    expect(snapshot.storageTypes).toEqual(['AmazonS3', 'Azure', 'BackblazeB2', 'LocalFS']);
  });

  it('excludes expired and unused trial rows without inferring a renewal', () => {
    const source = seed();
    const row = source.licenses[0];
    source.licenses = [
      { ...row, id: 'expired', dateExpired: scope.observedAt },
      { ...row, id: 'active', dateExpired: '2027-01-02T09:30:01Z' },
      { ...row, id: 'trial', isTrial: true, isTaken: false },
    ];
    expect(buildMsp360MarketplaceSnapshot(source, scope).licenses[0])
      .toMatchObject({ held: false, paidTaken: 1, available: 0, trial: 0 });
    source.licenses = [{ ...row, dateExpired: '2027-01-02T09:30:00' }];
    expect(buildMsp360MarketplaceSnapshot(source, scope).licenses[0].held).toBe(true);
  });

  it('keeps fingerprints on a same-day replay and starts a new evidence reference the next day', () => {
    const first = buildMsp360MarketplaceSnapshot(seed(), scope);
    const replay = buildMsp360MarketplaceSnapshot({ ...seed(), users: [...seed().users].reverse() }, { ...scope, observedAt: '2027-01-02T18:00:00Z' });
    const nextDay = buildMsp360MarketplaceSnapshot(seed(), { ...scope, observedAt: '2027-01-03T00:00:01Z' });
    const prints = (s: typeof first) => s.records.assignments.map((r) => r.contentFingerprint);

    expect(prints(replay)).toEqual(prints(first));
    expect(prints(nextDay)).not.toEqual(prints(first));
    expect(nextDay.records.assignments[0].sourceEvidenceRef).toBe(`msp360:assignment:${A}:FixtureSeat:2027-01-03`);
    expect(nextDay.records.usage.find((r) => r.measure === 'storage_monthly')!.contentFingerprint)
      .toBe(first.records.usage.find((r) => r.measure === 'storage_monthly')!.contentFingerprint);
  });

  it('holds a license type when one of its rows is unreadable and keeps valid siblings', () => {
    const source = seed();
    source.licenses = [...source.licenses, { id: 'odd', licenseType: 'FixtureServer', isTaken: 'yes', isTrial: false, userId: UA }];
    const snapshot = buildMsp360MarketplaceSnapshot(source, scope);

    expect(snapshot.licenses.map((l) => [l.licenseType, l.held])).toEqual([['FixtureSeat', false], ['FixtureServer', true]]);
    expect(snapshot.records.balances.filter((r) => r.subject.externalId === 'pool:FixtureServer').map((r) => r.valueStatus))
      .toEqual(['missing', 'missing', 'missing']);
    expect(snapshot.rowRejections.balances).toEqual([expect.objectContaining({ field: 'IsTaken', externalId: 'pool:FixtureServer' })]);
    expect(snapshot.rowRejections.balances[0].sourceEvidenceRef).not.toContain('odd');

    source.licenses = [...source.licenses, { id: 'typeless', licenseType: 42, isTaken: true, isTrial: false, userId: UA }];
    expect(buildMsp360MarketplaceSnapshot(source, scope).licenses.every((l) => l.held)).toBe(true);
  });

  it('leaves seats and storage of unknown, companyless and ambiguous users unattributed', () => {
    const source = seed();
    source.companies = [...source.companies, { id: company(5), name: 'Fixture B' }];
    source.users = [...source.users, { id: 'ux', companyName: '', destinations: [{ accountId: 'acc-b2', currentVolume: 7 }] }];
    source.licenses = source.licenses.map((l) => (l.userId === UA && !l.isTrial ? { ...l, userId: 'nobody' } : l));
    const snapshot = buildMsp360MarketplaceSnapshot(source, scope);

    const [seat] = snapshot.licenses;
    expect(seat.unattributed).toBe(36);
    expect([...seat.byCompany.keys()]).toEqual([A, C]);
    expect(snapshot.userCompanies.get(UB)).toEqual({ status: 'unattributed', reason: 'ambiguous_company' });
    expect(snapshot.rowRejections.assignments).toEqual([expect.objectContaining({ field: 'Company' })]);
    const currentB2 = snapshot.storage.find((t) => t.storageType === 'BackblazeB2' && t.measure === 'storage_current')!;
    expect(currentB2.unattributed).toMatchObject({ bytes: 2_000_000_007n });
    expect(whole(currentB2.total)).toBe('7');
  });

  it('holds storage with an unreadable byte value instead of treating it as zero', () => {
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, 'ten', null]) {
      const source = seed();
      source.users[0].destinations[0].currentVolume = bad;
      const snapshot = buildMsp360MarketplaceSnapshot(source, scope);
      const currentB2 = snapshot.storage.find((t) => t.storageType === 'BackblazeB2' && t.measure === 'storage_current')!;
      expect(whole(currentB2.byCompany.get(A))).toBe('held');
      expect(whole(currentB2.byCompany.get(B))).toBe('2');
      expect(snapshot.rowRejections.usage.filter((r) => r.field === 'CurrentVolume')).toHaveLength(1);
    }
    const source = seed();
    source.users[0].destinations[0].currentVolume = '90071992547409930001';
    const currentB2 = buildMsp360MarketplaceSnapshot(source, scope).storage.find((t) => t.measure === 'storage_current' && t.storageType === 'BackblazeB2')!;
    expect(whole(currentB2.byCompany.get(A))).toBe('90071992548');
  });

  it('rejects a bad clock or a month supplied twice', () => {
    expect(() => buildMsp360MarketplaceSnapshot(seed(), { ...scope, observedAt: 'soon' })).toThrow('observedAt');
    const source = seed();
    source.months = [...source.months, { month: '2026-12', reports: [] }];
    expect(() => buildMsp360MarketplaceSnapshot(source, scope)).toThrow('twice');
  });
});
