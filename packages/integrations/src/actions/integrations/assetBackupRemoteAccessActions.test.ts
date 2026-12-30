import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const h = vi.hoisted(() => ({
  assets: [] as Row[],
  granted: new Set<string>(),
  recordAllowed: { read: true, update: true } as Record<string, boolean>,
  remoteAccessClosed: false,
  adapter: {
    refresh: vi.fn(),
    reboot: vi.fn(),
    remoteControlTypes: vi.fn(),
    remoteControlUrl: vi.fn(),
  },
  resolveActions: vi.fn(),
  rmmTypes: vi.fn(),
  rmmUrl: vi.fn(),
  reads: 0,
}));

vi.mock('@alga-psa/auth', () => ({
  getApiKeyUserOverride: () => undefined,
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action({ user_id: 'tech-1' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => h.granted.has(`${resource}:${action}`)),
}));

vi.mock('@alga-psa/db', () => {
  const knex = {};
  return {
    createTenantKnex: vi.fn(async () => ({ knex, tenant: 'tenant-1' })),
    withTransaction: vi.fn(async (conn: unknown, callback: (trx: unknown) => unknown) => callback(conn)),
    tenantDb: (_conn: unknown, tenant: string) => ({
      table: (table: string) => ({
        where: (filter: Row) => ({
          first: async (columns: string[]) => {
            h.reads += 1;
            const row = table === 'assets'
              ? h.assets.find((asset) => asset.tenant === tenant && asset.asset_id === filter.asset_id)
              : undefined;
            return row && Object.fromEntries(columns.map((column) => [column, row[column] ?? null]));
          },
        }),
      }),
    }),
  };
});

vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: vi.fn(async () => ({})),
  isAssetActionAllowed: vi.fn(async (_trx: unknown, _tenant: string, _context: unknown, _asset: unknown, action: string) =>
    h.recordAllowed[action]),
  isAssetOperationClosedForUser: vi.fn(async (_knex: unknown, _tenant: string, _user: unknown, operation: string) =>
    operation === 'remote_access' && h.remoteAccessClosed),
}));

vi.mock('../../lib/rmm/assetDeviceActions', () => ({ resolveRmmAssetDeviceActions: h.resolveActions }));
vi.mock('./assetRmmActions', () => ({ getAssetRemoteControlTypes: h.rmmTypes, getAssetRemoteControlUrl: h.rmmUrl }));

import { getAssetRemoteAccessTypes, getAssetRemoteAccessUrl } from './assetBackupRemoteAccessActions';

const asset = (assetId: string, overrides: Row = {}): Row => ({
  tenant: 'tenant-1', asset_id: assetId, client_id: 'client-1', name: assetId,
  rmm_provider: null, rmm_device_id: null, backup_provider: null, backup_device_id: null, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.reads = 0;
  h.granted = new Set(['asset:read', 'asset:update', 'rmm:execute_command']);
  h.recordAllowed = { read: true, update: true };
  h.remoteAccessClosed = false;
  h.assets = [
    asset('backup-only', { backup_provider: 'msp360', backup_device_id: 'hid-1' }),
    asset('rmm-and-backup', { rmm_provider: 'msp360', rmm_device_id: 'hid-2', backup_provider: 'msp360', backup_device_id: 'hid-2' }),
    asset('other-rmm', { rmm_provider: 'ninjaone', rmm_device_id: '42' }),
    asset('manual'),
  ];
  h.resolveActions.mockImplementation(async (provider: string) => (provider === 'msp360' ? h.adapter : null));
  h.adapter.remoteControlTypes.mockResolvedValue(['backup_console']);
  h.adapter.remoteControlUrl.mockResolvedValue('https://backup.example/computers/hid-1');
  h.rmmTypes.mockResolvedValue(['rmm-types']);
  h.rmmUrl.mockResolvedValue('https://rmm.example/session');
});

describe('asset remote access with a backup agent link', () => {
  it('hands every asset with an RMM link, or with no backup link, to the RMM actions', async () => {
    for (const assetId of ['rmm-and-backup', 'other-rmm', 'manual', 'missing']) {
      expect(await getAssetRemoteAccessTypes(assetId)).toEqual(['rmm-types']);
      expect(await getAssetRemoteAccessUrl(assetId, 'console')).toBe('https://rmm.example/session');
      expect(h.rmmTypes).toHaveBeenLastCalledWith(assetId);
      expect(h.rmmUrl).toHaveBeenLastCalledWith(assetId, 'console');
    }
    expect(h.resolveActions).not.toHaveBeenCalled();
  });

  it('keeps the primary RMM actions alongside Backup and routes each to its own device', async () => {
    h.assets.push(asset('mixed', {
      rmm_provider: 'ninjaone', rmm_device_id: '42', backup_provider: 'msp360', backup_device_id: 'hid-3',
    }));
    h.adapter.remoteControlTypes.mockResolvedValue(['console', 'backup_console']);
    h.adapter.remoteControlUrl.mockResolvedValue('https://backup.example/computers/hid-3');
    expect(await getAssetRemoteAccessTypes('mixed')).toEqual(['rmm-types', 'backup_console']);
    expect(await getAssetRemoteAccessUrl('mixed', 'console')).toBe('https://rmm.example/session');
    expect(await getAssetRemoteAccessUrl('mixed', 'backup_console')).toBe('https://backup.example/computers/hid-3');
    expect(h.adapter.remoteControlUrl).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'hid-3' }), 'backup_console');
    expect(h.rmmUrl).toHaveBeenCalledTimes(1);
    h.recordAllowed.update = false;
    await expect(getAssetRemoteAccessUrl('mixed', 'backup_console')).rejects.toThrow('Asset not found');
  });

  it('lists and opens the backup console of a backup-only asset through its provider adapter', async () => {
    expect(await getAssetRemoteAccessTypes('backup-only')).toEqual(['backup_console']);
    expect(await getAssetRemoteAccessUrl('backup-only', 'backup_console')).toBe('https://backup.example/computers/hid-1');
    expect(h.resolveActions).toHaveBeenCalledWith('msp360');
    const ref = { tenant: 'tenant-1', assetId: 'backup-only', deviceId: 'hid-1', assetName: 'backup-only' };
    expect(h.adapter.remoteControlTypes).toHaveBeenCalledWith(ref);
    expect(h.adapter.remoteControlUrl).toHaveBeenCalledWith({ ...ref, actorUserId: 'tech-1' }, 'backup_console');
    expect(h.rmmTypes).not.toHaveBeenCalled();
    expect(h.rmmUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['without asset:update', () => { h.granted.delete('asset:update'); }, 'Permission denied: Cannot update assets'],
    ['when seat authority closes remote access', () => { h.remoteAccessClosed = true; }, 'Permission denied: Cannot run remote or RMM actions on assets'],
    ['when the record decision hides the asset', () => { h.recordAllowed.read = false; }, 'Asset not found'],
    ['when the record decision narrows update away', () => { h.recordAllowed.update = false; }, 'Asset not found'],
    ['without rmm:execute_command', () => { h.granted.delete('rmm:execute_command'); }, 'Permission denied: Cannot execute RMM commands'],
    ['when no adapter serves the backup provider', () => { h.resolveActions.mockResolvedValue(null); }, 'Device actions are not available for this backup provider'],
  ])('offers nothing and refuses to open %s', async (_label, deny, message) => {
    deny();
    expect(await getAssetRemoteAccessTypes('backup-only')).toEqual([]);
    await expect(getAssetRemoteAccessUrl('backup-only', 'backup_console')).rejects.toThrow(message);
    expect(h.adapter.remoteControlTypes).not.toHaveBeenCalled();
    expect(h.adapter.remoteControlUrl).not.toHaveBeenCalled();
    expect(h.rmmTypes).not.toHaveBeenCalled();
    expect(h.rmmUrl).not.toHaveBeenCalled();
  });

  it('refuses a malformed type before reading the asset, and an unsafe URL from the adapter', async () => {
    await expect(getAssetRemoteAccessUrl('backup-only', 'javascript:alert(1)' as any)).rejects.toThrow('Invalid remote control type');
    expect(h.reads).toBe(0);

    h.adapter.remoteControlUrl.mockResolvedValue('javascript:alert(1)');
    expect(await getAssetRemoteAccessUrl('backup-only', 'backup_console')).toBeNull();
  });
});
