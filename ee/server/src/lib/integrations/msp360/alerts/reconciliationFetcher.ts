import { runWithTenant, tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import logger from '@alga-psa/core/logger';
import { TIER_FEATURES } from '@alga-psa/types';
import {
  reconcileConditionObservations,
  type ConditionObservation,
  type NormalizedRmmAlertEvent,
  type RmmActiveAlertFetchArgs,
  type RmmActiveAlertFetcher,
  type RmmActiveAlertSnapshot,
} from '@alga-psa/shared/rmm/alerts';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { MSP360_PROVIDER, msp360ErrorMessage } from '../contracts';
import {
  MSP360_ALERT_SIGNAL_IDS,
  parseMsp360AlertSettings,
  type Msp360AlertSignalId,
  type Msp360AlertSignalSettings,
} from '../rmmSettings';
import { resolveMsp360CompanyAttribution } from '../companyResolution';
import { buildMsp360Client } from '../service';
import type { Msp360StatReport } from '../rmmApiClient';
import type { Msp360VerifiedVocabulary } from '../vocabulary';
import { MSP360_VERIFIED_VOCABULARY } from '../vocabulary';

const CONDITION_KEYS: Record<Msp360AlertSignalId, string> = {
  HOST_OFFLINE: 'host_offline',
  PENDING_REBOOT: 'pending_reboot',
  ACTIVE_ALERT: 'active_alert',
  CRITICAL_SMART: 'critical_smart',
};
const MIN_EVIDENCE_GAP_MS = 5 * 60_000;
const DEFAULT_ALERT_POLLING_MINUTES = 15;
// How old an MSP360 stat sample may be and still count as current evidence.
const STAT_FRESHNESS_MS = 2 * 60 * 60_000;
const ALERT_FRESHNESS_MS = 20 * 60_000;

/**
 * Each signal is reconciled in its own pass with its own grace period, as the
 * Action1 fetcher does. A later pass records the earlier signals' conditions in
 * the same scope as missing at its observation time, so every signal is
 * observed one millisecond after the previous one and the next poll is never
 * older than that marker.
 */
export function msp360ObservationTimes(now: Date): Record<Msp360AlertSignalId, string> {
  const base = now.getTime();
  return Object.fromEntries(
    MSP360_ALERT_SIGNAL_IDS.map((signal, index) => [signal, new Date(base + index).toISOString()]),
  ) as Record<Msp360AlertSignalId, string>;
}

function alertPollingIntervalMinutes(settings: unknown): number {
  let parsed: unknown = settings;
  if (typeof settings === 'string') {
    try {
      parsed = JSON.parse(settings);
    } catch {
      parsed = null;
    }
  }
  const polling = record(record(parsed)?.alertPolling);
  const minutes = Number(polling?.intervalMinutes);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : DEFAULT_ALERT_POLLING_MINUTES;
}

type SignalResult = {
  evidence: ConditionObservation['evidence'];
  failingSince: string | null;
  severity: 'none' | 'minor' | 'major' | 'critical';
  message: string;
  detail: Record<string, unknown>;
};

function validIso(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function evaluateMsp360Signal(
  signal: Msp360AlertSignalId,
  summary: Record<string, unknown>,
  deviceName: string,
  freshStat: boolean,
  vocabulary: Msp360VerifiedVocabulary | null,
): SignalResult {
  if (signal === 'HOST_OFFLINE') {
    const state = summary.computerState;
    const offline = vocabulary?.summaryState?.offline;
    const online = vocabulary?.summaryState?.online;
    const known = state === offline || state === online;
    const failing = state === offline;
    return {
      evidence: !freshStat || !known ? 'uncertain' : failing ? 'failing' : 'healthy',
      failingSince: null,
      severity: failing ? 'major' : 'none',
      message: failing ? `${deviceName} is offline in MSP360.` : `${deviceName} is online in MSP360.`,
      detail: { computerState: state ?? null },
    };
  }

  if (signal === 'PENDING_REBOOT') {
    const value = summary.pendingReboot;
    const known = typeof value === 'boolean';
    const failing = value === true;
    return {
      evidence: !freshStat || !known ? 'uncertain' : failing ? 'failing' : 'healthy',
      failingSince: null,
      severity: failing ? 'minor' : 'none',
      message: failing ? `${deviceName} is waiting for a reboot.` : `${deviceName} does not need a reboot.`,
      detail: { pendingReboot: known ? value : null },
    };
  }

  if (signal === 'ACTIVE_ALERT') {
    const alerts = summary.alerts;
    if (!Array.isArray(alerts)) {
      return {
        evidence: 'uncertain',
        failingSince: null,
        severity: 'none',
        message: `MSP360 alert state for ${deviceName} is unknown.`,
        detail: { alerts: null },
      };
    }
    const live = alerts.map(record).filter((item): item is Record<string, unknown> => item !== null)
      .filter(item => item.isLiveAlert === true);
    const unknownState = alerts.some(item => {
      const alert = record(item);
      return !alert || typeof alert.isLiveAlert !== 'boolean';
    });
    const failing = live.length > 0;
    const failingSince = live.map(item => validIso(item.beginUtcTime)).filter((value): value is string => Boolean(value))
      .sort()[0] ?? null;
    return {
      evidence: failing ? 'failing' : !freshStat || unknownState ? 'uncertain' : 'healthy',
      failingSince,
      severity: failing ? 'major' : 'none',
      message: failing
        ? `${deviceName} has ${live.length} live MSP360 alert(s).`
        : `${deviceName} has no live MSP360 alerts.`,
      detail: {
        liveAlertCount: live.length,
        alertIds: live.map(alert => typeof alert.alertId === 'string' ? alert.alertId : null).filter(Boolean),
      },
    };
  }

  const smart = record(summary.smart);
  const state = smart?.state;
  const critical = vocabulary?.smartState?.critical;
  const healthy = vocabulary?.smartState?.healthy;
  const known = state === critical || state === healthy;
  const failing = state === critical;
  return {
    evidence: !freshStat || !known ? 'uncertain' : failing ? 'failing' : 'healthy',
    failingSince: null,
    severity: failing ? 'critical' : 'none',
    message: failing ? `${deviceName} reports a critical SMART state.` : `${deviceName} has no critical SMART state.`,
    detail: { smartState: state ?? null },
  };
}

export function buildMsp360Observation(input: {
  tenantId: string;
  integrationId: string;
  companyId: string;
  hid: string;
  report: Msp360StatReport;
  settings: Msp360AlertSignalSettings;
  signal: Msp360AlertSignalId;
  now: Date;
  vocabulary: Msp360VerifiedVocabulary | null;
}): ConditionObservation | null {
  if (!input.settings.enabled) return null;
  const summary = record(input.report.data[0]);
  if (!summary) {
    return {
      scopeKey: input.companyId,
      subjectKey: input.hid,
      conditionKey: CONDITION_KEYS[input.signal],
      evidence: 'uncertain',
      observedAt: input.now.toISOString(),
      event: {
        tenantId: input.tenantId,
        integrationId: input.integrationId,
        provider: MSP360_PROVIDER,
        externalDeviceId: input.hid,
        conditionIdentity: input.signal,
        activityType: CONDITION_KEYS[input.signal].toUpperCase(),
        alertClass: CONDITION_KEYS[input.signal].toUpperCase(),
        sourceType: 'msp360_summary_condition',
        severity: 'none',
        message: `MSP360 returned no summary details for ${input.hid}.`,
        deviceName: input.hid,
        externalOrganizationId: input.companyId,
        raw: { signal: input.signal, summaryMissing: true },
      },
    };
  }
  const deviceName = typeof summary.computerName === 'string' && summary.computerName.trim()
    ? summary.computerName.trim()
    : input.hid;
  const sourceTime = input.vocabulary?.statTime === 'collection' ? validIso(input.report.time) : null;
  const nowMs = input.now.getTime();
  const sourceMs = sourceTime ? Date.parse(sourceTime) : NaN;
  const freshness = input.signal === 'ACTIVE_ALERT' ? ALERT_FRESHNESS_MS : STAT_FRESHNESS_MS;
  const freshStat = sourceTime !== null && sourceMs <= nowMs && nowMs - sourceMs <= freshness;
  const evaluated = evaluateMsp360Signal(input.signal, summary, deviceName, freshStat, input.vocabulary);
  return {
    scopeKey: input.companyId,
    subjectKey: input.hid,
    conditionKey: CONDITION_KEYS[input.signal],
    evidence: evaluated.evidence,
    observedAt: input.now.toISOString(),
    failingSince: evaluated.failingSince,
    event: {
      tenantId: input.tenantId,
      integrationId: input.integrationId,
      provider: MSP360_PROVIDER,
      externalDeviceId: input.hid,
      conditionIdentity: input.signal,
      activityType: CONDITION_KEYS[input.signal].toUpperCase(),
      alertClass: CONDITION_KEYS[input.signal].toUpperCase(),
      sourceType: 'msp360_summary_condition',
      severity: evaluated.severity,
      message: evaluated.message,
      deviceName,
      externalOrganizationId: input.companyId,
      raw: { signal: input.signal, ...evaluated.detail },
    },
  };
}

export interface Msp360AlertFetcherDeps {
  getKnex: typeof getAdminConnection;
  buildClient: typeof buildMsp360Client;
  now: () => Date;
  vocabulary: Msp360VerifiedVocabulary | null;
}

export function createMsp360AlertFetcher(
  overrides: Partial<Msp360AlertFetcherDeps> = {},
): RmmActiveAlertFetcher {
  const deps: Msp360AlertFetcherDeps = {
    getKnex: getAdminConnection,
    buildClient: buildMsp360Client,
    now: () => new Date(),
    vocabulary: MSP360_VERIFIED_VOCABULARY,
    ...overrides,
  };

  const fetchSnapshot = async ({
    tenantId,
    integrationId,
    retryUnticketed,
  }: RmmActiveAlertFetchArgs): Promise<RmmActiveAlertSnapshot> => runWithTenant(tenantId, async () => {
    await assertTenantTierAccess(tenantId, TIER_FEATURES.ADVANCED_ASSETS);
    const knex = await deps.getKnex();
    const db = tenantDb(knex, tenantId);
    const allMappings: Array<{ external_organization_id: string; external_organization_name: string | null; client_id: string | null }> =
      await db.table('rmm_organization_mappings').where({ integration_id: integrationId })
        .select('external_organization_id', 'external_organization_name', 'client_id');
    const mapped = allMappings.filter(row => Boolean(row.client_id));
    const settingsRow = await db.table('rmm_integrations').where({ integration_id: integrationId }).first('settings');
    const alertSettings = parseMsp360AlertSettings(settingsRow?.settings);
    const enabled = MSP360_ALERT_SIGNAL_IDS.some(signal => alertSettings[signal].enabled);
    if (!mapped.length || !enabled) return { events: [], heldExternalAlertIds: [] };

    const now = deps.now();
    const observedAtBySignal = msp360ObservationTimes(now);
    const scopes = mapped.map(row => String(row.external_organization_id));
    const successfulScopes: string[] = [];
    const failedScopes: string[] = [];
    const observations: ConditionObservation[] = [];
    const unmappedScopeIds = allMappings.filter(row => !row.client_id).map(row => String(row.external_organization_id));
    let client: Awaited<ReturnType<typeof deps.buildClient>> | null = null;
    try {
      client = await deps.buildClient(tenantId);
    } catch (error) {
      logger.warn('[Msp360AlertFetcher] Client creation failed for mapped scopes', {
        tenantId,
        integrationId,
        error: msp360ErrorMessage(error),
      });
      failedScopes.push(...scopes);
    }
    const rmm = client?.rmm;
    if (client && !rmm) {
      // Condition signals come only from the RMM summary feed; a Backup-only account has none.
      return { events: [], heldExternalAlertIds: [] };
    }
    if (client && rmm) {
      try {
        const [summaries, companies, computers] = await Promise.all([
          rmm.listSummaryStats(),
          client.backup.listCompanies(),
          client.backup.listComputers(),
        ]);
        const attribution = resolveMsp360CompanyAttribution(companies, computers);
        const mappedIds = new Set(scopes);
        for (const report of summaries) {
          const resolved = attribution.get(report.hid);
          if (!resolved || resolved.status !== 'resolved' || !mappedIds.has(resolved.companyId)) continue;
          for (const signal of MSP360_ALERT_SIGNAL_IDS) {
            const observation = buildMsp360Observation({
              tenantId,
              integrationId,
              companyId: resolved.companyId,
              hid: report.hid,
              report,
              settings: alertSettings[signal],
              signal,
              now: new Date(observedAtBySignal[signal]),
              vocabulary: deps.vocabulary,
            });
            if (observation) observations.push(observation);
          }
        }
        successfulScopes.push(...scopes);
      } catch (error) {
        logger.warn('[Msp360AlertFetcher] Summary or company walk failed for mapped scopes', {
          tenantId,
          integrationId,
          error: msp360ErrorMessage(error),
        });
        failedScopes.push(...scopes);
      }
    }

    const knownScopes = await db.table('rmm_condition_states').where({ integration_id: integrationId })
      .distinct('scope_key');
    const currentlyManaged = new Set(scopes);
    const unmanagedScopes = knownScopes.map(row => String(row.scope_key))
      .filter(scope => !currentlyManaged.has(scope) || unmappedScopeIds.includes(scope));
    const pollingMinutes = alertPollingIntervalMinutes(settingsRow?.settings);
    const events: NormalizedRmmAlertEvent[] = [];
    const heldExternalAlertIds: string[] = [];
    let unmanagedHandled = false;
    for (const signal of MSP360_ALERT_SIGNAL_IDS) {
      const configured = alertSettings[signal];
      if (!configured.enabled) continue;
      const signalGraceMs = configured.graceMinutes * 60_000;
      const observedAt = observedAtBySignal[signal];
      const scopeObservationTimes = Object.fromEntries(
        [...successfulScopes, ...failedScopes].map(scope => [scope, observedAt]),
      );
      const lifecycle = await reconcileConditionObservations({
        knex,
        tenantId,
        integrationId,
        observations: observations.filter(observation => observation.conditionKey === CONDITION_KEYS[signal]),
        successfulScopes,
        failedScopes,
        scopeObservationTimes,
        // Management removal covers every condition in a scope, so one pass is enough.
        unmanagedScopes: unmanagedHandled ? undefined : unmanagedScopes,
        unmanagedObservedAt: now.toISOString(),
        reofferUnticketed: retryUnticketed === true,
        graceMs: signalGraceMs,
        maxEvidenceGapMs: Math.max(MIN_EVIDENCE_GAP_MS, signalGraceMs * 2, pollingMinutes * 120_000),
        now: new Date(observedAt),
      });
      unmanagedHandled = true;
      events.push(...lifecycle.events);
      heldExternalAlertIds.push(...lifecycle.heldExternalAlertIds);
    }
    // Every pass drains the integration's whole pending outbox, so earlier
    // signals' transitions are offered again by later passes.
    const seen = new Set<string>();
    const unique = events.filter(event => {
      const key = `${event.kind}:${event.externalAlertId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { events: unique, heldExternalAlertIds: [...new Set(heldExternalAlertIds)] };
  });

  return {
    async fetchActiveAlerts(args) {
      return (await fetchSnapshot(args)).events;
    },
    fetchActiveAlertSnapshot: fetchSnapshot,
  };
}

export const msp360AlertFetcher: RmmActiveAlertFetcher = createMsp360AlertFetcher();
