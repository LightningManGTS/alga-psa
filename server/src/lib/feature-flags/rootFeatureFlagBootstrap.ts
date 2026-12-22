import { evaluateFeatureFlag } from '@alga-psa/core/features';
import { resolveCapabilityBootstrap, type CapabilityBootstrap } from '@/lib/capability/bootstrap';

export const ASSET_CHECKOUT_FEATURE_FLAG = 'asset-checkout' as const;
export const ALGA_PAY_FEATURE_FLAG = 'alga-pay' as const;
export const MARKETPLACE_CORE_FEATURE_FLAG = 'marketplace-core' as const;
export const MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG = 'marketplace-subscriptions' as const;

const BUILT_IN_BOOTSTRAP_FLAGS: readonly string[] = [
  ASSET_CHECKOUT_FEATURE_FLAG,
  ALGA_PAY_FEATURE_FLAG,
  MARKETPLACE_CORE_FEATURE_FLAG,
  MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG,
];

const FLAG_KEY_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/;

/**
 * Extra flag keys an operator asks the server to evaluate and bootstrap, from
 * `FEATURE_FLAG_BOOTSTRAP_KEYS=<flag-key>[,<flag-key>...]`. Paired with
 * `FEATURE_FLAG_TENANTS__<KEY>`, this makes any client-side flag configurable at
 * runtime without PostHog in the browser. A malformed entry rejects the whole
 * value; capability keys are never accepted here.
 */
export function readOperatorBootstrapFlagKeys(raw = process.env.FEATURE_FLAG_BOOTSTRAP_KEYS): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  const keys = raw.split(',').map((key) => key.trim()).filter((key) => key.length > 0);
  const invalid = keys.filter((key) => !FLAG_KEY_PATTERN.test(key));
  if (invalid.length > 0) {
    console.error(`feature flag bootstrap: FEATURE_FLAG_BOOTSTRAP_KEYS rejected; invalid keys: ${invalid.join(', ')}`);
    return [];
  }
  return [...new Set(keys)].filter((key) => !BUILT_IN_BOOTSTRAP_FLAGS.includes(key));
}

/**
 * Combines the capability bootstrap with server-evaluated rollout flags passed to
 * `PostHogProvider initialFeatureFlags` in the root layout.
 *
 * Kept separate from `resolveCapabilityBootstrap` so capability bootstrap's exact
 * key set stays unchanged while `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT`,
 * `FEATURE_FLAG_TENANTS__ALGA_PAY`, `FEATURE_FLAG_TENANTS__MARKETPLACE_CORE`,
 * `FEATURE_FLAG_TENANTS__MARKETPLACE_SUBSCRIPTIONS`,
 * and server PostHog tenant targeting take effect on first paint without
 * rebuilding the client bundle.
 */
export async function resolveRootFeatureFlagBootstrap(
  tenantId: string | null,
): Promise<CapabilityBootstrap> {
  if (!tenantId) {
    return resolveCapabilityBootstrap(null);
  }

  const operatorKeys = readOperatorBootstrapFlagKeys();
  const operatorFlagsPromise = Promise.all(
    operatorKeys.map((key) =>
      evaluateFeatureFlag(key, { tenantId }).catch((error) => {
        console.error(`feature flag bootstrap: ${key} unavailable`, error);
        return { status: 'unavailable' as const, enabled: false };
      }),
    ),
  );

  const [capabilityFlags, assetCheckout, algaPay, marketplaceCore, marketplaceSubscriptions] = await Promise.all([
    resolveCapabilityBootstrap(tenantId),
    evaluateFeatureFlag(ASSET_CHECKOUT_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${ASSET_CHECKOUT_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
    evaluateFeatureFlag(ALGA_PAY_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${ALGA_PAY_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
    evaluateFeatureFlag(MARKETPLACE_CORE_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${MARKETPLACE_CORE_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
    evaluateFeatureFlag(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
  ]);

  const bootstrapped: CapabilityBootstrap = { ...capabilityFlags };
  if (assetCheckout.status === 'evaluated') {
    bootstrapped[ASSET_CHECKOUT_FEATURE_FLAG] = assetCheckout.enabled;
  }
  if (algaPay.status === 'evaluated') {
    bootstrapped[ALGA_PAY_FEATURE_FLAG] = algaPay.enabled;
  }
  if (marketplaceCore.status === 'evaluated') {
    bootstrapped[MARKETPLACE_CORE_FEATURE_FLAG] = marketplaceCore.enabled;
  }
  if (marketplaceSubscriptions.status === 'evaluated') {
    bootstrapped[MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG] = marketplaceSubscriptions.enabled;
  }

  const operatorFlags = await operatorFlagsPromise;
  operatorKeys.forEach((key, index) => {
    if (operatorFlags[index].status === 'evaluated') {
      bootstrapped[key] = operatorFlags[index].enabled;
    }
  });

  return bootstrapped;
}
