export const MSP360_SOFTWARE_PER_RUN_DEFAULT = 50;
export const MSP360_SOFTWARE_PER_RUN_MAX = 500;
export const MSP360_GRACE_MINUTES_MAX = 7 * 24 * 60;
export const MSP360_INLINE_SOFTWARE_LIMIT = 3;
export const MSP360_ALERT_SIGNAL_IDS = [
  'HOST_OFFLINE',
  'PENDING_REBOOT',
  'ACTIVE_ALERT',
  'CRITICAL_SMART',
] as const;

export type Msp360AlertSignalId = typeof MSP360_ALERT_SIGNAL_IDS[number];

export interface Msp360AlertSignalSettings {
  enabled: boolean;
  graceMinutes: number;
}

export type Msp360AlertSettings = Record<Msp360AlertSignalId, Msp360AlertSignalSettings>;

const DEFAULT_MSP360_ALERTS: Msp360AlertSettings = {
  HOST_OFFLINE: { enabled: false, graceMinutes: 1440 },
  PENDING_REBOOT: { enabled: false, graceMinutes: 4320 },
  ACTIVE_ALERT: { enabled: false, graceMinutes: 0 },
  CRITICAL_SMART: { enabled: false, graceMinutes: 0 },
};

/** RMM inventory settings. Credentials and the request budget are shared and live in `credentials.ts`. */
export interface Msp360Settings {
  autoMapCompanies: boolean;
  softwarePerRun: number;
  includePatchCounts: boolean;
}

/** Parse an `rmm_integrations.settings` value (JSON text or object) into a plain object. */
export function parseStoredRmmSettings(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

/** Read the provider-owned `msp360` object from an `rmm_integrations.settings` value. */
export function msp360OwnSettings(raw: unknown): Record<string, unknown> {
  const settings = parseStoredRmmSettings(raw);
  return settings.msp360 && typeof settings.msp360 === 'object' && !Array.isArray(settings.msp360)
    ? settings.msp360 as Record<string, unknown>
    : {};
}

export function parseMsp360Settings(raw: unknown): Msp360Settings {
  const own = msp360OwnSettings(raw);
  const softwarePerRun = Number(own.softwarePerRun);
  return {
    autoMapCompanies: own.autoMapCompanies === true,
    softwarePerRun: Number.isFinite(softwarePerRun)
      ? Math.min(MSP360_SOFTWARE_PER_RUN_MAX, Math.max(0, Math.round(softwarePerRun)))
      : MSP360_SOFTWARE_PER_RUN_DEFAULT,
    includePatchCounts: own.includePatchCounts !== false,
  };
}

export function parseMsp360AlertSettings(raw: unknown): Msp360AlertSettings {
  const own = msp360OwnSettings(raw);
  const rawAlerts = own.alerts && typeof own.alerts === 'object'
    ? own.alerts as Record<string, unknown>
    : {};
  return Object.fromEntries(MSP360_ALERT_SIGNAL_IDS.map((id) => {
    const current = rawAlerts[id] && typeof rawAlerts[id] === 'object'
      ? rawAlerts[id] as Record<string, unknown>
      : {};
    const fallback = DEFAULT_MSP360_ALERTS[id];
    const grace = Number(current.graceMinutes);
    return [id, {
      enabled: current.enabled === true,
      graceMinutes: Number.isFinite(grace)
        ? Math.min(MSP360_GRACE_MINUTES_MAX, Math.max(0, Math.round(grace)))
        : fallback.graceMinutes,
    }];
  })) as Msp360AlertSettings;
}

/** The shared connection version the RMM integration was last tested against. */
export function msp360TestedConnectionVersion(raw: unknown): string | null {
  const version = msp360OwnSettings(raw).connectionVersion;
  return typeof version === 'string' && version ? version : null;
}
