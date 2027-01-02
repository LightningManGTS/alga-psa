import type {
  NormalizedRmmDeviceType,
  NormalizedRmmExternalDeviceSnapshot,
} from '@alga-psa/shared/rmm/contracts';
import type { RmmAgentStatus, RmmStorageInfo } from '@alga-psa/types';
import type { Msp360BackupComputer } from './backupApiClient';
import { Msp360Error } from './contracts';
import type { Msp360StatReport } from './rmmApiClient';
import type { Msp360VerifiedVocabulary } from './vocabulary';
import { MSP360_VERIFIED_VOCABULARY } from './vocabulary';

const GIB = 1024 ** 3;

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim();
  return cleaned ? cleaned : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isoTimestamp(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) {
    return undefined;
  }
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
}

function hostInfo(report: Msp360StatReport): Record<string, unknown> {
  const first = report.data[0];
  if (!first) {
    throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned a host row without HostInfo data.');
  }
  return first;
}

/**
 * Identity for the sync's Unmapped report. Unlike `hostInfo`, a partial host row
 * yields nulls instead of failing the run, and a timestamp is only reported when
 * it carries an offset so the UI cannot render the vendor's clock as local time.
 */
export function msp360HostDisplayIdentity(
  report: Msp360StatReport | undefined,
): { name: string | null; os: string | null; seenAt: string | null } {
  const info = report?.data[0];
  if (!info) return { name: null, os: null, seenAt: null };
  return {
    name: text(info.computerName) ?? null,
    os: text(info.osType) ?? text(info.osName) ?? null,
    seenAt: isoTimestamp(info.lastActivity) ?? isoTimestamp(report?.time) ?? null,
  };
}

/** Only an offset-bearing timestamp is safe to show as an instant. */
export function msp360Timestamp(value: unknown): string | null {
  return isoTimestamp(value) ?? null;
}

function assetType(info: Record<string, unknown>): NormalizedRmmDeviceType {
  const classification = [info.productType, info.systemType].map((value) => text(value)?.toLowerCase() ?? '');
  if (classification.some((value) => /server/.test(value))) return 'server';
  if (classification.some((value) => /workstation|desktop|laptop/.test(value))) return 'workstation';
  const os = text(info.osName)?.toLowerCase() ?? '';
  if (/windows server/.test(os)) return 'server';
  if (/windows|macos|mac os|darwin|os x/.test(os)) return 'workstation';
  return 'unknown';
}

function agentState(
  state: unknown,
  vocabulary: Msp360VerifiedVocabulary | null,
): { agentStatus: RmmAgentStatus; lifecycleState: 'active' | 'offline' } {
  if (vocabulary && state === vocabulary.hostState.online) {
    return { agentStatus: 'online', lifecycleState: 'active' };
  }
  if (vocabulary && state === vocabulary.hostState.offline) {
    return { agentStatus: 'offline', lifecycleState: 'offline' };
  }
  return { agentStatus: 'unknown', lifecycleState: 'active' };
}

function memoryGb(value: unknown, vocabulary: Msp360VerifiedVocabulary | null): number | undefined {
  if (vocabulary?.memoryUnit !== 'bytes') return undefined;
  const bytes = finiteNumber(value);
  if (bytes === undefined || bytes <= 0) return undefined;
  const gb = Math.round((bytes / GIB) * 100) / 100;
  return gb > 0 ? gb : undefined;
}

export function mapMsp360Host(
  report: Msp360StatReport,
  options: {
    integrationId: string;
    companyId?: string | null;
    vocabulary?: Msp360VerifiedVocabulary | null;
    existingAssetType?: NormalizedRmmDeviceType | null;
    includePatchCounts?: boolean;
  },
): NormalizedRmmExternalDeviceSnapshot {
  const info = hostInfo(report);
  const vocabulary = options.vocabulary === undefined ? MSP360_VERIFIED_VOCABULARY : options.vocabulary;
  const state = agentState(info.computerState, vocabulary);
  const network = typeof info.network === 'object' && info.network !== null
    ? info.network as Record<string, unknown>
    : {};
  const updatesInfo = typeof info.updatesInfo === 'object' && info.updatesInfo !== null
    ? info.updatesInfo as Record<string, unknown>
    : {};
  const systemInfo: Record<string, unknown> = {};
  const systemFields: Array<[string, unknown]> = [
    ['domainName', info.domainName],
    ['osShort', info.osShort],
    ['systemType', info.systemType],
    ['productType', info.productType],
    ['vm', info.vm],
    ['timeZone', info.timeZone],
    ['gpuName', info.gpuName],
    ['macAddress', text(network.macAddress)],
  ];
  for (const [key, value] of systemFields) {
    if (value !== undefined && value !== null && value !== '') systemInfo[key] = value;
  }
  const stateValue = finiteNumber(info.computerState);
  if (stateValue !== undefined) systemInfo.computerState = stateValue;

  const snapshot: NormalizedRmmExternalDeviceSnapshot = {
    provider: 'msp360',
    integrationId: options.integrationId,
    externalDeviceId: report.hid,
    externalScopeId: options.companyId ?? '',
    displayName: text(info.computerName) ?? report.hid,
    assetType: assetType(info) === 'unknown' && options.existingAssetType
      ? options.existingAssetType
      : assetType(info),
    agentStatus: state.agentStatus,
    lifecycleState: state.lifecycleState,
    extension: {
      manufacturer: text(info.manufactured),
      model: text(info.model),
      cpuModel: text(info.cpuName),
      osType: text(info.osType) ?? text(info.osName),
      osVersion: text(info.version),
      currentUser: text(info.userName),
      lanIp: text(network.ip4Address),
      lastRebootAt: isoTimestamp(info.lastBoot),
      ramGb: memoryGb(info.totalPhysicalMemory, vocabulary),
      pendingPatches: options.includePatchCounts ? finiteNumber(updatesInfo.availableUpdatesCount) : undefined,
      systemInfo: Object.keys(systemInfo).length ? systemInfo : undefined,
    },
  };

  const serialNumber = text(info.serialNumber);
  if (serialNumber) snapshot.serialNumber = serialNumber;
  if (vocabulary?.statTime === 'last-seen') {
    snapshot.lastSeenAt = isoTimestamp(report.time);
  }
  return snapshot;
}

/**
 * A computer with MSP360 Backup that the RMM API does not report, either because
 * the account saved no RMM token or because the RMM agent is not installed. The
 * Backup listing carries only the name, platform and last activity.
 */
export function mapMsp360BackupComputer(
  computer: Pick<Msp360BackupComputer, 'hid' | 'name' | 'os' | 'lastActivity'>,
  options: { integrationId: string; companyId?: string | null; existingAssetType?: NormalizedRmmDeviceType | null },
): NormalizedRmmExternalDeviceSnapshot {
  return {
    provider: 'msp360',
    integrationId: options.integrationId,
    externalDeviceId: computer.hid,
    externalScopeId: options.companyId ?? '',
    displayName: computer.name ?? computer.hid,
    assetType: options.existingAssetType ?? 'unknown',
    agentStatus: 'unknown',
    lifecycleState: 'active',
    extension: { osType: computer.os ?? undefined },
    lastSeenAt: isoTimestamp(computer.lastActivity),
  };
}

export function mapMsp360DiskUsage(
  report: Msp360StatReport | null,
  vocabulary: Msp360VerifiedVocabulary | null = MSP360_VERIFIED_VOCABULARY,
): RmmStorageInfo[] | undefined {
  if (!report || vocabulary?.diskUnit !== 'bytes') return undefined;
  const disks: RmmStorageInfo[] = [];
  for (const item of report.data) {
    if (!Array.isArray(item.driveLetters)) continue;
    for (const rawDrive of item.driveLetters) {
      if (typeof rawDrive !== 'object' || rawDrive === null) continue;
      const drive = rawDrive as Record<string, unknown>;
      const totalBytes = finiteNumber(drive.totalSpace);
      if (totalBytes === undefined || totalBytes <= 0) continue;
      const info: RmmStorageInfo = {
        name: text(drive.letterName) ?? text(item.deviceId) ?? `Disk ${disks.length + 1}`,
        total_gb: Math.round((totalBytes / GIB) * 100) / 100,
      };
      const freeBytes = finiteNumber(drive.freeSpace);
      if (freeBytes !== undefined && freeBytes >= 0) {
        info.free_gb = Math.round((freeBytes / GIB) * 100) / 100;
      }
      const utilization = vocabulary.diskUsagePercent === 'used' ? finiteNumber(drive.currentPercent) : undefined;
      if (utilization !== undefined && utilization >= 0 && utilization <= 100) {
        info.utilization_percent = utilization;
      }
      disks.push(info);
    }
  }
  return disks;
}

export function mapMsp360Software(report: Msp360StatReport): Record<string, unknown>[] {
  return report.data.flatMap((row) => {
    if (row.dataDeleted === true) return [];
    const name = text(row.name);
    if (!name) return [];
    const mapped: Record<string, unknown> = { name };
    for (const key of ['description', 'vendor', 'version', 'availableVersion', 'packageSource', 'user']) {
      const value = text(row[key]);
      if (value) mapped[key] = value;
    }
    return [mapped];
  });
}
