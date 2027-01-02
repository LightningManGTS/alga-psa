import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: {} as Record<string, unknown> }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({
    table: (table: string) => {
      const isNull: string[] = [];
      const query: any = {
        where: () => query,
        whereNull: (column: string) => { isNull.push(column); return query; },
        first: async () => {
          const row = h.rows[table] as Record<string, unknown> | undefined;
          return row && isNull.every((column) => row[column] == null) ? row : undefined;
        },
      };
      return query;
    },
  }),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTenantTierAccess: vi.fn() }));
vi.mock('../../../../lib/integrations/msp360/service', () => ({
  buildMsp360Client: vi.fn(), refreshMsp360Host: vi.fn(),
}));

import { msp360AssetDeviceActions as actions } from '../../../../lib/integrations/msp360/assetDeviceActions';
import { buildMsp360Client, refreshMsp360Host } from '../../../../lib/integrations/msp360/service';

const HID = '00000000-0000-4000-800a-000000000001';
const PUBLISHED = `{${HID.toUpperCase()}}`;
const ref = { tenant: 'tenant-a', assetId: 'asset-a', deviceId: HID, assetName: 'H01' };

function metadata(next: Record<string, unknown>) {
  (h.rows.tenant_external_entity_mappings as { metadata: Record<string, unknown> }).metadata = next;
}

beforeEach(() => {
  h.rows = {
    assets: { client_id: 'client-a' },
    tenant_external_entity_mappings: {
      external_realm_id: 'company-a', metadata: { vendorHid: PUBLISHED, isRmmAgent: true, isBackupAgent: true },
    },
    rmm_integrations: { integration_id: 'integration-1', is_active: true },
    rmm_organization_mappings: { client_id: 'client-a', auto_sync_assets: true },
  };
});

describe('MSP360 console links', () => {
  it('opens both consoles by the HID exactly as MSP360 published it', async () => {
    expect(await actions.remoteControlTypes!(ref)).toEqual(['console', 'backup_console']);
    expect(await actions.remoteControlUrl!(ref, 'console'))
      .toBe('https://mspbackups.com/AP/RMM/Computers/%7B00000000-0000-4000-800A-000000000001%7D?sidepanel=rmm&tab=general');
    expect(await actions.remoteControlUrl!(ref, 'backup_console'))
      .toBe('https://mspbackups.com/AP/Backup/Computers/%7B00000000-0000-4000-800A-000000000001%7D?sidepanel=backup&tab=backup-plans');
  });

  it('offers each console only for the agent sync detected', async () => {
    metadata({ vendorHid: PUBLISHED, isRmmAgent: false, isBackupAgent: true });
    expect(await actions.remoteControlTypes!(ref)).toEqual(['backup_console']);
    expect(await actions.remoteControlUrl!(ref, 'console')).toBeNull();
    metadata({ vendorHid: PUBLISHED, isRmmAgent: true, isBackupAgent: null });
    expect(await actions.remoteControlTypes!(ref)).toEqual(['console']);
    expect(await actions.remoteControlUrl!(ref, 'backup_console')).toBeNull();
  });

  it('offers nothing once the company maps to another client, stops syncing or the integration is off', async () => {
    h.rows.rmm_organization_mappings = { client_id: 'client-b', auto_sync_assets: true };
    expect(await actions.remoteControlTypes!(ref)).toEqual([]);
    h.rows.rmm_organization_mappings = { client_id: 'client-a', auto_sync_assets: false };
    expect(await actions.remoteControlUrl!(ref, 'backup_console')).toBeNull();
    h.rows.rmm_organization_mappings = { client_id: 'client-a', auto_sync_assets: true };
    h.rows.rmm_integrations = { integration_id: 'integration-1', is_active: false };
    expect(await actions.remoteControlUrl!(ref, 'console')).toBeNull();
  });

  it('offers nothing and refuses refresh once the computer mapping is unlinked', async () => {
    (h.rows.tenant_external_entity_mappings as Record<string, unknown>).deleted_at = '2027-01-01T00:00:00Z';
    expect(await actions.remoteControlTypes!(ref)).toEqual([]);
    expect(await actions.remoteControlUrl!(ref, 'console')).toBeNull();
    vi.mocked(buildMsp360Client).mockResolvedValue({ knex: {}, integration: { integration_id: 'integration-1' } } as never);
    await expect(actions.refresh(ref)).rejects.toThrow('Re-sync this MSP360 asset before refreshing it.');
    expect(refreshMsp360Host).not.toHaveBeenCalled();
  });

  it('offers nothing without the published HID of the same computer', async () => {
    metadata({ isRmmAgent: true, isBackupAgent: true });
    expect(await actions.remoteControlTypes!(ref)).toEqual([]);
    metadata({ vendorHid: '00000000-0000-4000-800a-000000000002', isRmmAgent: true, isBackupAgent: true });
    expect(await actions.remoteControlUrl!(ref, 'backup_console')).toBeNull();
  });

  it('refuses types it does not publish', async () => {
    expect(await actions.remoteControlUrl!(ref, 'rdp')).toBeNull();
    expect(await actions.remoteControlUrl!(ref, 'toString')).toBeNull();
  });
});
