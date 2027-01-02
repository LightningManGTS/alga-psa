'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getMsp360ConnectionAction, saveMsp360ConnectionAction,
} from '../../../lib/actions/integrations/msp360ConnectionActions';
import { testMsp360MarketplaceConnectionAction } from '../../../lib/actions/integrations/msp360MarketplaceActions';
import type { Msp360ConnectionStatus } from '../../../lib/integrations/msp360/credentials';
import Msp360CoverageTable from './Msp360CoverageTable';
import Msp360Pricing from './msp360/Msp360Pricing';
import {
  Msp360ConnectionFields, emptyMsp360ConnectionDraft, hasUnsavedMsp360Credentials, msp360ConnectionInput,
  type Msp360ConnectionDraft,
} from './msp360/Msp360ConnectionFields';

type Result<R> = { success: true; data: R } | { success: false; error: string };

/**
 * The MSP360 card for the Marketplace integrations list, laid out like the RMM
 * card: a Connection section, the per-company Coverage section with Sync now,
 * supplier pricing, then whatever the list adds below it.
 *
 * The Marketplace core owns the list, the connection records and Disconnect.
 * It slots in by rendering this card with its own sources panel as `children`.
 * Only Sync now creates the Marketplace connection, through the core.
 */
export default function Msp360MarketplaceSettings({
  onConnectionChange,
  children,
}: {
  onConnectionChange?: () => void;
  children?: React.ReactNode;
}): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [stored, setStored] = useState<Msp360ConnectionStatus | null>(null);
  const [connection, setConnection] = useState<Msp360ConnectionDraft>(() => emptyMsp360ConnectionDraft());
  const [busy, setBusy] = useState(false);
  const [syncRevision, setSyncRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const result = await getMsp360ConnectionAction('marketplace');
    if (result.success === false) throw new Error(result.error);
    setStored(result.data);
    const saved = emptyMsp360ConnectionDraft(result.data);
    setConnection(draft => ({
      ...draft,
      backupAuthHeader: saved.backupAuthHeader,
      requestsPerMinute: saved.requestsPerMinute,
    }));
    onConnectionChange?.();
  }, [onConnectionChange]);

  useEffect(() => {
    void load().catch(() => setError(t('integrations.marketplace.msp360.loadError', {
      defaultValue: 'Unable to load MSP360 settings.',
    })));
  }, [load, t]);

  async function perform<R>(work: () => Promise<Result<R>>, success: (data: R) => string): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await work();
      if (result.success === false) {
        setError(result.error);
        return;
      }
      setMessage(success(result.data));
      await load();
    } catch {
      setError(t('integrations.marketplace.msp360.operationError', {
        defaultValue: 'The operation failed. Please try again.',
      }));
    } finally {
      setBusy(false);
    }
  }

  const credentialsSaved = Boolean(stored?.hasBackupUsername && stored.hasBackupPassword &&
    !hasUnsavedMsp360Credentials(connection));
  const canTest = credentialsSaved && !busy;

  return <SettingsSections>
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    {message && <Alert variant="success" role="status"><AlertDescription>{message}</AlertDescription></Alert>}
    <SettingsSection
      id="msp360-marketplace-settings"
      title={t('integrations.setup.connection', { defaultValue: 'Connection' })}
      description={t('integrations.marketplace.msp360.description', {
        defaultValue: 'Save the MSP360 backup API credentials used to read licenses.',
      })}
    >
      <Msp360ConnectionFields
        consumer="marketplace"
        draft={connection}
        stored={stored}
        disabled={busy || !stored}
        onChange={setConnection}
      />
      <SettingsRow>
        <Button id="msp360-marketplace-save" disabled={busy || !stored} onClick={() => void perform(
          () => saveMsp360ConnectionAction('marketplace', msp360ConnectionInput('marketplace', connection)),
          data => {
            setConnection(draft => ({ ...draft, backupUsername: '', backupPassword: '' }));
            return data.credentialsChanged
              ? t('integrations.marketplace.msp360.saved', {
                defaultValue: 'Credentials saved. Test the connection to confirm them.',
              })
              : t('integrations.marketplace.msp360.settingsSaved', { defaultValue: 'Settings saved.' });
          },
        )}>
          <Save className="mr-toolbar h-4 w-4" aria-hidden="true" />
          {t('integrations.marketplace.msp360.save', { defaultValue: 'Save configuration' })}
        </Button>
        <Button id="msp360-marketplace-test" variant="outline" disabled={!canTest} onClick={() => void perform(
          testMsp360MarketplaceConnectionAction,
          data => t('integrations.marketplace.msp360.tested', {
            defaultValue: 'The backup API is reachable. {{count}} companies found.',
            count: data.companies,
          }),
        )}>
          {t('integrations.marketplace.msp360.test', { defaultValue: 'Test connection' })}
        </Button>
      </SettingsRow>
    </SettingsSection>
    <Msp360CoverageTable credentialsReady={credentialsSaved} onSync={() => setSyncRevision(n => n + 1)} />
    <Msp360Pricing credentialsReady={credentialsSaved} syncRevision={syncRevision} />
    {children}
  </SettingsSections>;
}
