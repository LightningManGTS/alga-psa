/**
 * How the MSP360 card appears in the Marketplace integrations list. It mirrors
 * the RMM list's per-provider mark and lazy component, so the Marketplace core
 * can add MSP360 with this one entry once its list exists.
 */
export const MSP360_MARKETPLACE_CARD = {
  id: 'msp360',
  title: 'MSP360',
  mark: { label: '360', className: 'bg-[#0b6bcb] text-[9px] tracking-wider' },
  requiresEnterprise: true,
  load: () => import('./Msp360MarketplaceSettings'),
} as const;
