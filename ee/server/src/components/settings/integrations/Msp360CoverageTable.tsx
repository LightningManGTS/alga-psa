'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, RotateCcw, Save, Settings2 } from 'lucide-react';
import type { ColumnDefinition } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@alga-psa/ui/components/DropdownMenu';
import { SettingsFact, SettingsFacts, SettingsPart, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import {
  loadMsp360MarketplaceCoverageAction,
  saveMsp360MarketplaceCoverageAction,
  syncMsp360MarketplaceNowAction,
} from '../../../lib/actions/integrations/msp360MarketplaceActions';
import type { Msp360Coverage, Msp360CoverageKind } from '../../../lib/integrations/msp360/marketplace/coverage';
import type { Msp360MarketplaceStreamKey, Msp360StorageMeasure } from '../../../lib/integrations/msp360/marketplace/records';
import type { Msp360MarketplaceSettingsView } from '../../../lib/integrations/msp360/marketplace/settings';
import type { Msp360MarketplaceSyncSummary, Msp360SyncWarning } from '../../../lib/integrations/msp360/marketplace/sync';
import {
  MSP360_COVERAGE_COLUMNS_PREF_KEY,
  MSP360_COVERAGE_COMPANY_COLUMN_ID,
  isMsp360StorageMeasure,
  isMsp360StreamKey,
  msp360CoverageCell,
  msp360CoverageColumnVisibility,
  msp360CoverageColumns,
  msp360CoverageEqual,
  msp360CoverageMaster,
  msp360CoverageRows,
  msp360SyncCounts,
  setMsp360CoverageCell,
  setMsp360CoverageMaster,
  type Msp360CoverageColumn,
  type Msp360CoverageRow,
} from './msp360/msp360CoverageModel';

type Result<R> = { success: true; data: R } | { success: false; error: string };
type View = Msp360MarketplaceSettingsView & { canUpdate: boolean; canAutoBind: boolean };

/**
 * Per-company coverage inside the MSP360 Marketplace card: one row per MSP360
 * company, one switch column per license or storage type, a master switch in
 * each column heading for companies found later, and Sync now.
 */
export default function Msp360CoverageTable({ credentialsReady, onSync }: {
  credentialsReady: boolean;
  onSync?: () => void;
}): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const { formatDate } = useFormatters();
  const [view, setView] = useState<View | null>(null);
  const [draft, setDraft] = useState<Msp360Coverage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [summary, setSummary] = useState<Msp360MarketplaceSyncSummary | null>(null);
  const { value: columnOverrides, setValue: setColumnOverrides } = useUserPreference<Record<string, boolean>>(
    MSP360_COVERAGE_COLUMNS_PREF_KEY,
    { defaultValue: {}, localStorageKey: MSP360_COVERAGE_COLUMNS_PREF_KEY, debounceMs: 300 },
  );

  const load = useCallback(async () => {
    const result = await loadMsp360MarketplaceCoverageAction();
    if (result.success === false) throw new Error(result.error);
    setLoadFailed(false);
    setView(result.data);
    setDraft(result.data.coverage);
  }, []);

  const failed = useCallback(() => t('integrations.marketplace.msp360.operationError', {
    defaultValue: 'The operation failed. Please try again.',
  }), [t]);

  useEffect(() => {
    void load().catch((cause: unknown) => {
      if (cause instanceof Error && cause.message) setError(cause.message);
      else setLoadFailed(true);
    });
  }, [load]);

  async function perform<R>(work: () => Promise<Result<R>>, done: (data: R) => string | null): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await work();
      if (result.success === false) setError(result.error);
      else setMessage(done(result.data));
      await load();
    } catch {
      setError(failed());
    } finally {
      setBusy(false);
    }
  }

  const columns = useMemo(() => (view && draft ? msp360CoverageColumns(view.discovery, draft) : []), [view, draft]);
  const rows = useMemo(() => (view ? msp360CoverageRows(view.discovery, view.companyClients) : []), [view]);
  const visibility = useMemo(() => msp360CoverageColumnVisibility(columns, columnOverrides), [columns, columnOverrides]);
  const hasColumnOverrides = Object.keys(columnOverrides).length > 0;
  const dirty = Boolean(view && draft && !msp360CoverageEqual(draft, view.coverage));
  const editable = Boolean(view?.canUpdate && view.connection && (!draft?.autoBind || view.canAutoBind)) && !busy;
  const companyNames = useMemo(
    () => new Map((view?.discovery?.companies ?? []).map((company) => [company.companyId, company.companyName || company.companyId])),
    [view],
  );

  const kindLabel = (kind: Msp360CoverageKind) => (kind === 'license'
    ? t('integrations.marketplace.msp360.coverage.kind.license', { defaultValue: 'License' })
    : t('integrations.marketplace.msp360.coverage.kind.storage', { defaultValue: 'Storage' }));
  const streamLabel = (key: Msp360MarketplaceStreamKey) => ({
    balances: t('integrations.marketplace.msp360.coverage.streams.balances', { defaultValue: 'License balances' }),
    assignments: t('integrations.marketplace.msp360.coverage.streams.assignments', { defaultValue: 'License assignments' }),
    usage: t('integrations.marketplace.msp360.coverage.streams.usage', { defaultValue: 'Storage usage' }),
    storage_pools: t('integrations.marketplace.msp360.coverage.streams.storage_pools', { defaultValue: 'Storage accounts' }),
  })[key];
  const measureLabel = (measure: Msp360StorageMeasure) => (measure === 'storage_current'
    ? t('integrations.marketplace.msp360.coverage.measures.storage_current', { defaultValue: 'current storage' })
    : t('integrations.marketplace.msp360.coverage.measures.storage_monthly', { defaultValue: 'monthly storage' }));

  const warningText = (warning: Msp360SyncWarning): string => {
    const params: Record<string, string | number> = { ...warning.params };
    if (typeof params.companyId === 'string') params.companyId = companyNames.get(params.companyId) ?? params.companyId;
    if (isMsp360StreamKey(params.streamKey)) params.streamKey = streamLabel(params.streamKey);
    if (isMsp360StorageMeasure(params.measure)) params.measure = measureLabel(params.measure);
    return t(`integrations.marketplace.msp360.coverage.warnings.${warning.code}`, { defaultValue: warning.code, ...params });
  };

  const setColumnVisible = (columnId: string, visible: boolean) =>
    setColumnOverrides((current) => ({ ...current, [columnId]: visible }));

  const toggleColumn = (column: Msp360CoverageColumn): ColumnDefinition<Msp360CoverageRow> => ({
    id: column.id,
    dataIndex: 'id',
    sortable: false,
    minWidth: '120px',
    title: (
      <span className="inline-flex items-center gap-2">
        <span>{column.type}</span>
        <span className="text-xs font-normal text-muted-foreground">{kindLabel(column.kind)}</span>
        <Switch
          id={`msp360-marketplace-coverage-master-${column.id}`}
          size="sm"
          checked={draft ? msp360CoverageMaster(draft, column) : false}
          disabled={!editable}
          onCheckedChange={(checked) => setDraft((current) => current && setMsp360CoverageMaster(current, column, checked))}
          aria-label={t('integrations.marketplace.msp360.coverage.masterLabel', {
            defaultValue: 'Turn {{type}} on for companies found later',
            type: column.type,
          })}
        />
      </span>
    ),
    render: (_value: unknown, row: Msp360CoverageRow) => (
      <Switch
        id={`msp360-marketplace-coverage-${column.id}-${row.companyId}`}
        size="sm"
        checked={draft ? msp360CoverageCell(draft, row.companyId, column) : false}
        disabled={!editable || !row.mapped}
        onCheckedChange={(checked) => setDraft((current) => current && setMsp360CoverageCell(current, row.companyId, column, checked))}
        aria-label={t('integrations.marketplace.msp360.coverage.cellLabel', {
          defaultValue: 'Bill {{type}} for {{company}}',
          type: column.type,
          company: row.companyName,
        })}
      />
    ),
  });

  const tableColumns: ColumnDefinition<Msp360CoverageRow>[] = [
    {
      id: MSP360_COVERAGE_COMPANY_COLUMN_ID,
      title: t('integrations.marketplace.msp360.coverage.companyColumn', { defaultValue: 'MSP360 company' }),
      dataIndex: 'companyName',
      keep: 'always',
      minWidth: '200px',
      render: (_value: unknown, row: Msp360CoverageRow) => (
        <div className="min-w-0">
          <div className="text-sm font-medium">{row.companyName}</div>
          {row.mapped
            ? <div className="text-xs text-muted-foreground">
              {t('integrations.marketplace.msp360.coverage.mappedTo', { defaultValue: 'Client: {{client}}', client: row.clientName })}
            </div>
            : <Badge variant="warning" size="sm" title={t('integrations.marketplace.msp360.coverage.unmappedHelp', {
              defaultValue: 'Map this company to a client in MSP360 RMM to bill it.',
            })}>
              {t('integrations.marketplace.msp360.coverage.unmapped', { defaultValue: 'Unmapped' })}
            </Badge>}
        </div>
      ),
    },
    ...columns.map(toggleColumn),
  ];

  const syncBlocked = !credentialsReady || dirty || !view?.canUpdate;
  const shownError = error ?? (loadFailed
    ? t('integrations.marketplace.msp360.coverage.loadError', { defaultValue: 'Unable to load MSP360 coverage.' })
    : null);
  const counts = summary ? msp360SyncCounts(summary) : null;
  const runFailures = summary?.runs.filter((run) => run.failureMessage) ?? [];
  const warnings = summary ? [...new Set(summary.warnings.map(warningText))] : [];

  const columnsMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button id="msp360-marketplace-columns-trigger" variant="outline" className="flex items-center gap-1.5" disabled={columns.length === 0}>
          <Settings2 className="h-4 w-4" aria-hidden="true" />
          {t('integrations.marketplace.msp360.coverage.columns.trigger', { defaultValue: 'Columns' })}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72 p-0">
        <div className="border-b border-[rgb(var(--color-border-200))] px-3 py-2">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[rgb(var(--color-text-400))]">
            {t('integrations.marketplace.msp360.coverage.columns.title', { defaultValue: 'Columns' })}
          </div>
        </div>
        <div className="max-h-[260px] overflow-y-auto py-1">
          {columns.map((column) => (
            <div key={column.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <Checkbox
                id={`msp360-marketplace-column-toggle-${column.id}`}
                checked={visibility[column.id] !== false}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) => setColumnVisible(column.id, event.target.checked)}
                className="m-0"
                skipRegistration
              />
              <span className="truncate">{column.type}</span>
              <span className="text-xs text-muted-foreground">{kindLabel(column.kind)}</span>
              {!column.used && <span className="text-xs text-muted-foreground">
                {t('integrations.marketplace.msp360.coverage.columns.unused', { defaultValue: 'not in use' })}
              </span>}
            </div>
          ))}
        </div>
        {hasColumnOverrides && (
          <div className="border-t border-[rgb(var(--color-border-200))] py-1">
            <Button
              type="button"
              variant="ghost"
              id="msp360-marketplace-columns-reset"
              onClick={() => setColumnOverrides({})}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-[rgb(var(--color-border-50))]"
            >
              <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {t('integrations.marketplace.msp360.coverage.columns.reset', { defaultValue: 'Reset to default columns' })}
            </Button>
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const syncButton = (
    <Button
      id="msp360-marketplace-sync-now"
      disabled={busy || syncBlocked}
      onClick={() => void perform(syncMsp360MarketplaceNowAction, (data) => {
        setSummary(data);
        if (data.completed) onSync?.();
        return null;
      })}
    >
      <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
      {t('integrations.marketplace.msp360.coverage.syncNow', { defaultValue: 'Sync now' })}
    </Button>
  );

  return (
    <SettingsSection
      id="msp360-marketplace-coverage"
      wide
      title={t('integrations.marketplace.msp360.coverage.title', { defaultValue: 'Coverage' })}
      description={t('integrations.marketplace.msp360.coverage.description', {
        defaultValue: 'Choose which MSP360 license types and storage bill into each company\'s contract lines. A switch that is off bills nothing.',
      })}
      actions={<>{columnsMenu}{syncButton}</>}
    >
      {shownError && <Alert variant="destructive"><AlertDescription>{shownError}</AlertDescription></Alert>}
      {message && <Alert variant="success" role="status"><AlertDescription>{message}</AlertDescription></Alert>}
      {!view && !shownError && <p className="text-sm text-muted-foreground">
        {t('integrations.marketplace.msp360.coverage.loading', { defaultValue: 'Loading coverage…' })}
      </p>}
      {view && !credentialsReady && <p className="text-sm text-muted-foreground">
        {t('integrations.marketplace.msp360.coverage.syncCredentials', {
          defaultValue: 'Save the backup API credentials above before syncing.',
        })}
      </p>}
      {view && !view.connection && <Alert variant="info"><AlertDescription>
        {t('integrations.marketplace.msp360.coverage.notSetUp', {
          defaultValue: 'Nothing has been synced yet. Select Sync now to find MSP360 companies, license types and storage. Every switch starts off.',
        })}
      </AlertDescription></Alert>}
      {view && !view.rmmConfigured && <Alert variant="warning"><AlertDescription>
        {t('integrations.marketplace.msp360.coverage.noRmm', {
          defaultValue: 'MSP360 RMM is not set up, so no MSP360 company is linked to a client. Nothing bills until each company is mapped in the MSP360 RMM integration.',
        })}
      </AlertDescription></Alert>}
      {view?.connection && !view.canUpdate && <p className="text-sm text-muted-foreground">
        {t('integrations.marketplace.msp360.coverage.readOnly', { defaultValue: 'You can view coverage but not change it.' })}
      </p>}
      {view?.discovery && (rows.length === 0
        ? <p className="text-sm text-muted-foreground">
          {t('integrations.marketplace.msp360.coverage.noCompanies', { defaultValue: 'The last sync found no MSP360 companies.' })}
        </p>
        : <>
          <p className="text-sm text-muted-foreground">
            {t('integrations.marketplace.msp360.coverage.asOf', {
              defaultValue: 'Companies and types as of the last sync, {{time}}.',
              time: formatDate(view.discovery.observedAt, {
                year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
              }),
            })}
            {' '}
            {t('integrations.marketplace.msp360.coverage.mastersHelp', {
              defaultValue: 'The switch in a column heading is the starting value for companies found by a later sync. It does not change companies already listed.',
            })}
          </p>
          <DataTable
            id="msp360-marketplace-coverage-table"
            data={rows}
            columns={tableColumns}
            columnVisibility={visibility}
            pagination
          />
        </>)}
      {view?.connection && draft && (
        <SettingsRow>
          <Switch
            id="msp360-marketplace-auto-bind"
            size="sm"
            checked={draft.autoBind}
            disabled={busy || !view.canUpdate || (!draft.autoBind && !view.canAutoBind)}
            aria-label={t('integrations.marketplace.msp360.coverage.autoBind', { defaultValue: 'Automatically bind matching contract lines' })}
            onCheckedChange={autoBind => setDraft(current => current && { ...current, autoBind })}
          />
          <label htmlFor="msp360-marketplace-auto-bind">
            {t('integrations.marketplace.msp360.coverage.autoBind', { defaultValue: 'Automatically bind matching contract lines' })}
          </label>
        </SettingsRow>
      )}
      {view?.connection && view.canUpdate && (
        <SettingsRow>
          <Button
            id="msp360-marketplace-coverage-save"
            disabled={busy || !dirty}
            onClick={() => void perform(
              () => saveMsp360MarketplaceCoverageAction({
                coverage: draft!, expectedUpdatedAt: view.connection!.updatedAt, expectedVersion: view.connection!.version,
              }),
              () => t('integrations.marketplace.msp360.coverage.saved', { defaultValue: 'Coverage saved.' }),
            )}
          >
            <Save className="mr-2 h-4 w-4" aria-hidden="true" />
            {t('integrations.marketplace.msp360.coverage.save', { defaultValue: 'Save coverage' })}
          </Button>
          <Button
            id="msp360-marketplace-coverage-discard"
            variant="outline"
            disabled={busy || !dirty}
            onClick={() => void perform(async () => ({ success: true as const, data: undefined }), () => null)}
          >
            {t('integrations.marketplace.msp360.coverage.discard', { defaultValue: 'Discard changes' })}
          </Button>
          {dirty && <p className="text-sm text-muted-foreground">
            {t('integrations.marketplace.msp360.coverage.unsaved', {
              defaultValue: 'Save or discard coverage changes before syncing.',
            })}
          </p>}
        </SettingsRow>
      )}
      {summary && counts && (
        <SettingsPart title={t('integrations.marketplace.msp360.coverage.summary.title', { defaultValue: 'Last sync result' })}>
          <Alert variant={summary.completed && !counts.held && !counts.failed && !counts.quantitiesFailed
            && !summary.quantities.some(q => q.status === 'held' || q.status === 'protected_period')
            && !warnings.length && !runFailures.length ? 'success' : 'warning'} role="status">
            <AlertDescription>
              {summary.completed
                ? t('integrations.marketplace.msp360.coverage.summary.complete', { defaultValue: 'Sync finished.' })
                : t('integrations.marketplace.msp360.coverage.summary.incomplete', {
                  defaultValue: 'The sync did not finish, so nothing was applied to contract lines.',
                })}
            </AlertDescription>
          </Alert>
          <SettingsFacts>
            {summary.discovery && <>
              <SettingsFact label={t('integrations.marketplace.msp360.coverage.summary.companies', { defaultValue: 'Companies' })}>
                {summary.discovery.companies}
              </SettingsFact>
              <SettingsFact label={t('integrations.marketplace.msp360.coverage.summary.newCompanies', { defaultValue: 'New companies' })}>
                {summary.discovery.newCompanies}
              </SettingsFact>
            </>}
            <SettingsFact label={t('integrations.marketplace.msp360.coverage.summary.allocated', { defaultValue: 'Pools applied' })}>
              {counts.allocated}
            </SettingsFact>
            <SettingsFact label={t('integrations.marketplace.msp360.coverage.summary.held', { defaultValue: 'Pools held at their last value' })}>
              {counts.held}
            </SettingsFact>
            <SettingsFact label={t('integrations.marketplace.msp360.coverage.summary.failed', { defaultValue: 'Pools that failed' })}>
              {counts.failed}
            </SettingsFact>
            <SettingsFact label={t('integrations.marketplace.msp360.coverage.summary.unmappedPools', {
              defaultValue: 'Pools without a Marketplace product',
            })}>
              {counts.unmappedPools}
            </SettingsFact>
            <SettingsFact label={t('integrations.marketplace.msp360.coverage.summary.quantities', { defaultValue: 'Contract lines updated' })}>
              {counts.quantitiesApplied}
            </SettingsFact>
            {summary.automaticBindingsCreated !== undefined && (
              <SettingsFact label={t('integrations.marketplace.msp360.coverage.bindingsCreated', { defaultValue: 'Contract lines linked' })}>
                {summary.automaticBindingsCreated}
              </SettingsFact>
            )}
          </SettingsFacts>
          {(runFailures.length > 0 || warnings.length > 0) && (
            <ul className="list-disc space-y-1 pl-5 text-sm" aria-label={t('integrations.marketplace.msp360.coverage.summary.warnings', {
              defaultValue: 'Warnings',
            })}>
              {runFailures.map((run) => (
                <li key={run.runId}>
                  {t('integrations.marketplace.msp360.coverage.summary.runFailed', {
                    defaultValue: '{{stream}}: {{message}}',
                    stream: streamLabel(run.streamKey),
                    message: run.failureMessage,
                  })}
                </li>
              ))}
              {warnings.map((text) => <li key={text}>{text}</li>)}
            </ul>
          )}
        </SettingsPart>
      )}
    </SettingsSection>
  );
}
