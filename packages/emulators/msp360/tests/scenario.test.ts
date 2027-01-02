import { fileURLToPath } from 'node:url';
import { EmulatorHost, loadScenarioFile } from '@alga-psa/emulator-host';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import msp360 from '../src';

const scenario = loadScenarioFile(
  fileURLToPath(new URL('../../suite/scenarios/msp360-host-lifecycle.yaml', import.meta.url)),
);
const SCENARIO_HID_PREFIX = '36000000-';
const HOUR_MS = 3_600_000;
let host: EmulatorHost;
let control: string;

async function controlJson(path: string, init?: RequestInit) {
  const response = await fetch(`${control}${path}`, init);
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: any }).result;
}

/**
 * The virtual clock is wall time plus the scenario's offset, so a sample the
 * scenario stamps reads as whole hours after the run started.
 */
async function runLifecycle() {
  const startedAt = host.clock.now().getTime();
  await controlJson(`/control/scenarios/${scenario.name}/run`, { method: 'POST' });
  const hosts = (await controlJson('/control/msp360/state/hosts')) as Array<{ hid: string; statTime: string }>;
  return {
    config: await controlJson('/control/msp360/state/config'),
    companies: await controlJson('/control/msp360/state/companies'),
    hosts: hosts.map((row) => row.hid.startsWith(SCENARIO_HID_PREFIX)
      ? { ...row, statTime: `+${Math.round((Date.parse(row.statTime) - startedAt) / HOUR_MS)}h` }
      : row),
  };
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msp360], controlPort: 0, ports: { msp360: 0 }, scenarios: [scenario] });
  const { controlPort } = await host.start();
  control = `http://127.0.0.1:${controlPort}`;
});

afterAll(async () => {
  await host.stop();
});

describe('msp360-host-lifecycle on an isolated host', () => {
  it('reaches the same final state when repeated after a reset', async () => {
    const first = await runLifecycle();
    await controlJson('/control/msp360/reset', { method: 'POST' });
    const second = await runLifecycle();

    expect(second).toEqual(first);
    // State changes stamp a new sample; the software and alert seeders do not.
    expect(first.hosts
      .filter(({ hid }) => hid.startsWith(SCENARIO_HID_PREFIX))
      .map(({ computerName, statTime }: any) => [computerName, statTime])).toEqual([
      ['HATTER-WS01', '+27h'],
      ['MARCH-SRV02', '+27h'],
      ['DORMOUSE-MAC', '+0h'],
      ['GLASS-WS01', '+0h'],
    ]);
  });

  it('makes every control the scenario and the RMM tests drive discoverable', async () => {
    const catalog = await controlJson('/control/catalog');
    expect(catalog.emulators.map(({ id }: { id: string }) => id)).toEqual(['msp360']);
    const [entry] = catalog.emulators;
    const names = (kind: string) => entry[kind].map(({ name }: { name: string }) => name);

    expect(names('actions')).toEqual(expect.arrayContaining([
      'configure', 'revoke-tokens', 'rename-company', 'remove-company', 'host-offline', 'host-online',
      'set-pending-reboot', 'set-smart-state', 'set-patch-state', 'update-host', 'remove-host',
    ]));
    expect(names('seeders')).toEqual(expect.arrayContaining(['company', 'computer', 'software', 'alert']));
    expect(names('faults')).toEqual(expect.arrayContaining([
      'rate-limit', 'operation-fault', 'slow-stat', 'total-drift', 'duplicate-ids', 'unstable-order', 'malformed-page',
      'backup-listing-windows-only', 'hid-shape-mismatch',
    ]));
    expect(names('stateViews')).toEqual(expect.arrayContaining(['config', 'companies', 'hosts', 'faults']));
  });
});
