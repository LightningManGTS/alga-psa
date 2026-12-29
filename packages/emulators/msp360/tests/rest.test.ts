import { EmulatorHost } from '@alga-psa/emulator-host';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import msp360, { MSP360_DEFAULT_CREDENTIALS, SEED_AGED_STAT_TIME, SEED_STAT_TIME, seedHid } from '../src';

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
    expect((await get('/api/Companies', { Token: MSP360_DEFAULT_CREDENTIALS.rmmToken })).status).toBe(401);
    expect((await get('/api/Companies', bearer)).status).toBe(401);
    expect((await get('/api/Companies', { Token: token })).status).toBe(200);

    await runControl('actions/configure', { backupAuthHeader: 'Bearer' });
    expect((await get('/api/Companies', { Token: token })).status).toBe(401);
    expect((await get('/api/Companies', { ...bearer, Token: token })).status).toBe(401);
    expect((await get('/api/Companies', bearer)).status).toBe(200);

    await runControl('actions/revoke-tokens');
    expect((await get('/api/Companies', bearer)).status).toBe(401);
    const freshToken = await login();
    host.clock.advance('1h');
    expect((await get('/api/Companies', { Authorization: `Bearer ${freshToken}` })).status).toBe(401);
    expect((await get(fleetPath, rmmHeaders)).status).toBe(200);
  });

  it('walks the mixed RMM fleet independently of the Windows-only Backup list', async () => {
    type Report = { header: { hid: string }; data: { osName: string }[] };
    type Computer = { ComputerHID: string; CompanyName: string };
    const fleet: Report[] = [];
    for (let pageNumber = 1; pageNumber <= 6; pageNumber += 1) {
      const response = await get(`${fleetPath}?pageNumber=${pageNumber}&pageSize=5`, rmmHeaders);
      expect(response.status).toBe(200);
      const page: { items: Report[] } = await response.json();
      expect(page).toMatchObject({ total: 25, pageNumber, pageSize: 5 });
      expect(page.items).toHaveLength(pageNumber === 6 ? 0 : 5);
      fleet.push(...page.items);
    }

    const headers = { Token: await login() };
    const response = await get('/api/Companies', headers);
    expect(response.status).toBe(200);
    const companies: { Id: string; Name: string }[] = await response.json();
    expect(companies.map(({ Name }) => Name)).toEqual(['Fixture A', 'Fixture B', 'Fixture C', 'Fixture D']);
    expect(new Set(companies.map(({ Id }) => Id)).size).toBe(4);
    const computers: Computer[] = [];
    for (let offset = 0; offset <= 25; offset += 5) {
      const response = await get(`/api/Computers/${offset}/5`, headers);
      expect(response.status).toBe(200);
      const page: { Computers: Computer[]; Total: number } = await response.json();
      expect(page.Total).toBe(21);
      expect(page.Computers).toHaveLength(offset < 20 ? 5 : offset === 20 ? 1 : 0);
      computers.push(...page.Computers);
    }

    const windows = fleet
      .filter(({ data }) => data[0].osName.startsWith('Windows'))
      .map(({ header }) => header.hid.slice(1, -1).toLowerCase());
    expect(fleet.filter(({ data }) => data[0].osName === 'macOS')).toHaveLength(2);
    expect(fleet.filter(({ data }) => data[0].osName === 'Linux')).toHaveLength(2);
    expect(new Set(computers.map(({ ComputerHID }) => ComputerHID)).size).toBe(21);
    expect(computers.map(({ ComputerHID }) => ComputerHID)).toEqual(windows);
    expect(companies.map(({ Name }) => computers.filter(({ CompanyName }) => CompanyName === Name).length))
      .toEqual([10, 6, 3, 2]);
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
    await runControl('actions/configure', { backupAuthHeader: 'Bearer' });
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
    expect((await get('/api/Companies', { Token: oldToken })).status).toBe(401);
    expect((await get('/api/Companies', { Token: freshToken })).status).toBe(200);
  });

  it('separates paid, assigned, spare and trial licenses without changing the fleet', async () => {
    type License = { ID: string; IsTrial: boolean; IsTaken: boolean; UserID: string };
    const headers = { Token: await login() };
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
    expect(assigned.filter(({ UserID }) => UserID === 'fixture-user-a')).toHaveLength(20);
    expect(assigned.filter(({ UserID }) => UserID === 'fixture-user-b')).toHaveLength(16);
    expect(all.filter(({ IsTrial }) => IsTrial)).toHaveLength(5);
    expect(available.map(({ ID }) => ID)).toEqual(['L37', 'L38', 'L39', 'L40']);
    expect(available.every(({ IsTrial, IsTaken, UserID }) => !IsTrial && !IsTaken && !UserID)).toBe(true);
    expect((await get('/api/Licenses?isAvailable=invalid', headers)).status).toBe(400);
    const fleet = await get(`${fleetPath}?pageSize=1`, rmmHeaders);
    expect(await fleet.json()).toMatchObject({ total: 25, items: [{ header: { computerName: 'H01' } }] });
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
    expect(await single.json()).toMatchObject({ total: 1, items: [{ data: [{}, {}] }] });
    const unknown = await get('/api/v1/computers/unknown/stat/host/latest', rmmHeaders);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ status: 404, title: 'Not Found' });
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

  it('adds the cross-platform joins only when configured and drops them again under the fault', async () => {
    const headers = { Token: await login() };
    const total = async () => (await (await get('/api/Computers/0/1', headers)).json()).Total;
    expect(await total()).toBe(21);
    await runControl('actions/configure', { backupPlatforms: 'all' });
    expect(await total()).toBe(23);
    const page = await (await get('/api/Computers/16/10', headers)).json();
    expect(page.Computers.slice(0, 2).map(({ CompanyName }: { CompanyName: string }) => CompanyName))
      .toEqual(['Fixture B', 'Fixture B']);
    await runControl('faults/backup-listing-windows-only/arm');
    expect(await total()).toBe(21);
    await runControl('faults/backup-listing-windows-only/disarm');
    expect(await total()).toBe(23);
  });

  it('serves rate limits, drift, duplicates and malformed pages on both surfaces while armed, then recovers', async () => {
    const headers = { Token: await login() };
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
    expect((await backupPage(0)).Total).toBe(21);
    expect((await backupPage(5)).Total).toBe(24);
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
    const headers = { Token: await login() };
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

  it('seeds, renames and removes companies while detached hosts stay in the fleet', async () => {
    const headers = { Token: await login() };
    const listing = async () => (await (await get('/api/Computers/0/100', headers)).json()) as {
      Computers: { ComputerHID: string; CompanyName: string }[];
      Total: number;
    };
    const seeded = await runControl('seed/company', { name: 'Fixture A' });
    expect(seeded.companies[0]).toMatchObject({ Id: '00000000-0000-4000-8000-000000000101', Name: 'Fixture A' });
    const companies: { Name: string }[] = await (await get('/api/Companies', headers)).json();
    expect(companies.filter(({ Name }) => Name === 'Fixture A')).toHaveLength(2);

    await runControl('actions/rename-company', { companyId: '00000000-0000-4000-8000-000000000002', name: 'Fixture B Renamed' });
    expect((await listing()).Computers.find(({ ComputerHID }) => ComputerHID === seedHid(11))?.CompanyName)
      .toBe('Fixture B Renamed');

    const removed = await runControl('actions/remove-company', { companyId: '00000000-0000-4000-8000-000000000004' });
    expect(removed.detached).toEqual([seedHid(22), seedHid(23)]);
    expect((await listing()).Total).toBe(19);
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
    });
    expect((await readPage('host')).total).toBe(26);
    const headers = { Token: await login() };
    expect((await (await get('/api/Computers/0/1', headers)).json()).Total).toBe(22);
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
    expect((await (await get('/api/Computers/0/1', headers)).json()).Total).toBe(21);
    await runControl('actions/configure', { backupPlatforms: 'all' });
    expect((await (await get('/api/Computers/0/1', headers)).json()).Total).toBe(26);
    await runControl('seed/computer', { hid: seedHid(1), info: { computerName: 'DUP', osName: 'Windows' } }, 409);
  });
});
