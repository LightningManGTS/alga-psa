'use client';

import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { SettingsField } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  MSP360_CONNECTION_CONSUMERS, msp360ConsumerUses, type Msp360ConnectionConsumer,
} from '../../../../lib/integrations/msp360/connectionConsumers';
import {
  MSP360_REQUESTS_PER_MINUTE_DEFAULT, MSP360_REQUESTS_PER_MINUTE_MAX, MSP360_REQUESTS_PER_MINUTE_MIN,
} from '../../../../lib/integrations/msp360/contracts';
import type { Msp360ConnectionInput } from '../../../../lib/integrations/msp360/credentials';

export interface Msp360ConnectionDraft {
  rmmToken: string;
  backupUsername: string;
  backupPassword: string;
  backupAuthHeader: 'Token' | 'Bearer';
  /** Undefined while the field is empty; saving then keeps the stored value. */
  requestsPerMinute: number | undefined;
}

export interface Msp360ConnectionStored {
  hasRmmToken: boolean;
  hasBackupUsername: boolean;
  hasBackupPassword: boolean;
  /** Which MSP360 integrations are on; used to say who else depends on these credentials. */
  consumers?: Partial<Record<Msp360ConnectionConsumer, boolean>>;
}

export function emptyMsp360ConnectionDraft(
  stored?: { backupAuthHeader?: string; requestsPerMinute?: number } | null,
): Msp360ConnectionDraft {
  return {
    rmmToken: '',
    backupUsername: '',
    backupPassword: '',
    backupAuthHeader: stored?.backupAuthHeader === 'Token' ? 'Token' : 'Bearer',
    requestsPerMinute: stored?.requestsPerMinute ?? MSP360_REQUESTS_PER_MINUTE_DEFAULT,
  };
}

/** True while any credential field holds an unsaved value. */
export function hasUnsavedMsp360Credentials(draft: Msp360ConnectionDraft): boolean {
  return Boolean(draft.rmmToken || draft.backupUsername || draft.backupPassword);
}

/** The save input for one integration's page: only the credentials that integration uses. */
export function msp360ConnectionInput(
  consumer: Msp360ConnectionConsumer,
  draft: Msp360ConnectionDraft,
): Msp360ConnectionInput {
  return {
    ...(msp360ConsumerUses(consumer, 'rmm') ? { rmmToken: draft.rmmToken || undefined } : {}),
    ...(msp360ConsumerUses(consumer, 'backup') ? {
      backupUsername: draft.backupUsername || undefined,
      backupPassword: draft.backupPassword || undefined,
      backupAuthHeader: draft.backupAuthHeader,
    } : {}),
    requestsPerMinute: draft.requestsPerMinute,
  };
}

/**
 * The tenant's MSP360 credentials, shared by every MSP360 integration. Each
 * integration's page passes its own `consumer` and sees only the credentials
 * that integration uses. The page owns saving, testing and authorization;
 * this component only edits the draft and shows what is already stored.
 */
export function Msp360ConnectionFields({
  consumer,
  draft,
  stored,
  disabled,
  onChange,
}: {
  consumer: Msp360ConnectionConsumer;
  draft: Msp360ConnectionDraft;
  stored: Msp360ConnectionStored | null;
  disabled: boolean;
  onChange: (draft: Msp360ConnectionDraft) => void;
}): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [showSecrets, setShowSecrets] = useState(false);
  const update = (patch: Partial<Msp360ConnectionDraft>) => onChange({ ...draft, ...patch });
  const usesRmm = msp360ConsumerUses(consumer, 'rmm');
  const usesBackup = msp360ConsumerUses(consumer, 'backup');
  const othersOn = MSP360_CONNECTION_CONSUMERS
    .filter(other => other.key !== consumer && stored?.consumers?.[other.key])
    .map(other => t(`integrations.msp360.connection.consumers.${other.key}`, { defaultValue: other.label }));

  const secretToggle = <Button
    id="msp360-toggle-secrets"
    type="button"
    variant="outline"
    className="shrink-0"
    aria-label={showSecrets
      ? t('integrations.msp360.connection.hideSecrets', { defaultValue: 'Hide credentials' })
      : t('integrations.msp360.connection.showSecrets', { defaultValue: 'Show credentials' })}
    aria-controls={[usesRmm && 'msp360-rmm-token', usesBackup && 'msp360-backup-password'].filter(Boolean).join(' ')}
    disabled={disabled}
    onClick={() => setShowSecrets(visible => !visible)}
  >
    {showSecrets ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
  </Button>;

  return <>
    <p id="msp360-shared-credentials-note" className="text-sm text-muted-foreground">
      {t('integrations.msp360.connection.sharedNote', {
        defaultValue: 'These MSP360 credentials are shared by every MSP360 integration in Alga. Changing them here changes them everywhere.',
      })}
      {othersOn.length > 0 && <>
        {' '}
        {t('integrations.msp360.connection.inUseBy', {
          defaultValue: 'Also in use by {{integrations}}. After changing a credential, test each of them again from its own settings.',
          integrations: othersOn.join(', '),
        })}
      </>}
    </p>
    {usesRmm && <SettingsField
      label={t('integrations.msp360.connection.rmmToken', { defaultValue: 'RMM API token' })}
      htmlFor="msp360-rmm-token"
      help={stored?.hasRmmToken ? t('integrations.msp360.connection.tokenStored', {
        defaultValue: 'A token is saved. Leave blank to keep it.',
      }) : undefined}
    >
      <div className="flex items-center gap-toolbar">
        <Input
          id="msp360-rmm-token"
          type={showSecrets ? 'text' : 'password'}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          containerClassName="flex-1"
          className="font-code"
          value={draft.rmmToken}
          onChange={event => update({ rmmToken: event.target.value })}
          disabled={disabled}
        />
        {secretToggle}
      </div>
    </SettingsField>}
    {usesBackup && <>
      <SettingsField
        label={t('integrations.msp360.connection.backupUsername', { defaultValue: 'Backup API username' })}
        htmlFor="msp360-backup-username"
        help={stored?.hasBackupUsername ? t('integrations.msp360.connection.usernameStored', {
          defaultValue: 'A username is saved. Leave blank to keep it.',
        }) : undefined}
      >
        <Input
          id="msp360-backup-username"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={draft.backupUsername}
          onChange={event => update({ backupUsername: event.target.value })}
          disabled={disabled}
        />
      </SettingsField>
      <SettingsField
        label={t('integrations.msp360.connection.backupPassword', { defaultValue: 'Backup API password' })}
        htmlFor="msp360-backup-password"
        help={stored?.hasBackupPassword ? t('integrations.msp360.connection.passwordStored', {
          defaultValue: 'A password is saved. Leave blank to keep it.',
        }) : undefined}
      >
        <div className="flex items-center gap-toolbar">
          <Input
            id="msp360-backup-password"
            type={showSecrets ? 'text' : 'password'}
            autoComplete="new-password"
            containerClassName="flex-1"
            value={draft.backupPassword}
            onChange={event => update({ backupPassword: event.target.value })}
            disabled={disabled}
          />
          {!usesRmm && secretToggle}
        </div>
      </SettingsField>
      <SettingsField
        label={t('integrations.msp360.connection.backupAuthHeader', { defaultValue: 'Backup API token header' })}
        htmlFor="msp360-backup-auth-header"
      >
        <CustomSelect
          id="msp360-backup-auth-header"
          value={draft.backupAuthHeader}
          disabled={disabled}
          placeholder={t('integrations.msp360.connection.backupAuthHeader', { defaultValue: 'Backup API token header' })}
          onValueChange={value => update({ backupAuthHeader: value === 'Bearer' ? 'Bearer' : 'Token' })}
          options={[
            { value: 'Bearer', label: 'Bearer' },
            { value: 'Token', label: 'Token' },
          ]}
        />
      </SettingsField>
    </>}
    <SettingsField
      label={t('integrations.msp360.connection.requestsPerMinute', { defaultValue: 'Requests per minute' })}
      htmlFor="msp360-requests-per-minute"
      help={t('integrations.msp360.connection.requestsPerMinuteHelp', {
        defaultValue: 'One budget shared by every MSP360 integration for this tenant.',
      })}
    >
      <NumericInput
        id="msp360-requests-per-minute"
        maxDecimals={0}
        min={MSP360_REQUESTS_PER_MINUTE_MIN}
        max={MSP360_REQUESTS_PER_MINUTE_MAX}
        value={draft.requestsPerMinute}
        onChange={value => update({ requestsPerMinute: value })}
        disabled={disabled}
      />
    </SettingsField>
  </>;
}
