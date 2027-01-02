export interface Msp360VerifiedVocabulary {
  hostState: { online: number; offline: number };
  summaryState?: { online: string; offline: string };
  smartState?: { healthy: string; critical: string };
  /** Verified meaning of the Agent `time` field. */
  statTime?: 'last-seen' | 'collection';
  /** Units must be confirmed before these values are written as GB. */
  memoryUnit?: 'bytes';
  diskUnit?: 'bytes';
  diskUsagePercent?: 'used';
}

/**
 * MSP360 does not publish the meanings of its state values or the units and
 * semantics needed by the typed mappings. Keep production behavior inert
 * until those values are independently verified.
 */
export const MSP360_VERIFIED_VOCABULARY: Msp360VerifiedVocabulary | null = null;
