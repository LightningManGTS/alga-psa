import { EmulatorHost } from '@alga-psa/emulator-host';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import msp360, { MSP360_DEFAULT_CREDENTIALS, MSP360_SEED_USER_IDS, SEED_AGED_STAT_TIME, SEED_STAT_TIME, seedHid } from '../src';

const fleetPath = '/api/v1/computers/stat/host/latest';
const rmmHeaders = { Authorization: `Bearer ${MSP360_DEFAULT_CREDENTIALS.rmmToken}` };
const { backupUsername, backupPassword } = MSP360_DEFAULT_CREDENTIALS;
let host: EmulatorHost;
let vendor: string;
let control: string;

function get(path: string, headers: HeadersInit = {}) {
  return fetch(`${vendor}${path}`, { headers });
}

function post(origin: string, path: string, body: object) {
  return fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function runControl(path: string, params = {}, status = 200) {
  const response = await post(control, `/control/msp360/${path}`, params);
  expect(response.status).toBe(status);
  return (await response.json()).result;
}

async function readState(view: string) {
  return (await (await fetch(`${control}/control/msp360/state/${view}`)).json()).result;
}

async function login(UserName: string = backupUsername, Password: string = backupPassword) {
  const response = await post(vendor, '/api/Provider/Login', { UserName, Password });
  expect(response.status).toBe(200);
  const body: { access_token: string } = await response.json();
  return body.access_token;
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msp360], controlPort: 0, ports: { msp360: 0 } });
  const { controlPort, ports } = await host.start();
  vendor = `http://127.0.0.1:${ports.msp360}`;
  control = `http://127.0.0.1:${controlPort}`;
});

afterAll(async () => {
  await host.stop();
});

beforeEach(async () => {
  host.clock.resetOffset();
  await runControl('reset');
});

describe('MSP360 emulator on a shared origin', () => {
  it('requires independent credentials and accepts only the configured Backup header', async () => {
    const invalidLogin = await post(vendor, '/api/Provider/Login', { UserName: backupUsername, Password: 'wrong' });
    expect(invalidLogin.status).toBe(401);
    const token = await login();
    const bearer = { Authorization: `Bearer ${token}` };

    expect((await get(fleetPath)).status).toBe(401);
    expect((await get(fleetPath, bearer)).status).toBe(401);
    expect((await get(fleetPath, rmmHeaders)).status).toBe(200);
    expect((await get('/api/Companies', rmmHeaders)).status).toBe(401);
    expect((await get('/api/Companies', { Token: token })).status).toBe(401);
    expect((await get('/api/Companies', bearer)).status).toBe(200);

    await runControl('actions/configure', { backupAuthHeader: 'Token' });
    expect((await get('/api/Companies', bearer)).status).toBe(401);
    expect((await get('/api/Companies', { ...bearer, Token: token })).status).toBe(401);
    expect((await get('/api/Companies', { Token: token })).status).toBe(200);

    await runControl('actions/revoke-tokens');
    expect((await get('/api/Companies', { Token: token })).status).toBe(401);
    const freshToken = await login();
    host.clock.advance('1h');
    expect((await get('/api/Companies', { Token: freshToken })).status).toBe(401);
    expect((await get(fleetPath, rmmHeaders)).status).toBe(200);
  });

  it('walks the mixed RMM fleet and a Backup listing of every computer', async () => {
    type Report = { header: { hid: string }; data: { osName: string }[] };
    type Computer = {
      ComputerHID: string;
      ComputerName: string;
      ComputerDisplayName: string;
      CompanyId: string | null;
      CompanyName: string | null;
      OSTypeString: string;
      HasBackupApp: boolean;
      Apps: { ApplicationId: string; Version: string; Online: boolean }[];
    };
    const fleet: Report[] = [];
    for (let pageNumber = 1; pageNumber <= 6; pageNumber += 1) {
      const response = await get(`${fleetPath}?pageNumber=${pageNumber}&pageSize=5`, rmmHeaders);
      expect(response.status).toBe(200);
      const page: { items: Report[] } = await response.json();
      expect(page).toMatchObject({ total: 25, pageNumber, pageSize: 5 });
      expect(page.items).toHaveLength(pageNumber === 6 ? 0 : 5);
      fleet.push(...page.items);
    }

    const headers = { Authorization: `Bearer ${await login()}` };
    const response = await get('/api/Companies', headers);
    expect(response.status).toBe(200);
    const companies: { Id: string; Name: string }[] = await response.json();
    expect(companies.map(({ Name }) => Name)).toEqual(['Fixture A', 'Fixture B', 'Fixture C', 'Fixture D']);
    expect(new Set(companies.map(({ Id }) => Id)).size).toBe(4);
    const computers: Computer[] = [];
    for (let offset = 0; offset <= 25; offset += 5) {
      const response = await get(`/api/Computers/${offset}/5`, headers);
      expect(response.status).toBe(200);
      const page: { Computers: Computer[]; Count: number } = await response.json();
      expect(page.Count).toBe(25);
      expect(page.Computers).toHaveLength(offset < 25 ? 5 : 0);
      computers.push(...page.Computers);
    }

    const windows = fleet
      .filter(({ data }) => data[0].osName.startsWith('Windows'))
      .map(({ header }) => header.hid);
    expect(fleet.filter(({ data }) => data[0].osName === 'macOS')).toHaveLength(2);
    expect(fleet.filter(({ data }) => data[0].osName === 'Linux')).toHaveLength(2);
    expect(fleet.filter(({ header }) => header.hid.startsWith('{'))).toHaveLength(windows.length);
    expect(computers.map(({ ComputerHID }) => ComputerHID)).toEqual(fleet.map(({ header }) => header.hid));
    expect(computers[0]).toMatchObject({ ComputerName: 'H01', ComputerDisplayName: 'H01' });
    expect(companies.map(({ Id }) => computers.filter(({ CompanyId }) => CompanyId === Id).length))
      .toEqual([10, 8, 3, 2]);
    expect(computers.filter(({ CompanyId }) => CompanyId !== null).every(({ CompanyId, CompanyName }) =>
      companies.find(({ Id }) => Id === CompanyId)?.Name === CompanyName)).toBe(true);
    expect(computers.filter(({ CompanyId, CompanyName }) => CompanyId === null && CompanyName === null)
      .map(({ ComputerHID }) => ComputerHID)).toEqual([seedHid(24), seedHid(25)]);
    expect(computers.map(({ OSTypeString }) => OSTypeString).filter((os) => os !== 'windows'))
      .toEqual(['apple', 'linux', 'apple', 'linux']);
    expect(computers.filter(({ HasBackupApp }) => HasBackupApp).map(({ ComputerHID }) => ComputerHID))
      .toEqual([1, 2, 11, 19, 22].map((number) => `{${seedHid(number).toUpperCase()}}`));
    expect(computers.every(({ HasBackupApp, Apps }) =>
      HasBackupApp === Apps.some(({ ApplicationId }) => ApplicationId === 'backup'))).toBe(true);
    expect(computers[0].Apps).toEqual([
      { ApplicationId: 'backup', Version: expect.any(String), Online: true },
      { ApplicationId: 'rmm', Version: expect.any(String), Online: true },
    ]);
    const invalidPage = await get(`${fleetPath}?pageNumber=0`, rmmHeaders);
    expect(invalidPage.status).toBe(400);
    expect(await invalidPage.json()).toMatchObject({ status: 400, title: 'Bad Request' });
    const invalidOffset = await get('/api/Computers/0/0', headers);
    expect(invalidOffset.status).toBe(400);
    expect(await invalidOffset.json()).toHaveProperty('message');
  });

  it('drops the synthetic HID envelope under the fault and restores seed and auth state on reset', async () => {
    const url = `${fleetPath}?pageSize=1`;
    const readHost = async () => (await (await get(url, rmmHeaders)).json()).items[0];
    const baseline = await readHost();
    const oldToken = await login();
    await runControl('actions/configure', { backupAuthHeader: 'Token' });
    await runControl('faults/hid-shape-mismatch/arm');
    const flat = await readHost();
    expect(flat).toEqual(expect.objectContaining({ computerName: 'H01' }));
    expect(flat).not.toHaveProperty('header');
    expect(flat).not.toHaveProperty('hid');
    const flatDisk = (await (await get('/api/v1/computers/stat/hdd/latest?pageSize=1', rmmHeaders)).json()).items[0];
    expect(flatDisk).toHaveProperty('driveLetters');
    expect(flatDisk).not.toHaveProperty('header');

    await runControl('reset');
    expect(host.instance('msp360').requests.snapshot().requests).toEqual([]);
    expect(await readHost()).toEqual(baseline);
    const freshToken = await login();
    expect((await get('/api/Companies', { Authorization: `Bearer ${oldToken}` })).status).toBe(401);
    expect((await get('/api/Companies', { Authorization: `Bearer ${freshToken}` })).status).toBe(200);
  });

  it('separates paid, assigned, spare and trial licenses without changing the fleet', async () => {
    type License = { ID: string; IsTrial: boolean; IsTaken: boolean; UserID: string };
    const headers = { Authorization: `Bearer ${await login()}` };
    const read = async (query = ''): Promise<License[]> => {
      const response = await get(`/api/Licenses${query}`, headers);
      expect(response.status).toBe(200);
      return response.json();
    };
    const all = await read();
    const assigned = all.filter((row) => row.IsTaken && !row.IsTrial);
    const available = await read('?isAvailable=true');
    expect(await read('?isAvailable=false')).toEqual(all);
    expect(new Set(all.map(({ ID }) => ID)).size).toBe(45);
    expect(assigned.filter(({ UserID }) => UserID === MSP360_SEED_USER_IDS.UA)).toHaveLength(20);
    expect(assigned.filter(({ UserID }) => UserID === MSP360_SEED_USER_IDS.UB)).toHaveLength(16);
    expect(all.filter(({ IsTrial }) => IsTrial)).toHaveLength(5);
    expect(available.map(({ ID }) => ID)).toEqual(['L37', 'L38', 'L39', 'L40']);
    expect(available.every(({ IsTrial, IsTaken, UserID }) => !IsTrial && !IsTaken && !UserID)).toBe(true);
    expect((await get('/api/Licenses?isAvailable=invalid', headers)).status).toBe(400);
    const fleet = await get(`${fleetPath}?pageSize=1`, rmmHeaders);
    expect(await fleet.json()).toMatchObject({ total: 25, items: [{ header: { computerName: 'H01' } }] });
  });

  it('serves storage by account type and month-keyed billing details without changing state', async () => {
    const { UA, UA2, UB, UC } = MSP360_SEED_USER_IDS;
    const headers = { Authorization: `Bearer ${await login()}` };
    const put = async (path: string, body: object, status = 200) => {
      const response = await fetch(`${vendor}${path}`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(status);
      return response.json();
    };

    const users: Array<{ ID: string; Company: string; SpaceUsed: number; DestinationList: Array<{ AccountID: string; CurrentVolume: number }> }> =
      await (await get('/api/Users', headers)).json();
    expect(users.map(({ ID, Company, SpaceUsed }) => [ID, Company, SpaceUsed])).toEqual([
      [UA, 'Fixture A', 1_100_000_000],
      [UA2, 'Fixture A', 400_000_000],
      [UB, 'Fixture B', 2_000_000_001],
      [UC, 'Fixture C', 3_000_000_000],
    ]);
    const accounts: Array<{ AccountID: string; StorageType: string }> = await (await get('/api/Accounts', headers)).json();
    expect(accounts.map(({ AccountID, StorageType }) => `${AccountID}:${StorageType}`))
      .toEqual(['ACC-B2:BackblazeB2', 'ACC-S3:AmazonS3', 'ACC-AZ:Azure', 'ACC-L:LocalFS']);
    expect(await (await get('/api/Packages', headers)).json()).toHaveLength(2);

    const december = await put('/api/Billing/Details', { UserID: UB, Date: '2026-12-01T00:00:00' });
    expect(december).toMatchObject({ UserID: UB, TotalBackupBytes: 999_999_999 });
    expect(december.UserDetailList).toEqual([
      expect.objectContaining({ AccountID: 'ACC-B2', SizeBackup: 999_999_999 }),
      expect.not.objectContaining({ SizeBackup: expect.anything() }),
    ]);
    expect((await put('/api/Billing/Details', { UserID: UA2, Date: '2026-12-01T00:00:00' })).UserDetailList).toEqual([]);
    expect((await put('/api/Billing/Details', { UserID: UA, Date: '2026-11-01T00:00:00' })).UserDetailList).toEqual([]);
    await put('/api/Billing/Details', { UserID: UA, Date: 'December' }, 400);
    await put('/api/Billing/Details', { Date: '2026-12-01T00:00:00' }, 400);
    await put('/api/Billing/Details', { UserID: '00000000-0000-4000-800c-000000000099' }, 404);

    const report = await put('/api/Billing', { CompanyName: 'Fixture A', Date: '2026-12-01T00:00:00' });
    expect(report).toMatchObject({ CurrentSpaceUsed: 1_500_000_000, AverageSpaceUsed: 1_200_000_000 });
    expect(report.StatisticBilling.map(({ UserId }: { UserId: string }) => UserId)).toEqual([UA]);

    await runControl('actions/set-user-destinations', {
      userId: UA2,
      destinations: [{ ID: 'dest-ua2-az', CurrentVolume: 7, AccountID: 'ACC-AZ' }],
    });
    host.clock.advance('400d');
    const currentMonth = host.clock.now().toISOString().slice(0, 7);
    await runControl('actions/set-billing-details', {
      userId: UA2,
      month: currentMonth,
      rows: [{ AccountID: 'ACC-B2', SizeBackup: 5 }],
    });
    await runControl('actions/set-storage-accounts', { accounts: [{ AccountID: 'ACC-B2', StorageType: 'BackblazeB2' }] });
    const storage = await readState('storage');
    expect(storage).toMatchObject({ detailMonths: ['2026-12', currentMonth], accounts: [{ accountId: 'ACC-B2' }] });
    expect(storage.users[1]).toEqual({ id: UA2, company: 'Fixture A', destinations: [{ accountId: 'ACC-AZ', bytes: 7 }] });
    headers.Authorization = `Bearer ${await login()}`;
    expect((await put('/api/Billing/Details', { UserID: UA2 })).TotalBackupBytes).toBe(5);

    await runControl('reset');
    expect((await readState('storage')).detailMonths).toEqual(['2026-12']);
  });

  it('rotates credentials, caps fleet pages and expires the RMM bearer', async () => {
    const configured = await runControl('actions/configure', {
      maxPageSize: 10,
      rmmToken: 'rotated-rmm-token',
      rmmTokenLifetimeSeconds: 60,
      backupUsername: 'rotated-user',
      backupPassword: 'rotated-password',
    });
    expect(configured).toMatchObject({ maxPageSize: 10, backupUsername: 'rotated-user', rmmTokenLifetimeSeconds: 60 });
    expect(configured.rmmTokenExpiresAt).toEqual(expect.any(String));
    expect(JSON.stringify(configured)).not.toContain('rotated-rmm-token');
    expect(JSON.stringify(configured)).not.toContain('rotated-password');

    expect((await get(fleetPath, rmmHeaders)).status).toBe(401);
    const rotated = { Authorization: 'Bearer rotated-rmm-token' };
    const sizes: number[] = [];
    for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1) {
      const page = await (await get(`${fleetPath}?pageNumber=${pageNumber}&pageSize=100`, rotated)).json();
      expect(page).toMatchObject({ total: 25, pageNumber, pageSize: 10 });
      sizes.push(page.items.length);
    }
    expect(sizes).toEqual([10, 10, 5]);

    host.clock.advance('61s');
    const expired = await get(fleetPath, rotated);
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ status: 401, title: 'Unauthorized' });
    await runControl('actions/configure', { rmmTokenLifetimeSeconds: null });
    expect((await get(fleetPath, rotated)).status).toBe(200);

    expect((await post(vendor, '/api/Provider/Login', { UserName: backupUsername, Password: backupPassword })).status).toBe(401);
    await login('rotated-user', 'rotated-password');
  });
});

describe('MSP360 emulator seed controls and faults', () => {
  type Page = { items: { time?: string; header?: { hid: string; computerName: string }; data: unknown[] }[]; total: number };
  const readPage = async (kind: string, query = '') => {
    const response = await get(`/api/v1/computers/stat/${kind}/latest${query}`, rmmHeaders);
    expect(response.status).toBe(200);
    return (await response.json()) as Page;
  };
  type Summary = {
    computerState: string | null;
    pendingReboot: boolean | null;
    alerts: { alertId: string; isLiveAlert: boolean }[];
    smart: { state: string | null };
  };
  const readSummary = async (hostNumber: number) => {
    const [item] = (await readPage('summary', `?pageNumber=${hostNumber}&pageSize=1`)).items;
    return { time: item.time as string, summary: item.data[0] as Summary };
  };

  it('serves hdd, software and summary walks plus per-HID reads, omitting only null software', async () => {
    const disks = await readPage('hdd', '?pageSize=100');
    expect(disks.total).toBe(25);
    expect(disks.items.filter(({ data }) => data.length === 2).map(({ header }) => header?.computerName))
      .toEqual(['H01', 'H05', 'H10', 'H15', 'H20', 'H25']);

    const software = await readPage('software', '?pageSize=100');
    expect(software.total).toBe(24);
    expect(software.items.find(({ header }) => header?.hid.includes('000000000002'))?.data).toEqual([]);
    expect(software.items.some(({ header }) => header?.hid.includes('000000000003'))).toBe(false);
    const legacy = software.items.find(({ header }) => header?.computerName === 'H05')?.data;
    expect(legacy).toMatchObject([{ dataDeleted: false }, { dataDeleted: true }]);

    expect((await readPage('summary', '?pageSize=1')).items[0].data[0]).toMatchObject({ computerState: 'Online' });
    const [h01] = (await readPage('host', '?pageSize=1')).items;
    expect(h01.data[0]).toMatchObject({ totalPhysicalMemory: '17179869184', updatesInfo: { availableUpdatesCount: 3 } });

    const single = await get('/api/v1/computers/{00000000-0000-4000-800A-000000000005}/stat/hdd/latest', rmmHeaders);
    expect(await single.json()).toMatchObject({ aggregations: [], total: 1, data: [{ data: [{}, {}] }] });
    const unpublished = await get('/api/v1/computers/{00000000-0000-4000-800A-000000000003}/stat/software/latest', rmmHeaders);
    expect(await unpublished.json()).toEqual({ aggregations: [], data: [], total: 0 });
    for (const hid of ['unknown', seedHid(5)]) {
      const unknown = await get(`/api/v1/computers/${hid}/stat/host/latest`, rmmHeaders);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ status: 404, title: 'Not Found' });
    }
  });

  it('orders by HID only on request, rotates the default order under unstable-order, and clamps oversized pages', async () => {
    const hids = async (query: string) => (await readPage('host', query)).items.map(({ header }) => header?.hid);
    const sorted = await hids('?pageSize=100&orderBy=hid');
    expect(sorted).toEqual([...sorted].sort());
    expect(await hids('?pageSize=100&orderBy=header.hid')).toEqual(sorted);
    expect((await get(`${fleetPath}?orderBy=time`, rmmHeaders)).status).toBe(500);

    await runControl('faults/unstable-order/arm');
    const walked = [...await hids('?pageNumber=1&pageSize=5'), ...await hids('?pageNumber=2&pageSize=5')];
    expect(new Set(walked).size).toBeLessThan(10);
    expect([...await hids('?pageNumber=1&pageSize=5&orderBy=hid'), ...await hids('?pageNumber=2&pageSize=5&orderBy=hid')])
      .toEqual(sorted.slice(0, 10));
    await runControl('faults/unstable-order/disarm');

    expect(await readPage('host', '?pageSize=200')).toMatchObject({ pageSize: 200 });
    expect(await readPage('host', '?pageSize=201')).toMatchObject({ pageSize: 50 });
  });

  it('seeds offline, pending-reboot, alert, SMART and unknown states on mapped hosts only', async () => {
    const { items } = await readPage('summary', '?pageSize=100');
    const names = (match: (summary: Summary) => boolean) =>
      items.filter(({ data }) => match(data[0] as Summary)).map(({ header }) => header?.computerName);
    const summaryOf = (name: string) => items.find(({ header }) => header?.computerName === name)?.data[0] as Summary;

    expect(names(({ computerState }) => computerState === 'Offline')).toEqual(['H07', 'H13']);
    expect(items.filter(({ time }) => time === SEED_AGED_STAT_TIME).map(({ header }) => header?.computerName))
      .toEqual(['H07', 'H13']);
    expect(items.filter(({ time }) => time !== SEED_AGED_STAT_TIME).every(({ time }) => time === SEED_STAT_TIME)).toBe(true);
    expect(names(({ pendingReboot }) => pendingReboot === true)).toEqual(['H06', 'H12']);
    expect(names(({ alerts }) => alerts.some(({ isLiveAlert }) => isLiveAlert))).toEqual(['H08', 'H14']);
    expect(summaryOf('H08').alerts.map(({ isLiveAlert }) => isLiveAlert)).toEqual([true, true]);
    expect(summaryOf('H14').alerts.map(({ isLiveAlert }) => isLiveAlert)).toEqual([true, false]);
    expect(names(({ smart }) => smart.state === 'Critical')).toEqual(['H09']);
    expect(summaryOf('H16')).toMatchObject({ computerState: null, pendingReboot: null });

    const hosts: { computerName: string; hostState: number }[] = await readState('hosts');
    expect(hosts.filter(({ hostState }) => hostState === 0).map(({ computerName }) => computerName)).toEqual(['H07', 'H13']);
  });

  it('narrows the Backup listing to Windows computers with a company when configured or under the fault', async () => {
    const headers = { Authorization: `Bearer ${await login()}` };
    const total = async () => (await (await get('/api/Computers/0/1', headers)).json()).Count;
    expect(await total()).toBe(25);
    const page = await (await get('/api/Computers/16/2', headers)).json();
    expect(page.Computers.map(({ CompanyName, OSTypeString }: { CompanyName: string; OSTypeString: string }) =>
      [CompanyName, OSTypeString])).toEqual([['Fixture B', 'apple'], ['Fixture B', 'linux']]);
    await runControl('actions/configure', { backupPlatforms: 'windows' });
    expect(await total()).toBe(21);
    await runControl('actions/configure', { backupPlatforms: 'all' });
    await runControl('faults/backup-listing-windows-only/arm');
    expect(await total()).toBe(21);
    await runControl('faults/backup-listing-windows-only/disarm');
    expect(await total()).toBe(25);
  });

  it('serves rate limits, drift, duplicates and malformed pages on both surfaces while armed, then recovers', async () => {
    const headers = { Authorization: `Bearer ${await login()}` };
    const backupPage = async (offset: number) => (await get(`/api/Computers/${offset}/5`, headers)).json();
    await runControl('faults/rate-limit/arm', { remaining: 1, retryAfterSeconds: 7 });
    const limited = await get(`${fleetPath}?pageSize=1`, rmmHeaders);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('7');
    expect(await limited.json()).toMatchObject({ status: 429 });
    expect((await get(`${fleetPath}?pageSize=1`, rmmHeaders)).status).toBe(200);

    await runControl('faults/total-drift/arm', { by: 3 });
    expect((await readPage('host', '?pageNumber=1&pageSize=5')).total).toBe(25);
    expect((await readPage('host', '?pageNumber=2&pageSize=5')).total).toBe(28);
    expect((await backupPage(0)).Count).toBe(25);
    expect((await backupPage(5)).Count).toBe(28);
    await runControl('faults/total-drift/disarm');

    await runControl('faults/duplicate-ids/arm');
    const [first] = (await readPage('host', '?pageNumber=1&pageSize=5')).items;
    expect((await readPage('host', '?pageNumber=2&pageSize=5')).items[0]).toEqual(first);
    expect((await backupPage(5)).Computers[0]).toEqual((await backupPage(0)).Computers[0]);
    await runControl('faults/duplicate-ids/disarm');

    await runControl('faults/malformed-page/arm');
    expect((await readPage('host')).items).toBe('malformed');
    expect((await backupPage(0)).Computers).toBe('malformed');
    await runControl('faults/malformed-page/disarm');
    expect((await readPage('host', '?pageSize=1')).items).toHaveLength(1);
  });

  it('fails single operations with the surface error body and slows only the selected stat kinds', async () => {
    const headers = { Authorization: `Bearer ${await login()}` };
    await runControl('faults/operation-fault/arm', {
      operation: 'GET /api/Computers/:offset/:count', status: 503, message: 'Listing unavailable', retryAfterSeconds: 5,
    });
    const failed = await get('/api/Computers/0/5', headers);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('retry-after')).toBe('5');
    expect(await failed.json()).toEqual({ message: 'Listing unavailable' });
    expect((await get('/api/Computers/0/5', headers)).status).toBe(200);

    await runControl('faults/operation-fault/arm', { operation: 'GET /api/v1/computers/stat/*', remaining: 2 });
    const statFailure = await get(fleetPath, rmmHeaders);
    expect(statFailure.status).toBe(500);
    expect(await statFailure.json()).toMatchObject({ status: 500, detail: 'Internal Server Error' });
    expect((await get('/api/Companies', headers)).status).toBe(200);
    expect((await get('/api/v1/computers/stat/summary/latest', rmmHeaders)).status).toBe(500);
    expect((await get(fleetPath, rmmHeaders)).status).toBe(200);

    await runControl('faults/slow-stat/arm', { ms: 1000, kinds: ['software'] });
    const timed = async (path: string) => {
      const started = performance.now();
      expect((await get(path, rmmHeaders)).status).toBe(200);
      return performance.now() - started;
    };
    expect(await timed('/api/v1/computers/stat/software/latest')).toBeGreaterThanOrEqual(950);
    expect(await timed(fleetPath)).toBeLessThan(900);
    await runControl('faults/slow-stat/disarm');
    expect((await readState('faults')).slowStat).toBeNull();
  });

  it('seeds, renames and removes companies while detached hosts stay listed without a company', async () => {
    const headers = { Authorization: `Bearer ${await login()}` };
    const listing = async () => (await (await get('/api/Computers/0/100', headers)).json()) as {
      Computers: { ComputerHID: string; CompanyId: string | null; CompanyName: string | null }[];
      Count: number;
    };
    const seeded = await runControl('seed/company', { name: 'Fixture A' });
    expect(seeded.companies[0]).toMatchObject({ Id: '00000000-0000-4000-8000-000000000101', Name: 'Fixture A' });
    const companies: { Name: string }[] = await (await get('/api/Companies', headers)).json();
    expect(companies.filter(({ Name }) => Name === 'Fixture A')).toHaveLength(2);

    await runControl('actions/rename-company', { companyId: '00000000-0000-4000-8000-000000000002', name: 'Fixture B Renamed' });
    expect((await listing()).Computers.find(({ ComputerHID }) => ComputerHID === `{${seedHid(11).toUpperCase()}}`)?.CompanyName)
      .toBe('Fixture B Renamed');

    const removed = await runControl('actions/remove-company', { companyId: '00000000-0000-4000-8000-000000000004' });
    expect(removed.detached).toEqual([seedHid(22), seedHid(23)]);
    const afterRemoval = await listing();
    expect(afterRemoval.Count).toBe(25);
    expect(afterRemoval.Computers.filter(({ CompanyId, CompanyName }) => CompanyId === null && CompanyName === null))
      .toHaveLength(4);
    expect((await readPage('host', '?pageSize=1')).total).toBe(25);
    await runControl('actions/rename-company', { companyId: '00000000-0000-4000-8000-000000000004', name: 'Gone' }, 404);
  });

  it('stamps a new hourly sample for state changes but not for injected alerts or software', async () => {
    const hid = seedHid(1);
    const near = (time: string, minutesAgo = 0) =>
      Math.abs(Date.parse(time) - (host.clock.now().getTime() - minutesAgo * 60_000)) < 5_000;
    const baseline = await readSummary(1);
    expect(baseline.time).toBe(SEED_STAT_TIME);

    const { alert } = await runControl('seed/alert', { hid, title: 'Injected' });
    expect(alert).toMatchObject({ alertId: 'algasim-alert-1', isLiveAlert: true, endUtcTime: null });
    await runControl('seed/software', { hid, rows: [{ name: 'Injected App' }] });
    const withAlert = await readSummary(1);
    expect(withAlert.time).toBe(SEED_STAT_TIME);
    expect(withAlert.summary.alerts.map(({ alertId }) => alertId)).toEqual(['algasim-alert-1']);

    host.clock.advance('1h');
    await runControl('actions/host-offline', { hid, sampleMinutesAgo: 30 });
    const offline = await readSummary(1);
    expect(offline.summary.computerState).toBe('Offline');
    expect(near(offline.time, 30)).toBe(true);
    expect((await readPage('host', '?pageSize=1')).items[0].data[0]).toMatchObject({ computerState: 0 });

    await runControl('actions/set-pending-reboot', { hid });
    await runControl('actions/set-smart-state', { hid, state: 'Critical' });
    await runControl('actions/set-patch-state', { hid, availableUpdatesCount: 7 });
    const changed = await readSummary(1);
    expect(changed.summary).toMatchObject({ pendingReboot: true, smart: { state: 'Critical' } });
    expect(near(changed.time)).toBe(true);
    expect((await readPage('host', '?pageSize=1')).items[0].data[0])
      .toMatchObject({ updatesInfo: { updateServiceFound: true, availableUpdatesCount: 7 } });

    await runControl('actions/host-online', { hid });
    await runControl('actions/update-host', { hid, patch: { summary: { alerts: [] }, statTime: SEED_STAT_TIME } });
    const restored = await readSummary(1);
    expect(restored).toMatchObject({ time: SEED_STAT_TIME, summary: { computerState: 'Online', alerts: [] } });
    await runControl('actions/update-host', { hid, patch: { serialNumber: 'misplaced' } }, 400);
  });

  it('seeds, generates and removes computers through the controls', async () => {
    await runControl('seed/computer', {
      hid: '{00000000-0000-4000-800A-0000000000FF}',
      info: { computerName: 'EXTRA', osName: 'Windows' },
      companyId: '00000000-0000-4000-8000-000000000001',
      apps: ['rmm', 'backup', 'ra'],
    });
    expect((await readPage('host')).total).toBe(26);
    const headers = { Authorization: `Bearer ${await login()}` };
    const extraRow = await (await get('/api/Computers/25/1', headers)).json();
    expect(extraRow.Count).toBe(26);
    expect(extraRow.Computers[0]).toMatchObject({
      ComputerHID: '{00000000-0000-4000-800A-0000000000FF}',
      OSTypeString: 'windows',
      HasBackupApp: true,
      Apps: [{ ApplicationId: 'rmm' }, { ApplicationId: 'backup' }, { ApplicationId: 'ra' }],
    });
    await runControl('actions/host-offline', { hid: '00000000-0000-4000-800a-0000000000ff' });
    const extra = (await readPage('host', '?pageNumber=26&pageSize=1')).items[0];
    expect(extra.data[0]).toMatchObject({ computerName: 'EXTRA', computerState: 0 });
    await runControl('actions/remove-host', { hid: '{00000000-0000-4000-800A-0000000000FF}' });
    expect((await readPage('host')).total).toBe(25);
    await runControl('actions/remove-host', { hid: '00000000-0000-4000-800a-0000000000ff' }, 404);

    const generated = await runControl('seed/computer', {
      count: 3, info: { computerName: 'BULK', osName: 'macOS' }, companyId: '00000000-0000-4000-8000-000000000002',
    });
    expect(generated.hids).toEqual([1, 2, 3].map((n) => `00000000-0000-4000-800b-00000000000${n}`));
    expect((await readPage('host')).total).toBe(28);
    expect((await (await get('/api/Computers/0/1', headers)).json()).Count).toBe(28);
    await runControl('actions/configure', { backupPlatforms: 'windows' });
    expect((await (await get('/api/Computers/0/1', headers)).json()).Count).toBe(21);
    await runControl('seed/computer', { hid: seedHid(1), info: { computerName: 'DUP', osName: 'Windows' } }, 409);
  });
});
