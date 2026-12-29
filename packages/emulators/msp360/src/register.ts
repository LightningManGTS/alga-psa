import { ControlError } from '@alga-psa/emulator-host';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { z } from 'zod';
import type { Msp360EmulatorCore } from './core';

function known<T>(value: T | undefined, hid: string): T {
  if (value === undefined) throw new ControlError(404, `Unknown device ${hid}.`);
  return value;
}

export function register(reg: ControlRegistry, core: Msp360EmulatorCore): void {
  reg.action({
    name: 'configure',
    description: 'Select the Backup authorization header (Token or Bearer) and whether the Backup computer listing stays Windows-only or also carries the two verified cross-platform joins.',
    params: z.object({
      backupAuthHeader: z.enum(['Token', 'Bearer']).optional(),
      backupPlatforms: z.enum(['windows', 'all']).optional(),
    }),
    run: ({ backupAuthHeader, backupPlatforms }) => {
      if (backupAuthHeader) core.backupAuthHeader = backupAuthHeader;
      if (backupPlatforms) core.backupPlatforms = backupPlatforms;
      return { backupAuthHeader: core.backupAuthHeader, backupPlatforms: core.backupPlatforms };
    },
  });

  reg.action({
    name: 'revoke-tokens',
    description: 'Revoke exchanged Backup tokens without changing the configured RMM bearer.',
    params: z.object({}),
    run: () => ({ revoked: core.revokeTokens() }),
  });

  reg.action({
    name: 'set-computer-state',
    description: 'Set a device\'s numeric host computerState and the string summary state. The enum meanings are unverified; the emulator assigns none.',
    params: z.object({
      hid: z.string().min(1),
      hostState: z.number().int().min(0).max(3),
      summaryState: z.string().min(1).optional(),
    }),
    run: ({ hid, hostState, summaryState }) => {
      const device = known(core.findDevice(hid), hid);
      core.updateDevice(hid, {
        info: { computerState: hostState },
        summary: { ...device.summary, computerState: summaryState ?? device.summary.computerState },
      });
      return { hid: device.hid, hostState, summaryState: device.summary.computerState };
    },
  });

  reg.action({
    name: 'update-device',
    description: 'Patch a device: host `info` fields, `statTime`, `companyId`, `backupListing`, `disks`, `software` (null omits the device from the software walk) or `summary`.',
    params: z.object({ hid: z.string().min(1), patch: z.record(z.string(), z.unknown()) }),
    run: ({ hid, patch }) => {
      known(core.findDevice(hid), hid);
      return { device: core.updateDevice(hid, patch as Parameters<Msp360EmulatorCore['updateDevice']>[1]) };
    },
  });

  reg.action({
    name: 'remove-device',
    description: 'Drop a device from every listing; Alga must leave an existing asset alone rather than delete it.',
    params: z.object({ hid: z.string().min(1) }),
    run: ({ hid }) => ({ removed: core.removeDevice(hid) }),
  });

  reg.seeder({
    name: 'device',
    description: 'Add a device by hid with host `info` (computerName and osName required) and optional companyId, backupListing, disks, software and summary.',
    params: z.object({
      hid: z.string().min(1),
      info: z.record(z.string(), z.unknown()).and(z.object({ computerName: z.string(), osName: z.string() })),
      companyId: z.string().nullable().optional(),
      backupListing: z.enum(['windows', 'extended', 'none']).optional(),
      disks: z.array(z.unknown()).optional(),
      software: z.array(z.unknown()).nullable().optional(),
      summary: z.record(z.string(), z.unknown()).optional(),
    }),
    run: (input) => {
      try {
        return { device: core.seedDevice(input as unknown as Parameters<Msp360EmulatorCore['seedDevice']>[0]) };
      } catch (error) {
        throw new ControlError(409, error instanceof Error ? error.message : 'Unable to seed the device.');
      }
    },
  });

  reg.fault({
    name: 'hid-shape-mismatch',
    description: 'Serve the published flat rows without the assumed HID envelope on every stat route.',
    params: z.object({}),
    arm: () => { core.faults.flatShape = true; },
    disarm: () => { core.faults.flatShape = false; },
  });

  reg.fault({
    name: 'rate-limit',
    description: 'Answer the next N API requests on either host with 429 and a Retry-After header.',
    params: z.object({
      remaining: z.number().int().positive().default(1),
      retryAfterSeconds: z.number().int().min(0).max(3600).default(1),
    }),
    arm: ({ remaining, retryAfterSeconds }) => {
      core.faults.rateLimit = { remaining: remaining ?? 1, retryAfterSeconds: retryAfterSeconds ?? 1 };
    },
    disarm: () => { core.faults.rateLimit = null; },
  });

  reg.fault({
    name: 'page-drift',
    description: 'Inflate `total` from the second page onwards so a walk cannot prove it read everything.',
    params: z.object({ by: z.number().int().min(1).max(10_000).default(1) }),
    arm: ({ by }) => { core.faults.pageDrift = by ?? 1; },
    disarm: () => { core.faults.pageDrift = 0; },
  });

  reg.fault({
    name: 'duplicate-hid',
    description: 'Repeat the first row of every fleet page after the first so a walk sees one HID twice.',
    params: z.object({}),
    arm: () => { core.faults.duplicateHid = true; },
    disarm: () => { core.faults.duplicateHid = false; },
  });

  reg.fault({
    name: 'malformed-page',
    description: 'Serve fleet `items` and Backup `Computers` as a string instead of an array.',
    params: z.object({}),
    arm: () => { core.faults.malformedPage = true; },
    disarm: () => { core.faults.malformedPage = false; },
  });

  reg.fault({
    name: 'slow-response',
    description: 'Delay every API response by N milliseconds to exercise the request timeout.',
    params: z.object({ ms: z.number().int().min(0).max(120_000).default(1000) }),
    arm: ({ ms }) => { core.faults.slowMs = ms ?? 1000; },
    disarm: () => { core.faults.slowMs = 0; },
  });

  reg.stateView({
    name: 'devices',
    description: 'Seeded devices with company attribution and the Backup listing they appear in.',
    get: () => core.devices.map(({ hid, info, companyId, backupListing, statTime, software }) => ({
      hid, computerName: info.computerName, osName: info.osName, companyId, backupListing, statTime,
      softwareRows: software === null ? null : software.length,
    })),
  });
  reg.stateView({
    name: 'config',
    description: 'Backup header mode, listing platforms and armed faults.',
    get: () => ({ backupAuthHeader: core.backupAuthHeader, backupPlatforms: core.backupPlatforms, faults: core.faults }),
  });
}
