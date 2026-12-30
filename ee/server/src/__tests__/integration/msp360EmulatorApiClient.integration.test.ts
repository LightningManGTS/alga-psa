import { EmulatorHost } from '@alga-psa/emulator-host';
import msp360, { MSP360_DEFAULT_CREDENTIALS } from '@alga-psa/emulator-msp360';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Msp360BackupApiClient } from '../../lib/integrations/msp360/backupApiClient';
import { Msp360RmmApiClient } from '../../lib/integrations/msp360/rmmApiClient';
import { Msp360Throttle } from '../../lib/integrations/msp360/transport';

const { rmmToken, backupUsername, backupPassword } = MSP360_DEFAULT_CREDENTIALS;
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

function requests() {
  return host.instance('msp360').requests.snapshot().requests;
}

function loginCalls() {
  return requests().filter((request) => 'path' in request && request.path === '/api/Provider/Login');
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msp360], controlPort: 0, ports: { msp360: 0 } });
  const started = await host.start();
  control = `http://127.0.0.1:${started.controlPort}`;
  vendor = `http://127.0.0.1:${started.ports.msp360}`;
});

afterAll(async () => { await host.stop(); });

beforeEach(async () => {
  vi.stubEnv('MSP360_RMM_API_BASE_URL', vendor);
  vi.stubEnv('MSP360_BACKUP_API_BASE_URL', vendor);
  await callControl('reset');
});

afterEach(() => { vi.unstubAllEnvs(); });

describe('MSP360 Enterprise API probes against the emulator', () => {
  it.each(['Token', 'Bearer'] as const)('uses the separate RMM bearer and Backup %s credentials', async (authHeader) => {
    await callControl('actions/configure', { backupAuthHeader: authHeader });
    const throttle = new Msp360Throttle(120);
    const rmm = new Msp360RmmApiClient({ loadRmmToken: async () => rmmToken, throttle });
    const backup = new Msp360BackupApiClient({
      username: backupUsername, password: backupPassword, authHeader, throttle,
    });

    await rmm.probe();
    expect(await backup.listCompanies()).toEqual(['A', 'B', 'C', 'D'].map((suffix, index) => ({
      id: `00000000-0000-4000-8000-00000000000${index + 1}`,
      name: `Fixture ${suffix}`,
    })));
    await callControl('faults/hid-shape-mismatch/arm');
    await rmm.probe();
    expect(requests()).toMatchObject([
      { method: 'GET', path: '/api/v1/computers/stat/host/latest', status: 200 },
      { method: 'POST', path: '/api/Provider/Login', status: 200 },
      { method: 'GET', path: '/api/Companies', status: 200 },
      { method: 'GET', path: '/api/v1/computers/stat/host/latest', status: 200 },
    ]);
  });

  it('reloads the stored RMM bearer once on 401 and never logs in to Backup for it', async () => {
    const loadRmmToken = vi.fn(async (): Promise<string> => rmmToken).mockResolvedValueOnce('old-rmm-token');
    const rmm = new Msp360RmmApiClient({ loadRmmToken, throttle: new Msp360Throttle(120) });
    await rmm.probe();
    expect(loadRmmToken).toHaveBeenCalledTimes(2);
    expect(requests()).toMatchObject([
      { path: '/api/v1/computers/stat/host/latest', status: 401 },
      { path: '/api/v1/computers/stat/host/latest', status: 200 },
    ]);
  });

  it('coalesces Backup logins and reuses a new session after revocation', async () => {
    const backup = new Msp360BackupApiClient({
      username: backupUsername, password: backupPassword, authHeader: 'Bearer', throttle: new Msp360Throttle(120),
    });
    const [first, second] = await Promise.all([backup.listCompanies(), backup.listCompanies()]);
    expect(first).toHaveLength(4);
    expect(second).toEqual(first);
    expect(loginCalls()).toHaveLength(1);

    await callControl('actions/revoke-tokens');
    expect(await backup.listCompanies()).toEqual(first);
    expect(loginCalls()).toHaveLength(2);
    expect(requests().slice(-3)).toMatchObject([
      { path: '/api/Companies', status: 401 },
      { path: '/api/Provider/Login', status: 200 },
      { path: '/api/Companies', status: 200 },
    ]);
  });

  it('walks every stat kind and the Backup computer listing across capped pages', async () => {
    await callControl('actions/configure', { maxPageSize: 3 });
    const throttle = new Msp360Throttle(120);
    const rmm = new Msp360RmmApiClient({ loadRmmToken: async () => rmmToken, throttle });
    const backup = new Msp360BackupApiClient({
      username: backupUsername, password: backupPassword, authHeader: 'Bearer', throttle,
    });

    const [hosts, disks, software, summaries, computers] = await Promise.all([
      rmm.listHostStats(),
      rmm.listDiskStats(),
      rmm.listSoftwareStats(),
      rmm.listSummaryStats(),
      backup.listComputers(),
    ]);
    expect(hosts).toHaveLength(25);
    expect(disks).toHaveLength(25);
    expect(software).toHaveLength(24);
    expect(summaries).toHaveLength(25);
    expect(new Set(hosts.map(({ hid }) => hid)).size).toBe(25);
    expect(hosts.find(({ hid }) => hid === computers[0].hid)?.data[0]).toMatchObject({ computerName: 'H01' });
    expect(computers).toHaveLength(25);
    expect(computers[0]).toMatchObject({
      hid: '00000000-0000-4000-800a-000000000001',
      vendorHid: '{00000000-0000-4000-800A-000000000001}',
      name: 'H01',
      companyId: '00000000-0000-4000-8000-000000000001',
      companyName: 'Fixture A',
      os: 'windows',
      backupInstalled: true,
      applications: ['backup', 'rmm'],
    });
    expect(computers.filter(({ companyId, companyName }) => companyId === null && companyName === null)
      .map(({ vendorHid, os, backupInstalled }) => ({ vendorHid, os, backupInstalled }))).toEqual([
      { vendorHid: '00000000-0000-4000-800a-000000000024', os: 'apple', backupInstalled: false },
      { vendorHid: '00000000-0000-4000-800a-000000000025', os: 'linux', backupInstalled: false },
    ]);
    expect(requests().filter((request) =>
      'path' in request && request.path === '/api/v1/computers/stat/host/latest')).toHaveLength(9);
    expect(requests().filter((request) =>
      'path' in request && request.path.startsWith('/api/Computers/'))).toHaveLength(1);

    expect(await rmm.getStatForHid('host', computers[0].vendorHid)).toMatchObject({
      hid: computers[0].hid,
      data: [{ computerName: 'H01' }],
    });
  });

  it('reads a complete HID-ordered fleet while the default order moves between pages', async () => {
    await callControl('actions/configure', { maxPageSize: 3 });
    await callControl('faults/unstable-order/arm');
    const rmm = new Msp360RmmApiClient({ loadRmmToken: async () => rmmToken, throttle: new Msp360Throttle(120) });
    const hosts = await rmm.listHostStats();
    expect(new Set(hosts.map(({ hid }) => hid)).size).toBe(25);
  });

  it.each(['total-drift', 'duplicate-ids'] as const)('rejects a fleet that keeps moving under %s', async (fault) => {
    await callControl('actions/configure', { maxPageSize: 3 });
    await callControl(`faults/${fault}/arm`, fault === 'total-drift' ? { by: 1 } : {});
    const rmm = new Msp360RmmApiClient({ loadRmmToken: async () => rmmToken, throttle: new Msp360Throttle(120) });
    await expect(rmm.listHostStats()).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(requests().filter((request) =>
      'path' in request && request.path === '/api/v1/computers/stat/host/latest')).toHaveLength(6);
  });

  it('rejects flat fleet rows without a verifiable HID and malformed Backup pages', async () => {
    await callControl('faults/hid-shape-mismatch/arm');
    const rmm = new Msp360RmmApiClient({ loadRmmToken: async () => rmmToken, throttle: new Msp360Throttle(120) });
    await expect(rmm.listHostStats()).rejects.toThrow('HID envelope');

    await callControl('faults/malformed-page/arm');
    const backup = new Msp360BackupApiClient({
      username: backupUsername, password: backupPassword, authHeader: 'Bearer', throttle: new Msp360Throttle(120),
    });
    await expect(backup.listComputers()).rejects.toMatchObject({ kind: 'invalid-response' });
  });
});
