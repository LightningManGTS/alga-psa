import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every MSP360 registration point is a hand-maintained list (see the
 * rmm-provider-registration pattern). This reads the sources rather than
 * importing them, so a miss shows up as a named gap instead of a provider that
 * silently never renders, never schedules, or never resolves in CE.
 */
const repoRoot = path.resolve(__dirname, '../../../../../../..');
const read = (relativePath: string) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

describe('MSP360 CE stubs', () => {
  it.each([
    ['packages/ee/src/lib/integrations/msp360/assetDeviceActions.ts', 'msp360AssetDeviceActions'],
    ['packages/ee/src/lib/integrations/msp360/deviceSyncStrategy.ts', 'msp360DeviceSyncStrategy'],
    ['packages/ee/src/lib/integrations/msp360/alerts/reconciliationFetcher.ts', 'msp360AlertFetcher'],
  ])('%s exports %s as undefined', (stub, name) => {
    expect(read(stub)).toContain(`export const ${name} = undefined;`);
  });
  it('the settings component stub renders the Enterprise notice instead of the real panel', () => {
    const stub = read('packages/ee/src/components/settings/integrations/Msp360IntegrationSettings.tsx');
    expect(stub).toContain('export default function Msp360IntegrationSettings');
    expect(stub).toContain("t('integrations.proFeature.title')");
  });
  it.each([
    ['packages/integrations/src/lib/rmm/assetDeviceActions.ts', '@enterprise/lib/integrations/msp360/assetDeviceActions'],
    ['packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts', '@enterprise/lib/integrations/msp360/deviceSyncStrategy'],
    ['packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts', '@enterprise/lib/integrations/msp360/alerts/reconciliationFetcher'],
    ['packages/integrations/src/components/settings/integrations/RmmIntegrationsSetup.tsx', '@enterprise/components/settings/integrations/Msp360IntegrationSettings'],
  ])('%s imports %s, which the stub above answers in CE', (source, specifier) => {
    expect(read(source)).toContain(specifier);
  });
});

describe('MSP360 provider lists', () => {
  it('registers the dynamic import and settings component', () => {
    const setup = read('packages/integrations/src/components/settings/integrations/RmmIntegrationsSetup.tsx');
    expect(setup).toContain('const Msp360IntegrationSettings = dynamic(');
    expect(setup).toContain('msp360: Msp360IntegrationSettings,');
    expect(setup).toContain("msp360: { className:");
  });
  it.each([
    ['packages/types/src/interfaces/asset.interfaces.ts', "| 'msp360'"],
    ['server/src/interfaces/asset.interfaces.tsx', "| 'msp360'"],
    ['ee/server/src/interfaces/rmm.interfaces.ts', "| 'msp360'"],
    ['packages/assets/src/lib/rmmProviderDisplay.ts', "case 'msp360':"],
    ['packages/assets/src/actions/inboundActions.ts', "'msp360',"],
    ['packages/types/src/lib/connectionTypes.ts', "msp360: ['console', 'backup_console']"],
    ['server/src/lib/inboundWebhooks/reservedIntegrationTypes.ts', "'msp360',"],
    ['shared/rmm/alerts/ticketCreator.ts', "msp360: 'MSP360',"],
    ['shared/lib/tickets/ticketSourceClassification.ts', 'msp360: true,'],
    ['packages/integrations/src/components/settings/integrations/RmmDeviceSyncSettings.tsx', "'msp360'"],
    ['packages/integrations/src/actions/integrations/assetRmmActions.ts', "provider !== 'msp360'"],
  ])('%s carries the MSP360 entry', (source, needle) => {
    expect(read(source)).toContain(needle);
  });
  it('registers the condition-alert fetcher, device sync strategy and polling provider entries', () => {
    const handlers = read('packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts');
    expect(handlers).toContain("registerRmmAlertFetcher('msp360', mod.msp360AlertFetcher)");
    expect(handlers).toContain("registerRmmDeviceSyncStrategy('msp360', mod.msp360DeviceSyncStrategy)");
    expect(handlers).toMatch(/RMM_ALERT_POLLING_PROVIDERS = \[[^\]]*'msp360'/);
    expect(handlers).toMatch(/RMM_DEVICE_SYNC_PROVIDERS = \[[^\]]*'msp360'/);
  });
  // Conditions are derived from the host summary feed, so there is no outbound alert to reset.
  it('lists MSP360 among the providers with no outbound alert reset', () => {
    const editor = read('packages/integrations/src/components/settings/integrations/RmmAlertAutomationSettings.tsx');
    expect(editor).toMatch(/PROVIDERS_WITHOUT_ALERT_RESET = new Set\(\[[^\]]*"msp360"/);
  });
  it('registers Enterprise-only metadata', () => {
    const registry = read('packages/integrations/src/lib/rmm/providerRegistry.ts');
    const entry = registry.slice(registry.indexOf("id: 'msp360'"));
    const body = entry.slice(0, entry.indexOf('},\n  {'));
    expect(body).toContain("title: 'MSP360'");
    expect(body).toContain('requiresEnterprise: true');
  });
});
