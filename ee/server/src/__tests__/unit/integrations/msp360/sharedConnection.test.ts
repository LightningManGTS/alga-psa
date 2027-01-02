import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TIER_FEATURES } from '@alga-psa/types';

const h = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  failOn: null as null | { name: string; value: 'any' | 'null' },
  writes: [] as Array<[string, string | null]>,
  locks: [] as unknown[],
  rmm: { provider: 'msp360', integration_id: 'integration-1', is_active: false } as Record<string, unknown>,
  marketplace: { provider_key: 'msp360', connection_id: 'connection-1', status: 'disabled' } as Record<string, unknown>,
}));

vi.mock('@alga-psa/db', () => {
  const rowsFor = (table: string): Record<string, unknown>[] => ({
    rmm_integrations: [h.rmm],
    marketplace_connections: [h.marketplace],
  }[table] ?? []);
  const trx: any = { raw: vi.fn(async (...args: unknown[]) => { h.locks.push(args); }) };
  const knex: any = { transaction: (work: (trx: unknown) => unknown) => work(trx) };
  return {
    createTenantKnex: async () => ({ knex }),
    tenantDb: (_conn: unknown, _tenant: string) => ({
      table: (table: string) => {
        const equal: Record<string, unknown>[] = [];
        const notEqual: Record<string, unknown>[] = [];
        const matches = () => rowsFor(table).filter(row =>
          equal.every(filter => Object.entries(filter).every(([key, value]) => row[key] === value)) &&
          notEqual.every(filter => Object.entries(filter).every(([key, value]) => row[key] !== value)));
        const query: any = {
          where: (filter: Record<string, unknown>) => { equal.push(filter); return query; },
          whereNot: (filter: Record<string, unknown>) => { notEqual.push(filter); return query; },
          first: async () => matches()[0],
          update: async (patch: Record<string, unknown>) => {
            const rows = matches();
            for (const row of rows) Object.assign(row, patch);
            return rows.length;
          },
        };
        return query;
      },
    }),
  };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: async (_tenant: string, name: string) => h.secrets.get(name) ?? null,
    setTenantSecret: async (_tenant: string, name: string, value: string | null) => {
      if (h.failOn?.name === name && (h.failOn.value === 'any' || value === null)) throw new Error('secret store unavailable');
      h.writes.push([name, value]);
      if (value === null) h.secrets.delete(name);
      else h.secrets.set(name, value);
    },
  }),
}));

import {
  MSP360_BACKUP_PASSWORD_SECRET, MSP360_BACKUP_USERNAME_SECRET, MSP360_CONNECTION_VERSION_SECRET,
  MSP360_REQUESTS_PER_MINUTE_SECRET, MSP360_RMM_TOKEN_SECRET,
} from '../../../../lib/integrations/msp360/contracts';
import {
  MSP360_CONNECTION_CONSUMERS, type Msp360ConnectionConsumerDefinition,
} from '../../../../lib/integrations/msp360/connectionConsumers';
import {
  getMsp360ConnectionStatus, releaseMsp360Connection, saveMsp360Connection,
} from '../../../../lib/integrations/msp360/credentials';

const RMM_TOKEN = 'synthetic.rmm.token-value';
const stored = () => Object.fromEntries(h.secrets);
const turnRmmOff = async () => { h.rmm.is_active = false; };

beforeEach(() => {
  h.secrets = new Map([
    [MSP360_RMM_TOKEN_SECRET, RMM_TOKEN],
    [MSP360_BACKUP_USERNAME_SECRET, 'synthetic-user'],
    [MSP360_BACKUP_PASSWORD_SECRET, 'synthetic-password'],
    [MSP360_CONNECTION_VERSION_SECRET, 'version-1'],
  ]);
  h.failOn = null;
  h.writes = [];
  h.locks = [];
  h.rmm.is_active = true;
  h.marketplace.status = 'disabled';
});

describe('shared MSP360 connection', () => {
  it('reports which registered integrations are on without returning credential values', async () => {
    h.marketplace.status = 'pending_setup';
    const status = await getMsp360ConnectionStatus('tenant-a');
    expect(status.consumers).toEqual({ rmm: true, marketplace: true });
    expect(status).toMatchObject({ hasRmmToken: true, hasBackupUsername: true, hasBackupPassword: true });
    expect(JSON.stringify(status)).not.toContain('synthetic-password');
  });

  it('lets an integration page change only the credentials that integration uses', async () => {
    await expect(saveMsp360Connection('tenant-a', 'marketplace', { rmmToken: 'another.rmm.token' }))
      .rejects.toThrow('does not use the MSP360 RMM API token');
    expect(h.writes).toEqual([]);

    const { credentialsChanged } = await saveMsp360Connection('tenant-a', 'marketplace', {
      backupPassword: 'rotated-password',
    });
    expect(credentialsChanged).toBe(true);
    expect(stored()[MSP360_BACKUP_PASSWORD_SECRET]).toBe('rotated-password');
    expect(stored()[MSP360_CONNECTION_VERSION_SECRET]).not.toBe('version-1');
    expect(stored()[MSP360_RMM_TOKEN_SECRET]).toBe(RMM_TOKEN);
    expect(h.locks).toHaveLength(1);
  });

  it('keeps the connection version when only the request budget changes and never turns an integration on', async () => {
    h.rmm.is_active = false;
    const { credentialsChanged, status } = await saveMsp360Connection('tenant-a', 'rmm', { requestsPerMinute: 60 });
    expect(credentialsChanged).toBe(false);
    expect(stored()[MSP360_REQUESTS_PER_MINUTE_SECRET]).toBe('60');
    expect(stored()[MSP360_CONNECTION_VERSION_SECRET]).toBe('version-1');
    expect(status.consumers).toEqual({ rmm: false, marketplace: false });
    expect(h.rmm.is_active).toBe(false);
  });

  it('restores every replaced value when a save fails part way', async () => {
    h.failOn = { name: MSP360_BACKUP_PASSWORD_SECRET, value: 'any' };
    await expect(saveMsp360Connection('tenant-a', 'rmm', {
      backupUsername: 'new-user',
      backupPassword: 'new-password',
    })).rejects.toThrow('Unable to save the MSP360 connection');
    expect(stored()[MSP360_BACKUP_USERNAME_SECRET]).toBe('synthetic-user');
    expect(stored()[MSP360_BACKUP_PASSWORD_SECRET]).toBe('synthetic-password');
  });

  it('keeps the credentials when another integration is still on', async () => {
    h.marketplace.status = 'active';
    const before = stored();
    await expect(releaseMsp360Connection('tenant-a', 'rmm', turnRmmOff)).resolves.toEqual({ credentialsRemoved: false });
    expect(h.rmm.is_active).toBe(false);
    expect(stored()).toEqual(before);
  });

  it('removes the credentials once every integration is off', async () => {
    await expect(releaseMsp360Connection('tenant-a', 'rmm', turnRmmOff)).resolves.toEqual({ credentialsRemoved: true });
    expect(stored()).toEqual({});
    expect(h.locks).toHaveLength(1);
  });

  it('restores the credentials and fails if removal fails', async () => {
    const before = stored();
    h.failOn = { name: MSP360_BACKUP_PASSWORD_SECRET, value: 'null' };
    await expect(releaseMsp360Connection('tenant-a', 'rmm', turnRmmOff))
      .rejects.toThrow('Unable to remove the MSP360 credentials');
    expect(stored()).toEqual(before);
  });

  describe('with a later MSP360 integration registered', () => {
    let backupOn = true;
    const consumers = MSP360_CONNECTION_CONSUMERS as unknown as Msp360ConnectionConsumerDefinition[];
    beforeEach(() => {
      backupOn = true;
      consumers.push({
        key: 'backup',
        label: 'Backup monitoring',
        parts: ['backup'],
        tier: TIER_FEATURES.INTEGRATIONS,
        isOn: async () => backupOn,
      });
    });
    afterEach(() => { consumers.pop(); });

    it('reports it, limits its page to its credentials and keeps the connection while it is on', async () => {
      h.rmm.is_active = false;
      expect((await getMsp360ConnectionStatus('tenant-a')).consumers).toEqual({
        rmm: false, marketplace: false, backup: true,
      });
      await expect(saveMsp360Connection('tenant-a', 'backup' as never, { rmmToken: 'another.rmm.token' }))
        .rejects.toThrow('does not use the MSP360 RMM API token');
      await expect(releaseMsp360Connection('tenant-a', 'marketplace', async () => undefined))
        .resolves.toEqual({ credentialsRemoved: false });

      backupOn = false;
      await expect(releaseMsp360Connection('tenant-a', 'marketplace', async () => undefined))
        .resolves.toEqual({ credentialsRemoved: true });
    });
  });
});
