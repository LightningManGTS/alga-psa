// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  save: vi.fn(),
  test: vi.fn(),
  discover: vi.fn(),
  sync: vi.fn(),
  update: vi.fn(),
  disconnect: vi.fn(),
  saveAlerts: vi.fn(),
  checkAlerts: vi.fn(),
}));

vi.mock('../../../../lib/actions/integrations/msp360Actions', () => ({
  getMsp360Settings: h.get,
  saveMsp360Configuration: h.save,
  testMsp360ConnectionAction: h.test,
  discoverMsp360OrganizationsAction: h.discover,
  syncMsp360DevicesAction: h.sync,
  updateMsp360Mapping: h.update,
  disconnectMsp360: h.disconnect,
  updateMsp360AlertSettings: h.saveAlerts,
  runMsp360AlertCheck: h.checkAlerts,
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div role="alert">{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ variant: _variant, children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ selectedClientId, onSelect, onAddNew }: any) => <>
    <button onClick={() => onSelect(selectedClientId ? null : 'client-1')}>{selectedClientId ?? 'Select client'}</button>
    {onAddNew && <button onClick={onAddNew}>Add new client</button>}
  </>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange, placeholder, disabled, id }: any) => (
    <select id={id} aria-label={placeholder} value={value} disabled={disabled}
      onChange={event => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => <table><tbody>{data.map((row: any) => (
    <tr key={row.mapping_id}>{columns.map((column: any) => (
      <td key={column.dataIndex}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</td>
    ))}</tr>
  ))}</tbody></table>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ checked, onCheckedChange, disabled, id, ...props }: any) => (
    <input type="checkbox" role="switch" id={id} checked={Boolean(checked)} disabled={disabled}
      aria-label={props['aria-label']} onChange={event => onCheckedChange?.(event.target.checked)} />
  ),
}));
vi.mock('@alga-psa/ui/components/SettingsSection', () => ({
  SettingsSections: ({ children }: any) => <div>{children}</div>,
  SettingsSection: ({ children, title }: any) => <section><h2>{title}</h2>{children}</section>,
  SettingsField: ({ children, label, htmlFor }: any) => <div><label htmlFor={htmlFor}>{label}</label>{children}</div>,
  SettingsList: ({ children }: any) => <div>{children}</div>,
  SettingsRow: ({ children }: any) => <div>{children}</div>,
  SettingsSwitchField: ({ id, checked, onCheckedChange, disabled, label }: any) => (
    <label>{label}<input type="checkbox" role="switch" id={id} checked={checked} disabled={disabled}
      onChange={event => onCheckedChange(event.target.checked)} /></label>
  ),
}));
vi.mock('@alga-psa/ui/context', () => ({
  useQuickAddClient: () => ({ renderQuickAddClient: () => null }),
}));
vi.mock('@alga-psa/ui/hooks/useClientNames', () => ({ useClientNames: () => ({ clients: {} }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options: any) => String(options?.defaultValue ?? key)
      .replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
  useOptionalI18n: () => null,
  useFormatters: () => ({ formatDate: (value: string) => value }),
}));
vi.mock('@alga-psa/clients/components', () => ({ QuickAddClient: () => null }));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog', () => ({
  RmmOrganizationClientChangeDialog: () => null,
}));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings', () => ({
  RmmDeviceSyncSettings: () => <div>Device sync settings</div>,
}));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings', () => ({
  RmmAlertAutomationSettings: () => <div>Alert automation settings</div>,
}));

import Msp360IntegrationSettings from '../../../../components/settings/integrations/Msp360IntegrationSettings';

const alerts = {
  HOST_OFFLINE: { enabled: false, graceMinutes: 1440 },
  PENDING_REBOOT: { enabled: false, graceMinutes: 4320 },
  ACTIVE_ALERT: { enabled: false, graceMinutes: 0 },
  CRITICAL_SMART: { enabled: false, graceMinutes: 0 },
};
const data = {
  integrationId: 'integration-a',
  isActive: true,
  hasRmmToken: true,
  hasBackupUsername: true,
  hasBackupPassword: true,
  backupAuthHeader: 'Token' as const,
  settings: { requestsPerMinute: 30, softwarePerRun: 50, includePatchCounts: true, autoMapCompanies: false },
  alerts,
  mappings: [] as any[],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.get.mockResolvedValue({ success: true, data });
  h.save.mockResolvedValue({ success: true, data: { saved: true } });
  h.update.mockResolvedValue({ success: true, data: { saved: true } });
  h.saveAlerts.mockResolvedValue({ success: true, data: { saved: true } });
  h.checkAlerts.mockResolvedValue({ success: true, data: { opened: 1, recorded: 0, resolved: 2, warnings: 0 } });
});
afterEach(cleanup);

describe('MSP360 settings', () => {
  it('loads credential presence without testing, discovering, or syncing', async () => {
    render(<Msp360IntegrationSettings />);
    await screen.findByRole('button', { name: 'Test connection' });
    expect(h.test).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
    expect((screen.getByLabelText('RMM API token') as HTMLInputElement).value).toBe('');
  });

  it('requires saving edited credentials before testing the connection', async () => {
    render(<Msp360IntegrationSettings />);
    await screen.findByRole('button', { name: 'Test connection' });
    expect((screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('RMM API token'), { target: { value: 'unsaved-token' } });
    expect((screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('lets an account without MSP360 RMM test with only the Backup credentials saved', async () => {
    h.get.mockResolvedValue({ success: true, data: { ...data, hasRmmToken: false } });
    render(<Msp360IntegrationSettings />);
    const test = await screen.findByRole('button', { name: 'Test connection' });
    await waitFor(() => expect((test as HTMLButtonElement).disabled).toBe(false));
  });

  it('saves credentials and current sync settings, then clears credential inputs', async () => {
    render(<Msp360IntegrationSettings />);
    await screen.findByLabelText('RMM API token');
    fireEvent.change(screen.getByLabelText('RMM API token'), { target: { value: 'synthetic-token' } });
    fireEvent.change(screen.getByLabelText('Backup API username'), { target: { value: 'synthetic-user' } });
    fireEvent.change(screen.getByLabelText('Backup API password'), { target: { value: 'synthetic-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
    await waitFor(() => expect(h.save).toHaveBeenCalledWith({
      rmmToken: 'synthetic-token',
      backupUsername: 'synthetic-user',
      backupPassword: 'synthetic-password',
      backupAuthHeader: 'Token',
      requestsPerMinute: 30,
      softwarePerRun: 50,
      autoMapCompanies: false,
      includePatchCounts: true,
    }));
    await waitFor(() => expect((screen.getByLabelText('RMM API token') as HTMLInputElement).value).toBe(''));
    expect(h.test).not.toHaveBeenCalled();
  });

  it.each(['light', 'dark'])('saves automatic mapping separately from scheduled sync (%s)', async theme => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    render(<Msp360IntegrationSettings />);
    await screen.findByText('Device sync settings');
    const toggle = screen.getByRole('switch', { name: 'Automatically map companies' }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
    await waitFor(() => expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ autoMapCompanies: true })));
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    document.documentElement.classList.remove('dark');
  });

  it('saves software inventories per run as a number and keeps the stored value when the field is cleared', async () => {
    h.get.mockResolvedValue({ success: true, data: { ...data, settings: { ...data.settings, softwarePerRun: 120 } } });
    render(<Msp360IntegrationSettings />);
    const field = await screen.findByLabelText('Software inventories per scheduled run');
    await waitFor(() => expect((field as HTMLInputElement).value).toBe('120'));
    fireEvent.change(field, { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
    await waitFor(() => expect(h.save).toHaveBeenLastCalledWith(expect.objectContaining({ softwarePerRun: 75 })));
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
    await waitFor(() => expect(h.save).toHaveBeenLastCalledWith(expect.objectContaining({ softwarePerRun: 120 })));
  });

  it('shows shared sync and automation settings only while connected', async () => {
    render(<Msp360IntegrationSettings />);
    await screen.findByText('Device sync settings');
    expect(screen.getByText('Alert automation settings')).toBeTruthy();
    cleanup();
    h.get.mockResolvedValue({ success: true, data: { ...data, isActive: false } });
    render(<Msp360IntegrationSettings key="inactive" />);
    await waitFor(() => expect(screen.queryByText('Device sync settings')).toBeNull());
  });

  it.each(['light', 'dark'])('makes a manual selection eligible without starting a sync (%s)', async theme => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    const mapping = {
      mapping_id: 'mapping-1',
      client_id: null,
      external_organization_name: 'Synthetic company',
      external_organization_id: 'company-1',
      contact_assignment_mode: 'off',
      auto_sync_assets: false,
      last_synced_at: null,
    };
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [mapping] } });
    render(<Msp360IntegrationSettings />);
    const sync = await screen.findByRole('button', { name: 'Sync devices now' });
    expect((sync as HTMLButtonElement).disabled).toBe(true);
    const select = await screen.findByRole('button', { name: 'Select client' });
    expect(h.update).not.toHaveBeenCalled();
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [
      { ...mapping, client_id: 'client-1', auto_sync_assets: true },
    ] } });
    fireEvent.click(select);
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({
      mappingId: 'mapping-1', clientId: 'client-1', expectedClientId: null, autoSyncAssets: true,
    }));
    await waitFor(() => expect((sync as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(await screen.findByRole('button', { name: 'client-1' }));
    expect(h.update).toHaveBeenLastCalledWith(expect.objectContaining({
      clientId: null, expectedClientId: 'client-1', autoSyncAssets: false,
    }));
    expect(h.sync).not.toHaveBeenCalled();
    document.documentElement.classList.remove('dark');
  });

  it('offers condition signals defaulted off and saves the configured grace period', async () => {
    render(<Msp360IntegrationSettings />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Host offline' }));
    fireEvent.change(screen.getByLabelText('Grace (minutes)', { selector: '#msp360-grace-HOST_OFFLINE' }), {
      target: { value: '60' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save condition settings' }));
    await waitFor(() => expect(h.saveAlerts).toHaveBeenCalledWith({
      signals: {
        ...alerts,
        HOST_OFFLINE: { enabled: true, graceMinutes: 60 },
      },
    }));
  });

  it('lists unresolved hosts after a sync, and only counts them for a client-scoped operator', async () => {
    const mapping = {
      mapping_id: 'mapping-1',
      client_id: 'client-1',
      external_organization_name: 'Synthetic company',
      external_organization_id: 'company-1',
      contact_assignment_mode: 'off',
      auto_sync_assets: true,
      last_synced_at: null,
    };
    const result = {
      created: 0, updated: 0, failed: 0, softwareFailed: 0, unmapped: 2, unmappedReportTruncated: true,
      unmappedHosts: [{
        hid: 'hid-1', name: 'SYNTH-PC', os: null, available: false, lastSeenAt: null, reason: 'unresolved_company',
      }],
    };
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [mapping] } });
    h.sync.mockResolvedValue({ success: true, data: result });
    render(<Msp360IntegrationSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sync devices now' }));
    expect(await screen.findByText('SYNTH-PC')).toBeTruthy();
    expect(screen.getByText('Its MSP360 company could not be matched to one client.')).toBeTruthy();
    expect(screen.getByText(/list is capped/)).toBeTruthy();

    cleanup();
    h.sync.mockResolvedValue({ success: true, data: { ...result, unmappedHosts: [], unmappedReportTruncated: false } });
    render(<Msp360IntegrationSettings key="client-scoped" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sync devices now' }));
    expect(await screen.findByText('Host details need account-wide client access.')).toBeTruthy();
    expect(screen.queryByText('SYNTH-PC')).toBeNull();
  });

  it('says when disconnecting kept the credentials for another MSP360 integration', async () => {
    h.disconnect.mockResolvedValue({ success: true, data: { disconnected: true, credentialsRemoved: false } });
    render(<Msp360IntegrationSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByText(/credentials were kept because another MSP360 integration still uses them/))
      .toBeTruthy();
  });
});
