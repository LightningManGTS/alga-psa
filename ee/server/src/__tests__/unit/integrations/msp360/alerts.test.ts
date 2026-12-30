import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  reconcile: vi.fn(),
  tables: {} as Record<string, unknown>,
}));

vi.mock('@alga-psa/db', () => ({
  runWithTenant: (_tenant: string, fn: () => unknown) => fn(),
  tenantDb: () => ({
    table: (name: string) => {
      const builder: any = {
        where: () => builder,
        select: async () => h.tables[name] ?? [],
        distinct: async () => h.tables[`${name}:distinct`] ?? [],
        first: async () => h.tables[`${name}:first`],
      };
      return builder;
    },
  }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), info: vi.fn() } }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTenantTierAccess: vi.fn() }));
vi.mock('../../../../lib/integrations/msp360/service', () => ({ buildMsp360Client: vi.fn() }));
vi.mock('@alga-psa/shared/rmm/alerts', () => ({ reconcileConditionObservations: h.reconcile }));

import {
  buildMsp360Observation,
  createMsp360AlertFetcher,
  evaluateMsp360Signal,
  msp360ObservationTimes,
} from '../../../../lib/integrations/msp360/alerts/reconciliationFetcher';

describe('MSP360 condition observations', () => {
  it('keeps unknown offline and SMART vocabularies uncertain', () => {
    expect(evaluateMsp360Signal(
      'HOST_OFFLINE',
      { computerState: 'Offline' },
      'WS-01',
      true,
      null,
    ).evidence).toBe('uncertain');
    expect(evaluateMsp360Signal(
      'CRITICAL_SMART',
      { smart: { state: 'Critical' } },
      'WS-01',
      true,
      null,
    ).evidence).toBe('uncertain');
  });

  it('uses positive live-alert evidence without treating unknown negative evidence as healthy', () => {
    const live = evaluateMsp360Signal('ACTIVE_ALERT', {
      alerts: [{ alertId: 'sample-1', isLiveAlert: true, beginUtcTime: '2026-10-01T00:00:00Z' }],
    }, 'WS-01', false, null);
    expect(live.evidence).toBe('failing');
    expect(live.failingSince).toBe('2026-10-01T00:00:00.000Z');

    expect(evaluateMsp360Signal('ACTIVE_ALERT', { alerts: [] }, 'WS-01', false, null).evidence)
      .toBe('uncertain');
  });

  it('builds one condition identity for multiple active alert ids', () => {
    const observation = buildMsp360Observation({
      tenantId: 'tenant-a',
      integrationId: 'integration-a',
      companyId: 'company-a',
      hid: '00000000-0000-4000-800a-000000000001',
      report: {
        hid: '00000000-0000-4000-800a-000000000001',
        time: '2026-10-01T00:00:00Z',
        data: [{
          computerName: 'WS-01',
          alerts: [
            { alertId: 'sample-1', isLiveAlert: true },
            { alertId: 'sample-2', isLiveAlert: true },
          ],
        }],
      },
      settings: { enabled: true, graceMinutes: 0 },
      signal: 'ACTIVE_ALERT',
      now: new Date('2026-10-01T00:01:00Z'),
      vocabulary: null,
    });
    expect(observation).toMatchObject({
      conditionKey: 'active_alert',
      evidence: 'failing',
      event: {
        conditionIdentity: 'ACTIVE_ALERT',
        raw: { liveAlertCount: 2, alertIds: ['sample-1', 'sample-2'] },
      },
    });
  });

  it('requires a fresh, verified stat collection time for non-alert evidence', () => {
    const observation = buildMsp360Observation({
      tenantId: 'tenant-a',
      integrationId: 'integration-a',
      companyId: 'company-a',
      hid: '00000000-0000-4000-800a-000000000001',
      report: {
        hid: '00000000-0000-4000-800a-000000000001',
        time: '2026-10-01T00:00:00Z',
        data: [{ pendingReboot: true }],
      },
      settings: { enabled: true, graceMinutes: 4320 },
      signal: 'PENDING_REBOOT',
      now: new Date('2026-10-01T00:01:00Z'),
      vocabulary: {
        hostState: { online: 1, offline: 2 },
        statTime: 'collection',
      },
    });
    expect(observation?.evidence).toBe('failing');
    expect(observation?.observedAt).toBe('2026-10-01T00:01:00.000Z');
  });

  it('gives each signal its own instant, so one pass cannot swallow the next', () => {
    const times = Object.values(msp360ObservationTimes(new Date('2026-10-01T00:00:00.000Z')));
    expect(new Set(times).size).toBe(times.length);
    expect(times).toEqual([...times].sort());
  });
});

describe('MSP360 alert fetcher', () => {
  const hid = '00000000-0000-4000-800a-000000000001';

  beforeEach(() => {
    h.reconcile.mockReset();
    h.reconcile.mockImplementation(async (args: { observations: Array<{ conditionKey: string }> }) => ({
      events: [{ kind: 'triggered', externalAlertId: `condition:${args.observations[0]?.conditionKey}` },
        { kind: 'triggered', externalAlertId: 'condition:shared' }],
      heldExternalAlertIds: ['held-1'],
      staleObservations: 0,
    }));
    h.tables = {
      rmm_organization_mappings: [{ external_organization_id: 'company-a', external_organization_name: 'A', client_id: 'client-a' }],
      'rmm_integrations:first': {
        settings: {
          alertPolling: { intervalMinutes: 15 },
          msp360: { alerts: {
            HOST_OFFLINE: { enabled: true, graceMinutes: 1440 },
            PENDING_REBOOT: { enabled: true, graceMinutes: 4320 },
            ACTIVE_ALERT: { enabled: true, graceMinutes: 0 },
            CRITICAL_SMART: { enabled: false, graceMinutes: 0 },
          } },
        },
      },
      'rmm_condition_states:distinct': [],
    };
  });

  it('reconciles each enabled signal in its own pass with that signal\'s grace period', async () => {
    const client = {
      rmm: { listSummaryStats: async () => [{ hid, time: '2026-10-01T00:00:00Z', data: [{ computerName: 'WS-01', pendingReboot: true, alerts: [] }] }] },
      backup: {
        listCompanies: async () => [{ id: 'company-a', name: 'A' }],
        listComputers: async () => [{ hid, companyName: 'A' }],
      },
    };
    const fetcher = createMsp360AlertFetcher({
      getKnex: (async () => ({})) as any,
      buildClient: (async () => client) as any,
      now: () => new Date('2026-10-01T00:10:00.000Z'),
      vocabulary: null,
    });

    const snapshot = await fetcher.fetchActiveAlertSnapshot!({ tenantId: 'tenant-a', integrationId: 'integration-a' } as any);

    expect(h.reconcile).toHaveBeenCalledTimes(3);
    const calls = h.reconcile.mock.calls.map(([args]) => args);
    expect(calls.map(args => [args.observations.map((o: any) => o.conditionKey), args.graceMs])).toEqual([
      [['host_offline'], 1440 * 60_000],
      [['pending_reboot'], 4320 * 60_000],
      [['active_alert'], 0],
    ]);
    expect(calls.map(args => args.maxEvidenceGapMs)).toEqual([2880 * 60_000, 8640 * 60_000, 30 * 60_000]);
    expect(calls.every(args => args.observations.every((o: any) => !('graceMs' in o) && !('maxEvidenceGapMs' in o))))
      .toBe(true);
    const times = calls.map(args => args.now.toISOString());
    expect(times).toEqual([...new Set(times)].sort());
    expect(calls.map(args => args.unmanagedScopes)).toEqual([[], undefined, undefined]);
    expect(snapshot.events.filter(event => event.externalAlertId === 'condition:shared')).toHaveLength(1);
    expect(snapshot.heldExternalAlertIds).toEqual(['held-1']);
  });

  it('reports no condition signals for an account without the RMM API', async () => {
    const listComputers = vi.fn();
    const fetcher = createMsp360AlertFetcher({
      getKnex: (async () => ({})) as any,
      buildClient: (async () => ({ rmm: null, backup: { listCompanies: vi.fn(), listComputers } })) as any,
      now: () => new Date('2026-10-01T00:10:00.000Z'),
      vocabulary: null,
    });

    await expect(fetcher.fetchActiveAlertSnapshot!({ tenantId: 'tenant-a', integrationId: 'integration-a' } as any))
      .resolves.toEqual({ events: [], heldExternalAlertIds: [] });
    expect(listComputers).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
  });
});
