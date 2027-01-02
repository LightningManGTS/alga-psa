'use client';

import React, { Suspense, lazy } from 'react';
import { useSearchParams } from 'next/navigation';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { MSP360_MARKETPLACE_CARD } from './msp360MarketplaceCard';

export const MSP360_MARKETPLACE_DEV_DOOR_FLAG = 'msp360-marketplace-dev-door';
export const MARKETPLACE_PROVIDER_PARAM = 'marketplaceProvider';

const Msp360MarketplaceSettings = lazy(MSP360_MARKETPLACE_CARD.load);

/**
 * A development door to the MSP360 Marketplace card until the Marketplace core
 * lists providers. With `?marketplaceProvider=msp360` and the flag on, it renders
 * the card with the core panel as its `children`, the way the list will mount it.
 * Otherwise it renders `children` alone. The flag only opens the UI: the card's
 * server actions keep their own edition, flag, tier and permission checks.
 */
export default function Msp360MarketplaceDevDoor({ children }: { children: React.ReactNode }): React.JSX.Element {
  const searchParams = useSearchParams();
  if (searchParams?.get(MARKETPLACE_PROVIDER_PARAM) !== MSP360_MARKETPLACE_CARD.id) return <>{children}</>;
  return <FlaggedMsp360MarketplaceCard>{children}</FlaggedMsp360MarketplaceCard>;
}

function FlaggedMsp360MarketplaceCard({ children }: { children: React.ReactNode }): React.JSX.Element {
  const flag = useFeatureFlag(MSP360_MARKETPLACE_DEV_DOOR_FLAG, { defaultValue: false });
  if (flag.loading || !flag.enabled) return <>{children}</>;
  return (
    <div id="msp360-marketplace-dev-door">
      <Suspense fallback={<Spinner size="sm" />}>
        <Msp360MarketplaceSettings>{children}</Msp360MarketplaceSettings>
      </Suspense>
    </div>
  );
}
