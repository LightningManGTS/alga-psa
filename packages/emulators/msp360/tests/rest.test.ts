import { EmulatorHost } from '@alga-psa/emulator-host';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import msp360, { MSP360_FIXTURE_CREDENTIALS } from '../src';

const fleetPath = '/api/v1/computers/stat/host/latest';
const rmmHeaders = { Authorization: `Bearer ${MSP360_FIXTURE_CREDENTIALS.rmmToken}` };
const { backupUsername, backupPassword } = MSP360_FIXTURE_CREDENTIALS;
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

async function runControl(path: string, params = {}) {
  const result = await post(control, `/control/msp360/${path}`, params);
  expect(result.status).toBe(200);
  await result.json();
}

async function login() {
  const response = await post(vendor, '/api/Provider/Login', { UserName: backupUsername, Password: backupPassword });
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
    expect((await get('/api/Companies', { Token: MSP360_FIXTURE_CREDENTIALS.rmmToken })).status).toBe(401);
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
    expect((await get(`${fleetPath}?pageNumber=0`, rmmHeaders)).status).toBe(400);
    expect((await get('/api/Computers/0/0', headers)).status).toBe(400);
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
});

describe('MSP360 emulator seed controls and faults', () => {
  type Page = { items: { header?: { hid: string }; data: unknown[] }[]; total: number };
  const readPage = async (kind: string, query = '') => {
    const response = await get(`/api/v1/computers/stat/${kind}/latest${query}`, rmmHeaders);
    expect(response.status).toBe(200);
    return (await response.json()) as Page;
  };

  it('serves hdd, software and summary walks plus per-HID reads, omitting only null software', async () => {
    const disks = await readPage('hdd', '?pageSize=100');
    expect(disks.total).toBe(25);
    expect(disks.items.filter(({ data }) => data.length === 2)).toHaveLength(5);

    const software = await readPage('software', '?pageSize=100');
    expect(software.total).toBe(24);
    expect(software.items.find(({ header }) => header?.hid.includes('000000000002'))?.data).toEqual([]);
    expect(software.items.some(({ header }) => header?.hid.includes('000000000003'))).toBe(false);

    expect((await readPage('summary', '?pageSize=1')).items[0].data[0]).toMatchObject({ computerState: 'Online' });

    const single = await get('/api/v1/computers/{00000000-0000-4000-800A-000000000005}/stat/hdd/latest', rmmHeaders);
    expect(await single.json()).toMatchObject({ total: 1, items: [{ data: [{}, {}] }] });
    expect((await get('/api/v1/computers/unknown/stat/host/latest', rmmHeaders)).status).toBe(404);
  });

  it('adds the verified cross-platform joins to company B only when configured', async () => {
    const headers = { Token: await login() };
    const total = async () => (await (await get('/api/Computers/0/1', headers)).json()).Total;
    expect(await total()).toBe(21);
    await runControl('actions/configure', { backupPlatforms: 'all' });
    expect(await total()).toBe(23);
    const page = await (await get('/api/Computers/16/10', headers)).json();
    expect(page.Computers.slice(0, 2).map(({ CompanyName }: { CompanyName: string }) => CompanyName))
      .toEqual(['Fixture B', 'Fixture B']);
  });

  it('serves rate limits, drift, duplicates and malformed pages while armed, then recovers', async () => {
    await runControl('faults/rate-limit/arm', { remaining: 1, retryAfterSeconds: 7 });
    const limited = await get(`${fleetPath}?pageSize=1`, rmmHeaders);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('7');
    expect((await get(`${fleetPath}?pageSize=1`, rmmHeaders)).status).toBe(200);

    await runControl('faults/page-drift/arm', { by: 3 });
    expect((await readPage('host', '?pageNumber=1&pageSize=5')).total).toBe(25);
    expect((await readPage('host', '?pageNumber=2&pageSize=5')).total).toBe(28);
    await runControl('faults/page-drift/disarm');

    await runControl('faults/duplicate-hid/arm');
    const [first] = (await readPage('host', '?pageNumber=1&pageSize=5')).items;
    expect((await readPage('host', '?pageNumber=2&pageSize=5')).items[0]).toEqual(first);
    await runControl('faults/duplicate-hid/disarm');

    await runControl('faults/malformed-page/arm');
    expect((await readPage('host')).items).toBe('malformed');
    await runControl('faults/malformed-page/disarm');
    expect((await readPage('host', '?pageSize=1')).items).toHaveLength(1);
  });

  it('seeds, updates and removes devices through the controls', async () => {
    await runControl('seed/device', {
      hid: '{00000000-0000-4000-800A-0000000000FF}',
      info: { computerName: 'EXTRA', osName: 'Windows' },
    });
    expect((await readPage('host')).total).toBe(26);
    await runControl('actions/set-computer-state', { hid: '00000000-0000-4000-800a-0000000000ff', hostState: 2 });
    const extra = (await readPage('host', '?pageNumber=26&pageSize=1')).items[0] as unknown as { data: { computerState: number }[] };
    expect(extra.data[0].computerState).toBe(2);
    await runControl('actions/remove-device', { hid: '{00000000-0000-4000-800A-0000000000FF}' });
    expect((await readPage('host')).total).toBe(25);
  });
});
