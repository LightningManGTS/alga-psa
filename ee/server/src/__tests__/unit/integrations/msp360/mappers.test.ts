import { describe, expect, it } from 'vitest';
import { resolveMsp360CompanyAttribution } from '../../../../lib/integrations/msp360/companyResolution';
import type { Msp360BackupComputer } from '../../../../lib/integrations/msp360/backupApiClient';
import { mapMsp360DiskUsage, mapMsp360Host, mapMsp360Software } from '../../../../lib/integrations/msp360/mappers';
import type { Msp360StatReport } from '../../../../lib/integrations/msp360/rmmApiClient';
import type { Msp360VerifiedVocabulary } from '../../../../lib/integrations/msp360/vocabulary';

const vocabulary: Msp360VerifiedVocabulary = {
  hostState: { online: 1, offline: 0 },
  summaryState: { online: 'Online', offline: 'Offline' },
  smartState: { healthy: 'Ok', critical: 'Critical' },
  statTime: 'last-seen',
  memoryUnit: 'bytes',
  diskUnit: 'bytes',
  diskUsagePercent: 'used',
};

const report = (data: Record<string, unknown>[], overrides: Partial<Msp360StatReport> = {}): Msp360StatReport => ({
  id: 1,
  time: '2026-12-01T00:00:00.000Z',
  hid: '00000000-0000-4000-800a-000000000001',
  data,
  ...overrides,
});

describe('MSP360 company attribution', () => {
  const computer = (hid: string, companyName: string | null): Msp360BackupComputer => ({
    hid,
    vendorHid: hid,
    name: null,
    companyId: null,
    companyName,
    os: null,
    lastActivity: null,
    remoteManagementAvailable: null,
    backupInstalled: null,
    applications: [],
  });
  const computers: Msp360BackupComputer[] = [
    computer('00000000-0000-4000-800a-000000000001', 'Fixture A'),
    computer('00000000-0000-4000-800a-000000000002', 'Missing Co'),
    computer('00000000-0000-4000-800a-000000000003', 'Duplicate Co'),
  ];

  it('resolves only exact unique names and keeps missing or ambiguous names unresolved', () => {
    const resolved = resolveMsp360CompanyAttribution([
      { id: '00000000-0000-4000-8000-000000000001', name: 'Fixture A' },
      { id: '00000000-0000-4000-8000-000000000002', name: 'Duplicate Co' },
      { id: '00000000-0000-4000-8000-000000000003', name: 'Duplicate Co' },
    ], computers);

    expect(resolved.get(computers[0].hid)).toEqual({
      status: 'resolved', companyId: '00000000-0000-4000-8000-000000000001', companyName: 'Fixture A', reason: 'unique_name',
    });
    expect(resolved.get(computers[1].hid)).toMatchObject({ status: 'unmatched', companyId: null });
    expect(resolved.get(computers[2].hid)).toMatchObject({ status: 'ambiguous', companyId: null });
  });

  it('marks conflicting duplicate HID membership as unresolved', () => {
    const rows = [
      computers[0],
      { ...computers[0], companyName: 'Other Company' },
    ];
    const resolved = resolveMsp360CompanyAttribution(
      [{ id: '00000000-0000-4000-8000-000000000001', name: 'Fixture A' }],
      rows,
    );
    expect(resolved.get(computers[0].hid)).toMatchObject({ status: 'conflicting', companyId: null });
  });
});

describe('MSP360 asset mappers', () => {
  it('keeps undocumented states unknown by default and maps only injected verified vocabulary', () => {
    const host = report([{
      computerName: 'H01',
      osName: 'Linux',
      osType: 'Linux',
      computerState: 0,
      totalPhysicalMemory: '34359738368',
      serialNumber: 'SERIAL-01',
      cpuName: 'Intel(R) Xeon(R) Silver 4210',
      network: { ip4Address: '10.0.0.1', macAddress: '02:00:00:00:00:01' },
      updatesInfo: { availableUpdatesCount: 3 },
    }]);

    expect(mapMsp360Host(host, { integrationId: 'integration' })).toMatchObject({
      provider: 'msp360',
      externalDeviceId: host.hid,
      assetType: 'unknown',
      agentStatus: 'unknown',
      lifecycleState: 'active',
    });
    expect(mapMsp360Host(host, {
      integrationId: 'integration',
      vocabulary,
      includePatchCounts: true,
    })).toMatchObject({
      agentStatus: 'offline',
      lifecycleState: 'offline',
      lastSeenAt: '2026-12-01T00:00:00.000Z',
      serialNumber: 'SERIAL-01',
      extension: {
        ramGb: 32,
        pendingPatches: 3,
        lanIp: '10.0.0.1',
        cpuModel: 'Intel(R) Xeon(R) Silver 4210',
        systemInfo: { computerState: 0, macAddress: '02:00:00:00:00:01' },
      },
    });
  });

  it('maps disk bytes only under verified units and skips deleted or nameless software', () => {
    const disks = report([{
      deviceId: 'disk-1',
      driveLetters: [{
        letterName: 'C:',
        totalSpace: 1024 ** 3 * 100,
        freeSpace: 1024 ** 3 * 25,
        availableFreeSpace: 1024 ** 3 * 20,
        currentPercent: 75,
      }],
    }]);
    expect(mapMsp360DiskUsage(disks)).toBeUndefined();
    expect(mapMsp360DiskUsage(disks, vocabulary)).toEqual([{
      name: 'C:', total_gb: 100, free_gb: 25, utilization_percent: 75,
    }]);

    expect(mapMsp360Software(report([
      { name: 'Chrome', vendor: 'Google', version: '1', availableVersion: '2' },
      { name: 'Removed', dataDeleted: true },
      { vendor: 'No Name' },
    ]))).toEqual([{ name: 'Chrome', vendor: 'Google', version: '1', availableVersion: '2' }]);
  });
});
