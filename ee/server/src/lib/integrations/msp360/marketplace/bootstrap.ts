import { defaultMarketplaceProviderRegistry } from '../../marketplace/registry';
import type { MarketplaceProviderRegistration, MarketplaceProviderRegistry } from '../../marketplace/contracts';
import { createMsp360MarketplaceProvider } from './adapter';
import { MSP360_MARKETPLACE_PROVIDER_KEY } from './identity';

// Kept on globalThis so a hot-reloaded copy of this module still recognises its own registration.
const INSTALLED_KEY = Symbol.for('alga.msp360.marketplaceProviderRegistrations');
const installed: WeakMap<MarketplaceProviderRegistry, MarketplaceProviderRegistration> =
  ((globalThis as Record<symbol, unknown>)[INSTALLED_KEY] as WeakMap<MarketplaceProviderRegistry, MarketplaceProviderRegistration>)
  ?? ((globalThis as Record<symbol, unknown>)[INSTALLED_KEY] = new WeakMap());

/**
 * Installs the MSP360 provider into a registry once. Core leaves the default
 * registry empty and has no bootstrap hook, so every MSP360 entry point that
 * runs a reader (Sync now, the sync strategy) calls this first, in its own
 * process. A different provider already registered under `msp360` is surfaced
 * rather than replaced.
 */
export function registerMsp360MarketplaceProvider(
  registry: MarketplaceProviderRegistry = defaultMarketplaceProviderRegistry,
): MarketplaceProviderRegistration {
  const existing = registry.getProvider(MSP360_MARKETPLACE_PROVIDER_KEY);
  const ours = installed.get(registry);
  if (existing && ours && existing === ours) return existing;
  if (existing) {
    throw new Error(`A different Marketplace provider is already registered as "${MSP360_MARKETPLACE_PROVIDER_KEY}".`);
  }
  registry.register(createMsp360MarketplaceProvider());
  const registration = registry.getProvider(MSP360_MARKETPLACE_PROVIDER_KEY)!;
  installed.set(registry, registration);
  return registration;
}
