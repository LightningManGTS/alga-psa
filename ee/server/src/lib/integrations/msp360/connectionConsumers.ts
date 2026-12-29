import type { TenantDb } from '@alga-psa/db';
import { TIER_FEATURES } from '@alga-psa/types';
import { MSP360_PROVIDER } from './contracts';

/** The MSP360 APIs an integration calls through the shared connection. */
export type Msp360ConnectionPart = 'rmm' | 'backup';

export interface Msp360ConnectionConsumerDefinition {
  key: string;
  /** English fallback; settings pages translate `integrations.msp360.connection.consumers.<key>`. */
  label: string;
  /** A settings page for this integration shows and may change only these credentials. */
  parts: readonly Msp360ConnectionPart[];
  /** Tier required to view or change the shared connection from this integration's page. */
  tier: TIER_FEATURES;
  /** Whether the integration is turned on. Reads only the integration's own table. */
  isOn(db: TenantDb): Promise<boolean>;
}

/**
 * Every Alga integration that uses the shared MSP360 connection. Each one is
 * turned on and off from its own page; the connection is removed only once
 * all of them are off. A new MSP360 integration (for example Backup
 * monitoring) slots in by adding one entry here.
 */
export const MSP360_CONNECTION_CONSUMERS = [
  {
    key: 'rmm',
    label: 'RMM',
    // Company discovery reads the Backup API because the RMM API has no company names.
    parts: ['rmm', 'backup'],
    tier: TIER_FEATURES.ADVANCED_ASSETS,
    isOn: async (db) => Boolean(await db.table('rmm_integrations')
      .where({ provider: MSP360_PROVIDER, is_active: true }).first('integration_id')),
  },
  {
    key: 'marketplace',
    label: 'Marketplace licensing',
    parts: ['backup'],
    tier: TIER_FEATURES.INTEGRATIONS,
    isOn: async (db) => Boolean(await db.table('marketplace_connections')
      .where({ provider_key: MSP360_PROVIDER }).whereNot({ status: 'disabled' }).first('connection_id')),
  },
] as const satisfies readonly Msp360ConnectionConsumerDefinition[];

export type Msp360ConnectionConsumer = typeof MSP360_CONNECTION_CONSUMERS[number]['key'];

export function msp360ConnectionConsumer(key: string): Msp360ConnectionConsumerDefinition | undefined {
  return MSP360_CONNECTION_CONSUMERS.find(consumer => consumer.key === key);
}

/** Whether a consumer's page may show and change the given credentials. */
export function msp360ConsumerUses(key: string, part: Msp360ConnectionPart): boolean {
  return Boolean(msp360ConnectionConsumer(key)?.parts.includes(part));
}
