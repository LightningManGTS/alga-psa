'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Save, Unlink } from 'lucide-react';
import type { ColumnDefinition, IClient } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Label } from '@alga-psa/ui/components/Label';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Switch } from '@alga-psa/ui/components/Switch';
import {
  SettingsField,
  SettingsList,
  SettingsRow,
  SettingsSection,
  SettingsSections,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { QuickAddClient } from '@alga-psa/clients/components';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { RmmOrganizationClientChangeDialog } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog';
import { RmmDeviceSyncSettings } from '@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings';
import { RmmAlertAutomationSettings } from '@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings';
import {
  disconnectMsp360,
  discoverMsp360OrganizationsAction,
  getMsp360Settings,
  runMsp360AlertCheck,
  saveMsp360Configuration,
  syncMsp360DevicesAction,
  testMsp360ConnectionAction,
  updateMsp360AlertSettings,
  updateMsp360Mapping,
} from '../../../lib/actions/integrations/msp360Actions';
import {
  MSP360_GRACE_MINUTES_MAX, MSP360_SOFTWARE_PER_RUN_DEFAULT, MSP360_SOFTWARE_PER_RUN_MAX,
} from '../../../lib/integrations/msp360/rmmSettings';
import {
  Msp360ConnectionFields,
  emptyMsp360ConnectionDraft,
  hasUnsavedMsp360Credentials,
  msp360ConnectionInput,
  type Msp360ConnectionDraft,
} from './msp360/Msp360ConnectionFields';

type SettingsResult = Awaited<ReturnType<typeof getMsp360Settings>>;
type Settings = Extract<SettingsResult, { success: true }>['data'];
type Mapping = Settings['mappings'][number];
type SyncResult = Extract<Awaited<ReturnType<typeof syncMsp360DevicesAction>>, { success: true }>['data'];
type UnresolvedHost = SyncResult['unmappedHosts'][number];
type AlertSignal = 'HOST_OFFLINE' | 'PENDING_REBOOT' | 'ACTIVE_ALERT' | 'CRITICAL_SMART';

const UNRESOLVED_REASONS: Record<UnresolvedHost['reason'], { key: string; defaultValue: string }> = {
  no_backup_record: {
    key: 'integrations.rmm.msp360.unresolvedReasonNoBackup',
    defaultValue: 'No backup record for this computer.',
  },
  unresolved_company: {
    key: 'integrations.rmm.msp360.unresolvedReasonCompany',
    defaultValue: 'Its MSP360 company could not be matched to one client.',
  },
  client_not_enabled: {
    key: 'integrations.rmm.msp360.unresolvedReasonClient',
    defaultValue: 'Its company is not mapped, or asset sync is disabled for it.',
  },
};

const ALERT_SIGNALS: Array<{ id: AlertSignal; label: string; help: string }> = [
  { id: 'HOST_OFFLINE', label: 'Host offline', help: 'A verified offline state persists beyond its grace period.' },
  { id: 'PENDING_REBOOT', label: 'Pending reboot', help: 'MSP360 reports that the computer is waiting for a reboot.' },
  { id: 'ACTIVE_ALERT', label: 'Active MSP360 alert', help: 'One or more live alerts are present in the summary feed.' },
  { id: 'CRITICAL_SMART', label: 'Critical SMART state', help: 'A verified critical SMART state persists beyond its grace period.' },
];

export default function Msp360IntegrationSettings({ onConnectionChange }: { onConnectionChange?: () => void }): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const { t: tCommon } = useTranslation('common');
  const { formatDate } = useFormatters();
  const { renderQuickAddClient } = useQuickAddClient();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [connection, setConnection] = useState<Msp360ConnectionDraft>(() => emptyMsp360ConnectionDraft());
  const [autoMapCompanies, setAutoMapCompanies] = useState(false);
  /** Undefined while the field is empty; saving then keeps the stored value. */
  const [softwarePerRun, setSoftwarePerRun] = useState<number | undefined>(MSP360_SOFTWARE_PER_RUN_DEFAULT);
  const [includePatchCounts, setIncludePatchCounts] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [createClientFor, setCreateClientFor] = useState<Mapping | null>(null);
  const [move, setMove] = useState<{ mapping: Mapping; clientId: string } | null>(null);
  const [alertDraft, setAlertDraft] = useState<Settings['alerts'] | null>(null);
  const [unresolved, setUnresolved] = useState<{ total: number; hosts: UnresolvedHost[]; truncated: boolean } | null>(null);
  const { clients: pendingClients } = useClientNames(move ? [move.clientId] : [], searchClientsForPicker);

  const load = useCallback(async () => {
    const result = await getMsp360Settings();
    if (result.success === false) throw new Error(result.error);
    setSettings(result.data);
    const stored = emptyMsp360ConnectionDraft(result.data);
    setConnection(draft => ({
      ...draft,
      backupAuthHeader: stored.backupAuthHeader,
      requestsPerMinute: stored.requestsPerMinute,
    }));
    setSoftwarePerRun(result.data.settings.softwarePerRun);
    setAutoMapCompanies(result.data.settings.autoMapCompanies);
    setIncludePatchCounts(result.data.settings.includePatchCounts);
    setAlertDraft(result.data.alerts);
    onConnectionChange?.();
  }, [onConnectionChange]);

  useEffect(() => {
    void load().catch(() => setError(t('integrations.rmm.msp360.loadError', {
      defaultValue: 'Unable to load MSP360 settings.',
    })));
  }, [load, t]);

  async function perform<R>(
    work: () => Promise<{ success: true; data: R } | { success: false; error: string }>,
    success: (data: R) => string,
  ): Promise<boolean> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await work();
      if (result.success === false) {
        setError(result.error);
        return false;
      }
      setMessage(success(result.data));
      await load();
      return true;
    } catch {
      setError(t('integrations.rmm.msp360.operationError', {
        defaultValue: 'The operation failed. Please try again.',
      }));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function saveMapping(
    mapping: Mapping,
    clientId: string | null,
    assignByUser = mapping.contact_assignment_mode === 'auto',
    autoSyncAssets = mapping.client_id ? mapping.auto_sync_assets : true,
  ): Promise<boolean> {
    return perform(
      () => updateMsp360Mapping({
        mappingId: mapping.mapping_id,
        clientId,
        assignByUser,
        autoSyncAssets: Boolean(clientId) && autoSyncAssets,
        expectedClientId: mapping.client_id,
      }),
      () => t('integrations.rmm.msp360.mappingSaved', { defaultValue: 'Company mapping saved.' }),
    );
  }

  // The RMM token is optional: a Backup-only account syncs computers from the Backup listing.
  const credentialsSaved = Boolean(settings?.hasBackupUsername && settings.hasBackupPassword);
  const canDisconnect = Boolean(settings && (settings.isActive || settings.credentialsChanged ||
    settings.hasRmmToken || settings.hasBackupUsername || settings.hasBackupPassword));
  const canReadApi = Boolean(credentialsSaved && !busy && !hasUnsavedMsp360Credentials(connection));
  const clearCredentialDraft = () => setConnection(draft => ({
    ...draft,
    rmmToken: '',
    backupUsername: '',
    backupPassword: '',
  }));
  const mappings = settings?.mappings ?? [];
  const list = useListController({
    id: 'msp360-company',
    search: { placeholder: t('integrations.rmm.msp360.searchCompanies', { defaultValue: 'Search companies' }) },
    filters: [
      selectFilter({
        key: 'mapping',
        name: t('integrations.rmm.msp360.mappingStatus', { defaultValue: 'Mapping status' }),
        options: [
          { value: 'all', label: t('integrations.rmm.msp360.allCompanies', { defaultValue: 'All companies' }) },
          { value: 'mapped', label: t('integrations.rmm.msp360.mapped', { defaultValue: 'Mapped' }) },
          { value: 'unmapped', label: t('integrations.rmm.msp360.unmapped', { defaultValue: 'Unmapped' }) },
        ],
        all: 'all',
      }),
    ],
    address: { prefix: 'msp360.' },
    rows: mappings,
    match: (mapping, { search, values }) => (values.mapping === 'all' || Boolean(mapping.client_id) === (values.mapping === 'mapped'))
      && `${mapping.external_organization_name} ${mapping.external_organization_id}`.toLowerCase().includes(search.trim().toLowerCase()),
  });

  const when = (value: string) => formatDate(value, { dateStyle: 'medium', timeStyle: 'short' });
  const columns: ColumnDefinition<Mapping>[] = [
    {
      title: t('integrations.rmm.msp360.companyColumn', { defaultValue: 'MSP360 company' }),
      dataIndex: 'external_organization_name',
      kind: 'name',
      render: (_value, mapping) => <div className="min-w-0">
        <div className="text-sm font-medium">{mapping.external_organization_name || mapping.external_organization_id}</div>
        <div className="text-xs text-muted-foreground">
          {t('integrations.rmm.msp360.companyId', { defaultValue: 'Company ID: {{id}}', id: mapping.external_organization_id })}
        </div>
      </div>,
    },
    {
      title: t('integrations.rmm.msp360.clientColumn', { defaultValue: 'Alga client' }),
      dataIndex: 'client_id',
      kind: 'control',
      keep: 1,
      sortable: false,
      render: (_value, mapping) => <ClientPicker
        id={`msp360-client-${mapping.mapping_id}`}
        searchClients={searchClientsForPicker}
        selectedClientId={mapping.client_id}
        disabled={busy}
        fitContent
        triggerVariant="outline"
        triggerSize="sm"
        className="w-full"
        placeholder={t('integrations.rmm.msp360.selectClient', { defaultValue: 'Select client' })}
        onAddNew={!mapping.client_id ? () => setCreateClientFor(mapping) : undefined}
        onSelect={clientId => {
          if (clientId && mapping.client_id && clientId !== mapping.client_id) setMove({ mapping, clientId });
          else void saveMapping(mapping, clientId);
        }}
      />,
    },
    {
      title: t('integrations.rmm.msp360.autoSyncColumn', { defaultValue: 'Sync assets' }),
      dataIndex: 'auto_sync_assets',
      kind: 'status',
      keep: 2,
      sortable: false,
      render: (_value, mapping) => <Switch
        id={`msp360-sync-${mapping.mapping_id}`}
        checked={mapping.auto_sync_assets}
        disabled={busy || !mapping.client_id}
        onCheckedChange={checked => void saveMapping(mapping, mapping.client_id, undefined, checked)}
        aria-label={t('integrations.rmm.msp360.syncCompanyAssets', {
          defaultValue: 'Sync assets for {{company}}',
          company: mapping.external_organization_name,
        })}
      />,
    },
    {
      title: t('integrations.rmm.msp360.userColumn', { defaultValue: 'Match user to contact' }),
      dataIndex: 'contact_assignment_mode',
      kind: 'status',
      keep: 3,
      sortable: false,
      render: (_value, mapping) => <Switch
        id={`msp360-user-${mapping.mapping_id}`}
        checked={mapping.contact_assignment_mode === 'auto'}
        disabled={busy || !mapping.client_id}
        onCheckedChange={checked => void saveMapping(mapping, mapping.client_id, checked)}
        aria-label={t('integrations.rmm.msp360.userForCompany', {
          defaultValue: 'Match logged-on users to contacts for {{company}}',
          company: mapping.external_organization_name,
        })}
      />,
    },
    {
      title: t('integrations.rmm.msp360.lastSync', { defaultValue: 'Last sync' }),
      dataIndex: 'last_synced_at',
      kind: 'date',
      keep: 4,
      render: value => value
        ? when(String(value))
        : t('integrations.rmm.msp360.never', { defaultValue: 'Never' }),
    },
  ];

  const unknown = tCommon('common.unknown', { defaultValue: 'Unknown' });
  const unresolvedColumns: ColumnDefinition<UnresolvedHost>[] = [
    {
      title: t('integrations.rmm.msp360.unresolvedDeviceColumn', { defaultValue: 'Device' }),
      dataIndex: 'name',
      kind: 'name',
      sortable: false,
      render: (_value, host) => <div className="min-w-0">
        <div className="text-sm font-medium">{host.name ?? host.hid}</div>
        {host.name && <div className="text-xs text-muted-foreground">{host.hid}</div>}
      </div>,
    },
    {
      title: t('integrations.rmm.msp360.unresolvedOsColumn', { defaultValue: 'Operating system' }),
      dataIndex: 'os',
      kind: 'text',
      keep: 4,
      sortable: false,
      render: (_value, host) => host.os ?? unknown,
    },
    {
      title: t('integrations.rmm.msp360.unresolvedAvailableColumn', { defaultValue: 'Remote control available' }),
      dataIndex: 'available',
      kind: 'status',
      keep: 2,
      sortable: false,
      render: (_value, host) => (host.available === null
        ? unknown
        : host.available
          ? tCommon('common.yes', { defaultValue: 'Yes' })
          : tCommon('common.no', { defaultValue: 'No' })),
    },
    {
      title: t('integrations.rmm.msp360.unresolvedLastSeenColumn', { defaultValue: 'Last seen' }),
      dataIndex: 'lastSeenAt',
      kind: 'date',
      keep: 3,
      sortable: false,
      render: (_value, host) => (host.lastSeenAt ? when(host.lastSeenAt) : unknown),
    },
    {
      title: t('integrations.rmm.msp360.unresolvedReasonColumn', { defaultValue: 'Reason' }),
      dataIndex: 'reason',
      kind: 'longText',
      keep: 1,
      sortable: false,
      render: (_value, host) => t(UNRESOLVED_REASONS[host.reason].key, {
        defaultValue: UNRESOLVED_REASONS[host.reason].defaultValue,
      }),
    },
  ];

  const quickAddClientProps = {
    open: Boolean(createClientFor),
    initialClientName: createClientFor?.external_organization_name ?? '',
    onOpenChange: (open: boolean) => { if (!open) setCreateClientFor(null); },
    onClientAdded: (client: IClient) => {
      const mapping = createClientFor;
      setCreateClientFor(null);
      if (mapping) void saveMapping(mapping, client.client_id);
    },
    skipSuccessDialog: true,
  };

  return <>
    <SettingsSections>
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {message && <Alert variant="success" role="status"><AlertDescription>{message}</AlertDescription></Alert>}
      <SettingsSection
        id="msp360-integration-settings"
        title={t('integrations.setup.connection', { defaultValue: 'Connection' })}
        description={t('integrations.rmm.msp360.description', {
          defaultValue: 'Connect the MSP360 backup API, and the RMM API if the account has MSP360 RMM, then map companies to Alga clients. Without an RMM token, only computers with MSP360 Backup are synced.',
        })}
      >
        {settings?.credentialsChanged && <Alert variant="warning" role="status">
          <AlertDescription>
            {t('integrations.rmm.msp360.credentialsChanged', {
              defaultValue: 'The MSP360 credentials changed since RMM was last tested. Test the connection to resume RMM sync and alerts.',
            })}
          </AlertDescription>
        </Alert>}
        <Msp360ConnectionFields
          consumer="rmm"
          draft={connection}
          stored={settings}
          disabled={busy || !settings}
          onChange={setConnection}
        />
        <SettingsField
          label={t('integrations.rmm.msp360.softwarePerRun', { defaultValue: 'Software inventories per scheduled run' })}
          htmlFor="msp360-software-per-run"
        >
          <NumericInput id="msp360-software-per-run" maxDecimals={0} min={0} max={MSP360_SOFTWARE_PER_RUN_MAX}
            value={softwarePerRun} onChange={setSoftwarePerRun} disabled={busy || !settings} />
        </SettingsField>
        <SettingsSwitchField
          id="msp360-include-patch-counts"
          checked={includePatchCounts}
          onCheckedChange={setIncludePatchCounts}
          disabled={busy || !settings}
          label={t('integrations.rmm.msp360.includePatchCounts', { defaultValue: 'Include available update counts' })}
          help={t('integrations.rmm.msp360.patchCountHelp', {
            defaultValue: 'Collects the available-update count from host statistics.',
          })}
        />
        <SettingsSwitchField
          id="msp360-auto-map-companies"
          checked={autoMapCompanies}
          onCheckedChange={setAutoMapCompanies}
          disabled={busy || !settings}
          label={t('integrations.rmm.msp360.autoMapCompanies', { defaultValue: 'Automatically map companies' })}
          help={t('integrations.rmm.msp360.autoMapHelp', {
            defaultValue: 'Discovery and scheduled sync match a single active client by exact name, ignoring case. Other companies stay unmapped. No clients are created.',
          })}
        />
        <SettingsRow>
          <Button id="msp360-save" disabled={busy || !settings} onClick={() => void perform(
            () => saveMsp360Configuration({
              ...msp360ConnectionInput('rmm', connection),
              autoMapCompanies,
              softwarePerRun: softwarePerRun ?? settings?.settings.softwarePerRun ?? MSP360_SOFTWARE_PER_RUN_DEFAULT,
              includePatchCounts,
            }),
            data => {
              clearCredentialDraft();
              return data.credentialsChanged
                ? t('integrations.rmm.msp360.saved', {
                  defaultValue: 'Configuration saved. Test the connection to activate MSP360.',
                })
                : t('integrations.rmm.msp360.settingsSaved', { defaultValue: 'Settings saved.' });
            },
          )}>
            <Save className="mr-toolbar h-4 w-4" aria-hidden="true" />
            {t('integrations.rmm.msp360.save', { defaultValue: 'Save configuration' })}
          </Button>
          <Button id="msp360-test" variant="outline" disabled={!canReadApi} onClick={() => void perform(
            testMsp360ConnectionAction,
            data => t('integrations.rmm.msp360.tested', {
              defaultValue: 'Both APIs are reachable. {{count}} companies found; the integration is active.',
              count: data.companies,
            }),
          )}>
            {t('integrations.rmm.msp360.test', { defaultValue: 'Test connection' })}
          </Button>
          <Button id="msp360-disconnect" variant="outline" disabled={busy || !canDisconnect} onClick={() => void perform(
            disconnectMsp360,
            data => {
              clearCredentialDraft();
              return data.credentialsRemoved
                ? t('integrations.rmm.msp360.disconnected', {
                  defaultValue: 'RMM turned off and the saved MSP360 credentials removed. Existing assets and company mappings are retained.',
                })
                : t('integrations.rmm.msp360.disconnectedShared', {
                  defaultValue: 'RMM turned off. The MSP360 credentials were kept because another MSP360 integration still uses them.',
                });
            },
          )}>
            <Unlink className="mr-toolbar h-4 w-4" aria-hidden="true" />
            {t('integrations.rmm.msp360.disconnect', { defaultValue: 'Disconnect' })}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title={t('integrations.rmm.msp360.organizations', { defaultValue: 'Company mapping' })}
        description={t('integrations.rmm.msp360.mappingDescription', {
          defaultValue: 'Select a client for each MSP360 company. Sync skips unmapped or paused companies.',
        })}
      >
        <SettingsRow>
          <Button id="msp360-discover" type="button" variant="outline"
            disabled={!canReadApi || !settings?.isActive}
            onClick={() => void perform(discoverMsp360OrganizationsAction, data => t('integrations.rmm.msp360.discovered', {
              defaultValue: '{{count}} companies discovered.',
              count: data.organizations,
            }))}>
            <RefreshCw className="mr-toolbar h-4 w-4" aria-hidden="true" />
            {t('integrations.rmm.msp360.discover', { defaultValue: 'Discover companies' })}
          </Button>
          <Button id="msp360-sync-devices" type="button" variant="outline"
            disabled={!canReadApi || !settings?.isActive || !mappings.some(mapping => mapping.client_id && mapping.auto_sync_assets)}
            onClick={() => void perform(syncMsp360DevicesAction, data => {
              setUnresolved({
                total: data.unmapped,
                hosts: data.unmappedHosts,
                truncated: data.unmappedReportTruncated,
              });
              return t('integrations.rmm.msp360.synced', {
                defaultValue: '{{created}} created, {{updated}} updated, {{failed}} failed; {{unmapped}} hosts left unmapped.',
                created: data.created,
                updated: data.updated,
                failed: data.failed + data.softwareFailed,
                unmapped: data.unmapped,
              });
            })}>
            {t('integrations.rmm.msp360.syncDevices', { defaultValue: 'Sync devices now' })}
          </Button>
        </SettingsRow>
        <SettingsList>
          <ListFilterToolbar
            controller={list}
            end={(
              <span className="text-sm text-muted-foreground">{t('integrations.rmm.msp360.mappingCount', {
                defaultValue: '{{mapped}} of {{total}} companies mapped',
                mapped: mappings.filter(mapping => mapping.client_id).length,
                total: mappings.length,
              })}</span>
            )}
          />
          {!settings ? <p className="text-sm text-muted-foreground">
            {t('integrations.rmm.msp360.loading', { defaultValue: 'Loading companies…' })}
          </p> : mappings.length === 0 ? <p className="text-sm text-muted-foreground">
            {t('integrations.rmm.msp360.emptyCompanies', { defaultValue: 'No companies found. Test the connection, then discover companies.' })}
          </p> : list.rows.length === 0 ? <p className="text-sm text-muted-foreground">
            {t('integrations.rmm.msp360.noMatches', { defaultValue: 'No companies match your search or filter.' })}
          </p> : <DataTable id="msp360-company-mappings" columns={columns} pagination {...list.table} />}
        </SettingsList>
      </SettingsSection>

      {unresolved && unresolved.total > 0 && <SettingsSection
        title={t('integrations.rmm.msp360.unresolvedHosts', { defaultValue: 'Unresolved hosts' })}
        description={t('integrations.rmm.msp360.unresolvedHostsDescription', {
          defaultValue: 'These MSP360 computers did not join a mapped company, so Alga wrote no asset for them.',
        })}
      >
        {unresolved.hosts.length === 0 ? <p className="text-sm text-muted-foreground">
          {t('integrations.rmm.msp360.unresolvedHiddenDetails', {
            defaultValue: 'Host details need account-wide client access.',
          })}
        </p> : <>
          <DataTable id="msp360-unresolved-hosts" data={unresolved.hosts} columns={unresolvedColumns} />
          {unresolved.truncated && <p className="text-sm text-muted-foreground">
            {t('integrations.rmm.msp360.unresolvedTruncated', {
              defaultValue: 'The list is capped and may not show every unresolved host.',
            })}
          </p>}
        </>}
      </SettingsSection>}

      {credentialsSaved && settings?.isActive && <RmmDeviceSyncSettings provider="msp360" onSaved={() => void load()} />}
      {credentialsSaved && settings?.isActive && settings.integrationId
        && <RmmAlertAutomationSettings integrationId={settings.integrationId} provider="msp360" />}
      {credentialsSaved && settings?.isActive && <SettingsSection
        title={t('integrations.rmm.msp360.conditions', { defaultValue: 'Condition alerts' })}
        description={t('integrations.rmm.msp360.conditionsDescription', {
          defaultValue: 'Conditions are derived from the MSP360 summary feed. Unknown or stale provider states are treated as uncertain, not healthy.',
        })}
      >
        {ALERT_SIGNALS.map(signal => {
          const value = alertDraft?.[signal.id] ?? { enabled: false, graceMinutes: 0 };
          return <div key={signal.id} className="flex flex-wrap items-center justify-between gap-toolbar">
            <SettingsSwitchField
              id={`msp360-signal-${signal.id}`}
              checked={value.enabled}
              disabled={busy || !alertDraft}
              onCheckedChange={checked => setAlertDraft(draft => draft && ({
                ...draft,
                [signal.id]: { ...value, enabled: checked },
              }))}
              label={t(`integrations.rmm.msp360.signals.${signal.id}.label`, { defaultValue: signal.label })}
              help={t(`integrations.rmm.msp360.signals.${signal.id}.help`, { defaultValue: signal.help })}
            />
            <div className="flex items-center gap-toolbar">
              <Label htmlFor={`msp360-grace-${signal.id}`} className="whitespace-nowrap text-sm text-muted-foreground">
                {t('integrations.rmm.msp360.graceMinutes', { defaultValue: 'Grace (minutes)' })}
              </Label>
              <NumericInput
                id={`msp360-grace-${signal.id}`}
                maxDecimals={0}
                min={0}
                max={MSP360_GRACE_MINUTES_MAX}
                value={value.graceMinutes}
                disabled={busy || !alertDraft || !value.enabled}
                onChange={minutes => setAlertDraft(draft => draft && ({
                  ...draft,
                  [signal.id]: { ...value, graceMinutes: minutes ?? 0 },
                }))}
              />
            </div>
          </div>;
        })}
        <SettingsRow>
          <Button id="msp360-save-alerts" disabled={busy || !alertDraft}
            onClick={() => void perform(() => updateMsp360AlertSettings({ signals: alertDraft ?? {} }),
              () => t('integrations.rmm.msp360.alertsSaved', { defaultValue: 'Condition settings saved.' }))}>
            <Save className="mr-toolbar h-4 w-4" aria-hidden="true" />
            {t('integrations.rmm.msp360.saveAlerts', { defaultValue: 'Save condition settings' })}
          </Button>
          <Button id="msp360-check-alerts" variant="outline" disabled={busy}
            onClick={() => void perform(runMsp360AlertCheck, data => [
              t('integrations.rmm.msp360.alertsChecked', {
                defaultValue: 'Condition check complete: {{opened}} ticket(s) opened, {{resolved}} resolved.',
                opened: data.opened,
                resolved: data.resolved,
              }),
              data.recorded > 0 ? t('integrations.rmm.msp360.alertsCheckedRecorded', {
                defaultValue: '{{count}} condition(s) were recorded without a ticket because no alert rule matched them.',
                count: data.recorded,
              }) : '',
            ].filter(Boolean).join(' '))}>
            <RefreshCw className="mr-toolbar h-4 w-4" aria-hidden="true" />
            {t('integrations.rmm.msp360.checkAlerts', { defaultValue: 'Check conditions now' })}
          </Button>
        </SettingsRow>
      </SettingsSection>}
    </SettingsSections>
    {renderQuickAddClient(quickAddClientProps) ?? <QuickAddClient {...quickAddClientProps} />}
    <RmmOrganizationClientChangeDialog
      mappingId={move?.mapping.mapping_id ?? null}
      pendingClientName={move ? pendingClients[move.clientId]?.client_name ??
        t('integrations.rmm.msp360.selectedClient', { defaultValue: 'the selected client' }) : null}
      isOpen={Boolean(move)}
      onCancel={() => { if (!busy) setMove(null); }}
      isConfirming={busy}
      onConfirm={() => {
        if (move) void saveMapping(move.mapping, move.clientId).then(saved => { if (saved) setMove(null); });
      }}
    />
  </>;
}
