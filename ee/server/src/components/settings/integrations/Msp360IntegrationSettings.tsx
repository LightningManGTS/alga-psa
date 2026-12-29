'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

// Placeholder until the MSP360 slice lands
export default function Msp360IntegrationSettings({ onConnectionChange: _onConnectionChange }: { onConnectionChange?: () => void }): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  return (
    <p id="msp360-integration-placeholder" className="text-sm text-muted-foreground">
      {t('integrations.rmm.msp360.placeholder', { defaultValue: 'MSP360 integration settings are not available yet.' })}
    </p>
  );
}
