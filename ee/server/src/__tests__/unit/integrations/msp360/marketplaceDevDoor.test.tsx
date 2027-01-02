// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({
  searchParams: vi.fn(),
  featureFlag: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useSearchParams: h.searchParams }));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: h.featureFlag }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <div data-testid="spinner" /> }));
vi.mock('@alga-psa/ui/components/SettingsSection', () => ({
  SettingsSection: ({ children, id, title }: { children?: React.ReactNode; id?: string; title?: string }) => (
    <section id={id}><h2>{title}</h2>{children}</section>
  ),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ locale: 'en', formatDate: String, formatCalendarDate: String }),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));
vi.mock('../../../../components/settings/integrations/Msp360MarketplaceSettings', () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="msp360-card">{children}</div>
  ),
}));

import Msp360MarketplaceDevDoor, {
  MSP360_MARKETPLACE_DEV_DOOR_FLAG,
} from '../../../../components/settings/integrations/Msp360MarketplaceDevDoor';
import MarketplaceIntegrationSettings from '../../../../components/settings/integrations/MarketplaceIntegrationSettings';

const panel = <div data-testid="core-panel" />;
const flag = (enabled: boolean, loading = false) => h.featureFlag.mockReturnValue({ enabled, loading });

beforeEach(() => {
  h.searchParams.mockReturnValue(new URLSearchParams('category=marketplace&marketplaceProvider=msp360'));
  flag(true);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('MSP360 Marketplace dev door', () => {
  it('leaves the panel alone and never reads the flag without the provider param', () => {
    h.searchParams.mockReturnValue(new URLSearchParams('category=marketplace'));
    const { container } = render(<Msp360MarketplaceDevDoor>{panel}</Msp360MarketplaceDevDoor>);

    expect(container.innerHTML).toBe('<div data-testid="core-panel"></div>');
    expect(h.featureFlag).not.toHaveBeenCalled();
  });

  it('leaves the panel alone for another provider', () => {
    h.searchParams.mockReturnValue(new URLSearchParams('category=marketplace&marketplaceProvider=pax8'));
    const { container } = render(<Msp360MarketplaceDevDoor>{panel}</Msp360MarketplaceDevDoor>);

    expect(container.innerHTML).toBe('<div data-testid="core-panel"></div>');
    expect(h.featureFlag).not.toHaveBeenCalled();
  });

  it.each([
    ['off', false, false],
    ['still loading', true, true],
  ])('keeps the door shut while the flag is %s', (_state, enabled, loading) => {
    flag(enabled, loading);
    const { container } = render(<Msp360MarketplaceDevDoor>{panel}</Msp360MarketplaceDevDoor>);

    expect(h.featureFlag).toHaveBeenCalledWith(MSP360_MARKETPLACE_DEV_DOOR_FLAG, { defaultValue: false });
    expect(container.innerHTML).toBe('<div data-testid="core-panel"></div>');
  });

  it('renders the MSP360 card around the panel when the flag is on', async () => {
    const { container } = render(<Msp360MarketplaceDevDoor>{panel}</Msp360MarketplaceDevDoor>);

    const card = await screen.findByTestId('msp360-card');
    expect(container.querySelector('#msp360-marketplace-dev-door')).toContainElement(card);
    expect(card).toContainElement(screen.getByTestId('core-panel'));
    expect(h.featureFlag).toHaveBeenCalledWith('msp360-marketplace-dev-door', { defaultValue: false });
  });

  it('is mounted by the Marketplace settings panel', async () => {
    vi.stubGlobal('fetch', h.fetch.mockReturnValue(new Promise(() => {})));
    render(<MarketplaceIntegrationSettings />);

    const card = await screen.findByTestId('msp360-card');
    expect(card.querySelector('#marketplace-sync-health-loading')).not.toBeNull();
  });

  it('leaves the Marketplace settings panel unchanged when the flag is off', () => {
    flag(false);
    vi.stubGlobal('fetch', h.fetch.mockReturnValue(new Promise(() => {})));
    const { container } = render(<MarketplaceIntegrationSettings />);

    expect(container.firstElementChild?.id).toBe('marketplace-sync-health-loading');
    expect(screen.queryByTestId('msp360-card')).toBeNull();
  });
});
