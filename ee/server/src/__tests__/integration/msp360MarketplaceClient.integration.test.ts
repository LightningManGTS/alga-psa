import { EmulatorHost } from '@alga-psa/emulator-host';
import msp360, { MSP360_DEFAULT_CREDENTIALS } from '@alga-psa/emulator-msp360';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Msp360BackupApiClient } from '../../lib/integrations/msp360/backupApiClient';
import {
  listLicenses, listMarketplaceUsers, listStorageAccounts, readBillingDetails, listMsp360PackageEvidence, readMsp360CompanyReport,
} from '../../lib/integrations/msp360/marketplace/client';
import { Msp360Throttle } from '../../lib/integrations/msp360/transport';

const { backupUsername, backupPassword } = MSP360_DEFAULT_CREDENTIALS;
const UA = '00000000-0000-4000-800c-000000000001';
const UB = '00000000-0000-4000-800c-000000000003';
let host: EmulatorHost;
let control: string;
let vendor: string;

async function callControl(path: string, body: object = {}) {
  const response = await fetch(`${control}/control/msp360/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  await response.json();
}

function backupClient() {
  return new Msp360BackupApiClient({
    username: backupUsername, password: backupPassword, authHeader: 'Bearer', throttle: new Msp360Throttle(120),
  });
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msp360], controlPort: 0, ports: { msp360: 0 } });
  const started = await host.start();
  control = `http://127.0.0.1:${started.controlPort}`;
  vendor = `http://127.0.0.1:${started.ports.msp360}`;
});

afterAll(async () => { await host.stop(); });

beforeEach(async () => {
  vi.stubEnv('MSP360_BACKUP_API_BASE_URL', vendor);
  await callControl('reset');
});

afterEach(() => { vi.unstubAllEnvs(); });

describe('MSP360 Marketplace reads against the emulator', () => {
  it('keeps package limits and company totals separate from wholesale prices and purchases', async () => {
    const backup = backupClient();
    expect(await listMsp360PackageEvidence(backup)).toEqual([
      { packageId: '1', enabled: true, configuredLimit: 1000, fundingStatus: 'unverified' },
      { packageId: '2', enabled: false, configuredLimit: 0, fundingStatus: 'unverified' },
    ]);
    const report = await readMsp360CompanyReport(backup, { companyName: 'Fixture A', userIds: new Set([UA]), month: '2026-12' });
    expect(report).toEqual({
      requestedMonth: '2026-12', reportedUsers: 1, currentBytes: 1_500_000_000, averageBytes: 1_200_000_000,
      restoredBytes: expect.any(Number), supplierCostStatus: 'unverified',
    });
  });

  it('reads users, storage accounts and every license row without contact fields', async () => {
    const backup = backupClient();
    const users = await listMarketplaceUsers(backup);
    expect(users.find(({ id }) => id === UA)).toEqual({
      id: UA,
      companyName: 'Fixture A',
      destinations: [
        { accountId: 'acc-b2', currentVolume: 1_100_000_000 },
        { accountId: 'acc-l', currentVolume: 0 },
      ],
    });
    expect(JSON.stringify(users)).not.toContain('@fixture.invalid');

    expect(await listStorageAccounts(backup)).toEqual([
      { accountId: 'acc-b2', storageType: 'BackblazeB2' },
      { accountId: 'acc-s3', storageType: 'AmazonS3' },
      { accountId: 'acc-az', storageType: 'Azure' },
      { accountId: 'acc-l', storageType: 'LocalFS' },
    ]);

    const licenses = await listLicenses(backup);
    expect(licenses).toHaveLength(45);
    expect(licenses[0]).toEqual({ id: 'l01', licenseType: 'FixtureSeat', isTaken: true, isTrial: false, dateExpired: null, userId: UA });
    expect(licenses[38]).toMatchObject({ isTaken: false, userId: null });
    expect(host.instance('msp360').requests.snapshot().requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/api/Licenses', status: 200 }),
    );
  });

  it('reads one user\'s monthly storage, keeping rows on unlisted accounts and missing sizes', async () => {
    const backup = backupClient();
    expect(await readBillingDetails(backup, UB, '2026-12')).toEqual({
      userId: UB,
      rows: [
        { accountId: 'acc-b2', sizeBackup: 999_999_999 },
        { accountId: 'acc-s3', sizeBackup: undefined },
      ],
    });
    expect((await readBillingDetails(backup, UA, '2026-12')).rows).toContainEqual(
      { accountId: 'acc-x', sizeBackup: 5_000_000_000 },
    );
    expect(await readBillingDetails(backup, UA, '2026-11')).toEqual({ userId: UA, rows: [] });
    expect(host.instance('msp360').requests.snapshot().requests.filter(
      (request) => 'path' in request && request.path === '/api/Billing/Details',
    )).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ method: 'PUT', status: 200 })));
  });
});
