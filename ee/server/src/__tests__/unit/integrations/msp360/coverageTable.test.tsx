// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
  sync: vi.fn(),
  setColumns: vi.fn(),
  columns: {} as Record<string, boolean>,
  menu: null as any,
}));

vi.mock('../../../../lib/actions/integrations/msp360MarketplaceActions', () => ({
  loadMsp360MarketplaceCoverageAction: h.load,
  saveMsp360MarketplaceCoverageAction: h.save,
  syncMsp360MarketplaceNowAction: h.sync,
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: h.columns, setValue: h.setColumns }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const english = JSON.parse(fs.readFileSync(
    path.resolve(__dirname, '../../../../../../../server/public/locales/en/msp/integrations.json'),
    'utf8',
  ));
  const lookup = (key: string) => key.split('.').reduce<any>((node, part) => node?.[part], english);
  return {
    useFormatters: () => ({ formatDate: (value: string) => `date(${value})` }),
    useTranslation: () => ({
      t: (key: string, options: any) => {
        const text = lookup(key);
        return String(typeof text === 'string' ? text : options?.defaultValue ?? key)
          .replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
      },
    }),
  };
});
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ variant: _variant, children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ size: _size, checked, onCheckedChange, ...props }: any) => (
    <input type="checkbox" role="switch" checked={checked} onChange={event => onCheckedChange(event.target.checked)} {...props} />
  ),
}));
vi.mock('@alga-psa/list-views/components', () => ({
  ListViewMenu: (props: any) => {
    h.menu = props;
    return <div id={props.id} />;
  },
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns, columnVisibility }: any) => {
    const shown = columns.filter((column: any) => columnVisibility?.[column.id] !== false);
    return (
      <table id={id}>
        <thead><tr>{shown.map((column: any) => <th key={column.id}>{column.title}</th>)}</tr></thead>
        <tbody>
          {data.map((row: any) => (
            <tr key={row.id}>
              {shown.map((column: any) => <td key={column.id}>{column.render(row[column.dataIndex], row)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    );
  },
}));
vi.mock('@alga-psa/ui/components/SettingsSection', () => ({
  SettingsSection: ({ title, actions, children }: any) => <section><h2>{title}</h2>{actions}{children}</section>,
  SettingsRow: ({ children }: any) => <div>{children}</div>,
  SettingsPart: ({ title, children }: any) => <div><h3>{title}</h3>{children}</div>,
  SettingsFacts: ({ children }: any) => <dl>{children}</dl>,
  SettingsFact: ({ label, children }: any) => <div>{label}: {children}</div>,
}));

import Msp360CoverageTable from '../../../../components/settings/integrations/Msp360CoverageTable';

const view = (overrides: Record<string, unknown> = {}) => ({
  success: true,
  data: {
    connection: { connectionId: 'conn-1', status: 'active', updatedAt: '2026-05-01T10:00:00.000Z', version: 'v' },
    coverage: {
      version: 1,
      defaults: { license: {}, storage: {} },
      companies: { 'c-1': { license: {}, storage: { Local: true } }, 'c-2': { license: {}, storage: {} } },
      autoBind: false,
    },
    discovery: {
      version: 1,
      observedAt: '2026-05-01T09:00:00.000Z',
      companies: [
        { companyId: 'c-2', companyName: 'Beta', licenseTypes: ['Server'], storageTypes: [] },
        { companyId: 'c-1', companyName: 'Alpha', licenseTypes: ['Server'], storageTypes: ['Local'] },
      ],
      licenseTypes: ['Desktop', 'Server'],
      storageTypes: ['Local'],
    },
    rmmConfigured: true,
    companyClients: { 'c-1': { clientId: 'client-1', clientName: 'Alpha Client' } },
    canUpdate: true,
    ...overrides,
  },
});

const switchFor = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;

beforeEach(() => {
  h.columns = {};
  h.menu = null;
  h.load.mockResolvedValue(view());
  h.save.mockResolvedValue({ success: true, data: view().data });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MSP360 coverage table', () => {
  it('leaves automatic binding off by default and submits the explicit choice for an authorized operator', async () => {
    h.load.mockResolvedValue(view({ canAutoBind: true }));
    render(<Msp360CoverageTable credentialsReady />);
    const toggle = await screen.findByLabelText('Automatically bind matching contract lines') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(button('msp360-marketplace-coverage-save'));
    await waitFor(() => expect(h.save).toHaveBeenCalledWith(expect.objectContaining({
      coverage: expect.objectContaining({ autoBind: true }),
    })));
  });

  it('lets a settings editor revoke automatic binding but not expand its coverage or re-enable it', async () => {
    h.load.mockResolvedValue(view({ canAutoBind: false, coverage: { ...view().data.coverage, autoBind: true } }));
    render(<Msp360CoverageTable credentialsReady />);
    const toggle = await screen.findByLabelText('Automatically bind matching contract lines') as HTMLInputElement;
    expect(switchFor('Bill Server for Alpha').disabled).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.disabled).toBe(true);
    expect(switchFor('Bill Server for Alpha').disabled).toBe(false);
    fireEvent.click(button('msp360-marketplace-coverage-save'));
    await waitFor(() => expect(h.save).toHaveBeenCalledWith(expect.objectContaining({
      coverage: expect.objectContaining({ autoBind: false }),
    })));
  });

  it('shows a switch per used type and keeps unmapped companies read-only', async () => {
    render(<Msp360CoverageTable credentialsReady />);

    expect((await screen.findByLabelText('Bill Server for Alpha') as HTMLInputElement).disabled).toBe(false);
    expect(switchFor('Bill Local for Alpha').checked).toBe(true);
    expect(switchFor('Bill Server for Beta').disabled).toBe(true);
    expect(switchFor('Automatically bind matching contract lines').disabled).toBe(true);
    expect(screen.getByText('Client: Alpha Client')).toBeTruthy();
    expect(screen.getByText('Unmapped')).toBeTruthy();
    expect(screen.queryByLabelText('Bill Desktop for Alpha')).toBeNull();

    const { catalog, value, onChange } = h.menu.columns;
    expect(h.menu.id).toBe('msp360-marketplace-coverage-view-picker');
    expect(catalog.columns.find((column: any) => column.id === 'license-desktop'))
      .toMatchObject({ label: 'Desktop (License, not in use)', hiddenByDefault: true });
    expect(catalog.columns.find((column: any) => column.id === 'license-server'))
      .toMatchObject({ label: 'Server (License)', hiddenByDefault: false });
    expect(value.columnVisibility).toMatchObject({ 'license-desktop': false, 'license-server': true });

    act(() => onChange({ ...value, columnVisibility: { ...value.columnVisibility, 'license-desktop': true } }));
    expect(h.setColumns.mock.calls[0][0]({})).toEqual({ 'license-desktop': true });
  });

  it('shows a column the user turned on even though no company uses it, and goes back to the defaults', async () => {
    h.columns = { 'license-desktop': true, 'storage-local': false };
    render(<Msp360CoverageTable credentialsReady />);

    expect(await screen.findByLabelText('Bill Desktop for Alpha')).toBeTruthy();
    expect(screen.queryByLabelText('Bill Local for Alpha')).toBeNull();
    act(() => h.menu.columns.onChange(undefined));
    expect(h.setColumns.mock.calls[0][0](h.columns)).toEqual({});
  });

  it('has no column menu before the first sync found any type', async () => {
    h.load.mockResolvedValue(view({
      connection: null,
      discovery: null,
      coverage: { version: 1, defaults: { license: {}, storage: {} }, companies: {}, autoBind: false },
    }));
    render(<Msp360CoverageTable credentialsReady />);

    expect(await screen.findByText(/Nothing has been synced yet\./)).toBeTruthy();
    expect(h.menu).toBeNull();
  });

  it('blocks Sync now while changes are unsaved and saves against the loaded version', async () => {
    render(<Msp360CoverageTable credentialsReady />);
    fireEvent.click(await screen.findByLabelText('Bill Server for Alpha'));

    expect(button('msp360-marketplace-sync-now').disabled).toBe(true);
    expect(screen.getByText('Save or discard coverage changes before syncing.')).toBeTruthy();
    fireEvent.click(button('msp360-marketplace-coverage-save'));

    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(h.save).toHaveBeenCalledWith({
      coverage: expect.objectContaining({
        companies: { 'c-1': { license: { Server: true }, storage: { Local: true } }, 'c-2': { license: {}, storage: {} } },
      }),
      expectedUpdatedAt: '2026-05-01T10:00:00.000Z',
      expectedVersion: 'v',
    });
    expect(await screen.findByText('Coverage saved.')).toBeTruthy();
    expect(h.load).toHaveBeenCalledTimes(2);
    expect(button('msp360-marketplace-sync-now').disabled).toBe(false);
  });

  it('shows a save conflict and reloads what the server holds', async () => {
    h.save.mockResolvedValue({ success: false, error: 'The MSP360 coverage changed since this page loaded.' });
    render(<Msp360CoverageTable credentialsReady />);
    fireEvent.click(await screen.findByLabelText('Bill Server for Alpha'));
    fireEvent.click(button('msp360-marketplace-coverage-save'));

    expect(await screen.findByText('The MSP360 coverage changed since this page loaded.')).toBeTruthy();
    await waitFor(() => expect(switchFor('Bill Server for Alpha').checked).toBe(false));
  });

  it('runs Sync now and reports the outcome with company names and labels', async () => {
    h.sync.mockResolvedValue({
      success: true,
      data: {
        connectionId: 'conn-1',
        created: false,
        observedAt: '2026-05-01T10:00:00.000Z',
        completed: true,
        runs: [],
        discovery: { companies: 2, newCompanies: 1, licenseTypes: 2, storageTypes: 1 },
        pools: [{ status: 'allocated' }, { status: 'held' }],
        unmappedPools: [],
        quantities: [{ status: 'applied', error: null }, { status: 'held', error: null }],
        automaticBindingsCreated: 2,
        warnings: [
          { code: 'binding_review', params: { type: 'Server', companyId: 'c-2' } },
          { code: 'storage_company_held', params: { storageType: 'Local', measure: 'storage_current', companyId: 'c-1' } },
          { code: 'run_truncated', params: { streamKey: 'usage' } },
        ],
      },
    });
    render(<Msp360CoverageTable credentialsReady />);
    await screen.findByLabelText('Bill Server for Alpha');
    fireEvent.click(button('msp360-marketplace-sync-now'));

    expect(await screen.findByText('Sync finished.')).toBeTruthy();
    expect(h.sync).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Pools applied: 1')).toBeTruthy();
    expect(screen.getByText('Contract lines updated: 1')).toBeTruthy();
    expect(screen.getByText('Contract lines linked: 2')).toBeTruthy();
    expect(screen.getByText('Review the contract line for Server at Beta. No automatic link was made.')).toBeTruthy();
    expect(screen.getByText(
      'Local (current storage) for Alpha kept its previous value because MSP360 did not report it completely.',
    )).toBeTruthy();
    expect(screen.getByText('Storage usage stopped at the page limit, so some records were not read.')).toBeTruthy();
  });

  it('explains why Sync now is off without credentials, and before the first sync shows no table', async () => {
    h.load.mockResolvedValue(view({ connection: null, discovery: null, rmmConfigured: false }));
    render(<Msp360CoverageTable credentialsReady={false} />);

    expect(await screen.findByText('Save the backup API credentials above before syncing.')).toBeTruthy();
    expect(screen.getByText(/Nothing has been synced yet\./)).toBeTruthy();
    expect(screen.getByText(/MSP360 RMM is not set up/)).toBeTruthy();
    expect(button('msp360-marketplace-sync-now').disabled).toBe(true);
    expect(document.getElementById('msp360-marketplace-coverage-table')).toBeNull();
    expect(button('msp360-marketplace-coverage-save')).toBeNull();
  });
});
