// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Msp360PricingView } from 'server/src/lib/api/schemas/msp360Pricing';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  save: vi.fn(),
  test: vi.fn(),
  prices: vi.fn(),
  savePrice: vi.fn(),
}));

vi.mock('../../../../lib/actions/integrations/msp360PricingActions', () => ({
  loadMsp360PricingAction: h.prices,
  saveMsp360PricingAction: h.savePrice,
}));
vi.mock('../../../../lib/actions/integrations/msp360ConnectionActions', () => ({
  getMsp360ConnectionAction: h.get,
  saveMsp360ConnectionAction: h.save,
}));
vi.mock('../../../../lib/actions/integrations/msp360MarketplaceActions', () => ({
  testMsp360MarketplaceConnectionAction: h.test,
}));
vi.mock('../../../../components/settings/integrations/Msp360CoverageTable', () => ({
  default: ({ credentialsReady }: { credentialsReady: boolean }) => (
    <div data-testid="coverage-table" data-credentials-ready={String(credentialsReady)} />
  ),
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div role="alert">{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ variant: _variant, children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange, placeholder, disabled, id }: any) => (
    <select id={id} aria-label={placeholder} value={value} disabled={disabled}
      onChange={event => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/SettingsSection', () => ({
  SettingsSections: ({ children }: any) => <div>{children}</div>,
  SettingsSection: ({ children, title }: any) => <section><h2>{title}</h2>{children}</section>,
  SettingsField: ({ children, label, htmlFor }: any) => <div><label htmlFor={htmlFor}>{label}</label>{children}</div>,
  SettingsRow: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useFormatters: () => ({ formatDate: (value: string) => value }),
  useTranslation: () => ({
    t: (key: string, options: any) => String(options?.defaultValue ?? key)
      .replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}));

import Msp360MarketplaceSettings from '../../../../components/settings/integrations/Msp360MarketplaceSettings';
import Msp360Pricing from '../../../../components/settings/integrations/msp360/Msp360Pricing';
import { MSP360_MARKETPLACE_CARD } from '../../../../components/settings/integrations/msp360MarketplaceCard';

const status = (overrides: Record<string, unknown> = {}) => ({
  success: true,
  data: {
    hasRmmToken: true,
    hasBackupUsername: true,
    hasBackupPassword: true,
    backupAuthHeader: 'Token',
    requestsPerMinute: 30,
    version: 'v1',
    consumers: { rmm: true, marketplace: false },
    ...overrides,
  },
});

beforeEach(() => {
  h.prices.mockResolvedValue({ success: false, status: 403, error: 'Forbidden' });
  h.get.mockResolvedValue(status());
  h.save.mockResolvedValue({ success: true, data: { status: status().data, credentialsChanged: true } });
  h.test.mockResolvedValue({ success: true, data: { companies: 3 } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MSP360 Marketplace card', () => {
  const view: Msp360PricingView = {
    canUpdate: true, observedAt: null, serviceTypes: [{ id: 'type-1', name: 'Backup' }],
    licenses: [{
      licenseType: 'Desktop', version: 'v1', scope: 'customer', syncedQuantity: 6, estimate: null, productId: null,
      active: null, history: [], supplierOfferId: null,
    }],
  };

  it('previews the exact unit quote, submits a complete tier and preserves the draft on a stale save', async () => {
    h.prices.mockResolvedValue({ success: true, data: view });
    h.savePrice.mockResolvedValue({ success: false, status: 409, error: 'Conflict' });
    const { container } = render(<Msp360MarketplaceSettings />);
    await screen.findByText('Desktop');
    const control = (id: string) => container.querySelector<HTMLInputElement>(`#msp360-price-${id}`)!;
    const change = (id: string, value: string) => fireEvent.change(control(id), { target: { value } });
    change('currency', 'EUR');
    change('service-type', 'type-1');
    change('list', '120');
    fireEvent.click(control('add'));
    change('tier-0-min', '5');
    change('tier-0-discount', '25');
    change('tier-0-cost', '89.99999');
    expect(screen.getByText(/7\.499999 EUR/)).toBeTruthy();
    fireEvent.click(control('save'));
    await screen.findByText('integrations.marketplace.msp360.pricing.conflict');
    expect(control('list').value).toBe('120');
    expect(h.savePrice).toHaveBeenCalledWith({
      licenseType: 'Desktop', expectedVersion: 'v1', serviceTypeId: 'type-1',
      quote: {
        currency: 'EUR', period: 'annual', effectiveFrom: expect.any(String), listUnitCost: '120',
        tiers: [{ minimum: 5, discountPercent: 25, quotedUnitCost: '89.99999' }],
      },
    });
    fireEvent.click(control('reload'));
    await waitFor(() => expect(control('list').value).toBe(''));
  });

  it('refreshes quantities after a concurrent pricing save rather than replacing the newer snapshot', async () => {
    const saved = { ...view, licenses: [{ ...view.licenses[0], version: 'v2', productId: 'created' }] };
    const synced = { ...view, licenses: [{ ...saved.licenses[0], syncedQuantity: 12, version: 'v3' }] };
    h.prices.mockResolvedValueOnce({ success: true, data: view }).mockResolvedValueOnce({ success: true, data: synced });
    let finishSave!: () => void;
    h.savePrice.mockReturnValueOnce(new Promise(resolve => {
      finishSave = () => resolve({ success: true, data: saved });
    }));
    const { container, rerender } = render(<Msp360Pricing credentialsReady syncRevision={0} />);
    await screen.findByText('Desktop');
    fireEvent.change(container.querySelector('#msp360-price-currency')!, { target: { value: 'EUR' } });
    fireEvent.change(container.querySelector('#msp360-price-list')!, { target: { value: '120' } });
    fireEvent.click(container.querySelector('#msp360-price-save')!);
    rerender(<Msp360Pricing credentialsReady syncRevision={1} />);
    expect(h.prices).toHaveBeenCalledTimes(1);
    finishSave();
    expect(await screen.findByText(/pricing.synced: 12/)).toBeTruthy();
    expect(screen.getByText(/pricing.linked: created/)).toBeTruthy();
  });

  it('does not offer pricing mutations to a read-only operator', async () => {
    h.prices.mockResolvedValue({ success: true, data: { ...view, canUpdate: false } });
    const { container } = render(<Msp360MarketplaceSettings />);
    await screen.findByText('Desktop');
    expect(container.querySelector<HTMLInputElement>('#msp360-price-list')?.disabled).toBe(true);
    expect(container.querySelector('#msp360-price-save')).toBeNull();
    expect(container.querySelector('#msp360-price-add')).toBeNull();
  });

  it('shows only the Backup credentials, names the other integration using them and renders the core slot below', async () => {
    render(<Msp360MarketplaceSettings><p>Core sources panel</p></Msp360MarketplaceSettings>);
    await waitFor(() => expect(h.get).toHaveBeenCalledWith('marketplace'));
    expect(await screen.findByLabelText('Backup API password')).toBeTruthy();
    expect(screen.queryByLabelText('RMM API token')).toBeNull();
    expect(screen.getByText(/Also in use by RMM\./)).toBeTruthy();
    expect(screen.getByText('Core sources panel')).toBeTruthy();
  });

  it('renders nothing extra when the core passes no slot', async () => {
    const { container } = render(<Msp360MarketplaceSettings />);
    await screen.findByLabelText('Backup API password');
    expect(container.querySelectorAll('section')).toHaveLength(1);
  });

  it('saves for the marketplace consumer without sending an RMM token', async () => {
    const onConnectionChange = vi.fn();
    render(<Msp360MarketplaceSettings onConnectionChange={onConnectionChange} />);
    fireEvent.change(await screen.findByLabelText('Backup API username'), { target: { value: 'api-user' } });
    fireEvent.change(screen.getByLabelText('Backup API password'), { target: { value: 'api-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));

    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(h.save).toHaveBeenCalledWith('marketplace', {
      backupUsername: 'api-user',
      backupPassword: 'api-secret',
      backupAuthHeader: 'Token',
      requestsPerMinute: 30,
    });
    expect(await screen.findByText('Credentials saved. Test the connection to confirm them.')).toBeTruthy();
    expect((screen.getByLabelText('Backup API password') as HTMLInputElement).value).toBe('');
    expect(onConnectionChange).toHaveBeenCalled();
  });

  it('tests only the Backup API, and only once saved credentials are not being edited', async () => {
    render(<Msp360MarketplaceSettings />);
    const test = await screen.findByRole('button', { name: 'Test connection' }) as HTMLButtonElement;
    await waitFor(() => expect(test.disabled).toBe(false));
    const coverage = screen.getByTestId('coverage-table');
    expect(coverage.dataset.credentialsReady).toBe('true');

    fireEvent.change(screen.getByLabelText('Backup API password'), { target: { value: 'unsaved' } });
    expect(test.disabled).toBe(true);
    expect(coverage.dataset.credentialsReady).toBe('false');
    fireEvent.change(screen.getByLabelText('Backup API password'), { target: { value: '' } });
    expect(test.disabled).toBe(false);
    expect(coverage.dataset.credentialsReady).toBe('true');

    fireEvent.click(test);
    expect(await screen.findByText('The backup API is reachable. 3 companies found.')).toBeTruthy();
    expect(h.test).toHaveBeenCalledTimes(1);
  });

  it('keeps Test connection off until Backup credentials are saved', async () => {
    h.get.mockResolvedValue(status({ hasBackupUsername: false, hasBackupPassword: false }));
    render(<Msp360MarketplaceSettings />);
    const test = await screen.findByRole('button', { name: 'Test connection' }) as HTMLButtonElement;
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(test.disabled).toBe(true);
    expect(screen.getByTestId('coverage-table').dataset.credentialsReady).toBe('false');
  });

  it('shows the action error instead of a success message', async () => {
    h.test.mockResolvedValue({ success: false, error: 'The Backup API rejected the credentials.' });
    render(<Msp360MarketplaceSettings />);
    const test = await screen.findByRole('button', { name: 'Test connection' }) as HTMLButtonElement;
    await waitFor(() => expect(test.disabled).toBe(false));
    fireEvent.click(test);
    expect(await screen.findByText('The Backup API rejected the credentials.')).toBeTruthy();
  });

  it('exposes a list entry whose loader resolves to the card', async () => {
    expect(MSP360_MARKETPLACE_CARD).toMatchObject({ id: 'msp360', title: 'MSP360', requiresEnterprise: true });
    expect((await MSP360_MARKETPLACE_CARD.load()).default).toBe(Msp360MarketplaceSettings);
  });
});
