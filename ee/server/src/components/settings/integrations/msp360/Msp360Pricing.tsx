'use client';

import React, { useEffect, useState } from 'react';
import { supportedCurrencyCodes } from '@alga-psa/core/formatters';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { getNumberSeparators } from '@alga-psa/ui/components/CurrencyInput';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { SettingsField, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useFormatters, useOptionalI18n, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  msp360QuoteSchema, type Msp360PricingView, type Msp360Quote,
} from 'server/src/lib/api/schemas/msp360Pricing';
import { loadMsp360PricingAction, saveMsp360PricingAction } from '../../../../lib/actions/integrations/msp360PricingActions';
import { estimateMsp360LicenseCost } from '../../../../lib/integrations/msp360/marketplace/licenseEstimate';

const currencies = supportedCurrencyCodes().map(value => ({ value, label: value }));
const prefix = 'msp360-price-';
type Tier = Partial<Msp360Quote['tiers'][number]>;
type Draft = Omit<Msp360Quote, 'tiers'> & { tiers: Tier[] };
type Edit = { version: string; quote: Draft; serviceTypeId?: string };

export default function Msp360Pricing({ credentialsReady, syncRevision }: {
  credentialsReady: boolean;
  syncRevision: number;
}) {
  const { t } = useTranslation('msp/integrations');
  const { formatDate } = useFormatters();
  const locale = useOptionalI18n()?.locale;
  const decimal = getNumberSeparators(locale ?? Intl.NumberFormat().resolvedOptions().locale).decimal;
  const [view, setView] = useState<Msp360PricingView>();
  const [selected, setSelected] = useState('');
  const [edit, setEdit] = useState<Edit>();
  const [reload, setReload] = useState(0);
  const [savingAtRevision, setSavingAtRevision] = useState<number>();
  const saving = savingAtRevision !== undefined;
  // Defer a sync-triggered read until the in-flight write has settled.
  const readRevision = savingAtRevision ?? syncRevision;
  const [loading, setLoading] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState<number>();

  useEffect(() => {
    if (!credentialsReady) return;
    let current = true;
    setLoading(true);
    setFailure(undefined);
    void loadMsp360PricingAction().then(result => {
      if (!current) return;
      if (result.success === false) {
        setFailure(result.status);
        setView(undefined);
      } else setView(result.data);
    }).catch(() => {
      if (current) {
        setView(undefined);
        setFailure(500);
      }
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [credentialsReady, readRevision, reload]);

  if (!credentialsReady || (!view && (!failure || failure === 403))) return null;
  const row = view?.licenses.find(item => item.licenseType === selected) ?? view?.licenses[0];
  const internal = row?.scope === 'administrator' || row?.scope === 'tenant';
  const stale = edit && edit.version !== row?.version;
  const disabled = !view?.canUpdate || loading || saving || !!stale;
  const quote: Draft = edit?.quote ?? row?.active ?? row?.history.at(-1) ?? {
    effectiveFrom: new Date().toISOString().slice(0, 10), currency: '', period: 'annual', listUnitCost: '', tiers: [],
  };
  const parsed = msp360QuoteSchema.safeParse(quote);
  const estimate = parsed.success && row ? estimateMsp360LicenseCost(parsed.data, row.syncedQuantity) : null;
  const flat = parsed.success && !estimate && !quote.tiers.length ? estimateMsp360LicenseCost(parsed.data, 0) : null;
  const monthly = estimate?.monthlyUnitCost ?? flat?.monthlyUnitCost;
  const minimum = estimate?.minimum;
  const nextMinimum = minimum ? quote.tiers.find(tier => (tier.minimum ?? 0) > minimum)?.minimum : null;
  const range = minimum ? `${minimum}${nextMinimum ? `–${nextMinimum - 1}` : '+'}` : null;
  const label = (key: string) => t(`integrations.marketplace.msp360.pricing.${key}`);
  const display = (value?: string) => value?.replace('.', decimal) ?? '';
  const periods = row?.scope === 'tenant' ? ['annual', 'monthly', 'one_time'] : ['annual', 'monthly'];
  const update = (patch: Partial<Draft>, serviceTypeId = edit?.serviceTypeId) => {
    if (!row || disabled) return;
    setEdit({ version: row.version, quote: { ...quote, ...patch }, serviceTypeId });
    setFailure(undefined);
    setSaved(false);
  };
  const updateTier = (index: number, patch: Tier) =>
    update({ tiers: quote.tiers.map((tier, i) => i === index ? { ...tier, ...patch } : tier) });

  // The shared money control rounds to minor units; supplier rates need six decimals.
  const amount = (id: string, title: string, value: string | undefined, change: (next: string) => void) => (
    <SettingsField label={label(title)} htmlFor={prefix + id}>
      <NumericInput id={prefix + id} containerClassName="mb-0" disabled={disabled} min={0} maxDecimals={6}
        unit={quote.currency} value={value ? Number(value) : undefined}
        onChange={next => change(next === undefined ? '' : String(next))} />
    </SettingsField>
  );

  async function save() {
    if (!row || !edit || disabled || !parsed.success) return;
    setSavingAtRevision(syncRevision);
    setFailure(undefined);
    try {
      const result = await saveMsp360PricingAction({
        licenseType: row.licenseType, expectedVersion: edit.version, quote: parsed.data,
        ...(edit.serviceTypeId ? { serviceTypeId: edit.serviceTypeId } : {}),
      });
      if (result.success === false) setFailure(result.status);
      else {
        setView(result.data);
        setEdit(undefined);
        setSaved(true);
      }
    } catch {
      setFailure(500);
    } finally {
      setSavingAtRevision(undefined);
    }
  }

  return <SettingsSection id="msp360-marketplace-pricing"
    title={t('integrations.marketplace.msp360.pricing.title')} description={label('description')}>
    {failure === 404 && <p>{t('integrations.marketplace.msp360.coverage.notSetUp')}</p>}
    {(stale || (failure && failure !== 404)) && <Alert variant="destructive">
      <AlertDescription>{stale || failure === 409 ? label('conflict') : failure === 400 ? label('invalid')
        : failure === 403 ? label('denied') : t('integrations.marketplace.msp360.operationError')}</AlertDescription>
    </Alert>}
    {saved && <Alert variant="success" role="status"><AlertDescription>{label('saved')}</AlertDescription></Alert>}
    {view && row && <>
      <SettingsField label={label('license')} htmlFor="msp360-price-license">
        <CustomSelect id="msp360-price-license" disabled={!!edit || loading || saving} value={row.licenseType}
          options={view.licenses.map(item => ({ value: item.licenseType, label: item.licenseType }))}
          onValueChange={type => { setSelected(type); setSaved(false); setFailure(undefined); }} />
      </SettingsField>
      <p className="text-sm">{label(row.scope)} {row.productId && `${label('linked')}: ${row.productId}`}</p>
      <p className="text-sm text-muted-foreground">{label('synced')}: {row.syncedQuantity ?? label('unknown')}
        {view.observedAt && ` (${formatDate(view.observedAt, { dateStyle: 'medium', timeStyle: 'short' })})`}</p>
      {!view.canUpdate && <p>{label('denied')}</p>}
      {!internal && !row.productId && view.canUpdate && <SettingsField label={label('serviceType')} htmlFor="msp360-price-service-type"
        help={label('catalog')}>
        <CustomSelect id="msp360-price-service-type" value={edit?.serviceTypeId ?? ''} disabled={disabled || !view.serviceTypes.length}
          placeholder={label('serviceType')} options={view.serviceTypes.map(item => ({ value: item.id, label: item.name }))}
          onValueChange={id => update({}, id)} />
      </SettingsField>}
      <div className="grid gap-4 sm:grid-cols-2">
        <SettingsField label={label('currency')} htmlFor="msp360-price-currency">
          <CustomSelect id="msp360-price-currency" value={quote.currency} disabled={disabled || !!row.history.length}
            placeholder={label('currency')} options={currencies} onValueChange={currency => update({ currency })} />
        </SettingsField>
        <SettingsField label={label('period')} htmlFor="msp360-price-period">
          <CustomSelect id="msp360-price-period" value={quote.period} disabled={disabled}
            options={periods.filter(value => !row.history.length || (value === 'one_time') === (row.history[0].period === 'one_time'))
              .map(value => ({ value, label: label(value) }))}
            onValueChange={period => {
              if (period === 'annual' || period === 'monthly' || period === 'one_time')
                update({ period, renewalDate: period === 'one_time' ? undefined : quote.renewalDate });
            }} />
        </SettingsField>
        {amount('list', 'list', quote.listUnitCost, listUnitCost => update({ listUnitCost }))}
        <SettingsField label={label('override')} htmlFor="msp360-price-override" help={label('overrideHelp')}>
          <NumericInput id="msp360-price-override" containerClassName="mb-0" disabled={disabled}
            min={0} max={row.scope === 'tenant' ? 1 : undefined} maxDecimals={0}
            value={quote.quantityOverride} onChange={quantityOverride => update({ quantityOverride })} />
        </SettingsField>
        <SettingsField label={label('effective')} htmlFor="msp360-price-effective">
          <Input id="msp360-price-effective" type="date" containerClassName="mb-0" disabled={disabled}
            value={quote.effectiveFrom} onChange={e => update({ effectiveFrom: e.target.value })} />
        </SettingsField>
        {quote.period !== 'one_time' && <SettingsField label={label('renewal')} htmlFor="msp360-price-renewal">
          <Input id="msp360-price-renewal" type="date" min={quote.effectiveFrom} containerClassName="mb-0" disabled={disabled}
            value={quote.renewalDate ?? ''} onChange={e => update({ renewalDate: e.target.value || undefined })} />
        </SettingsField>}
      </div>
      <p className="text-sm text-muted-foreground">{label('ranges')}</p>
      {quote.tiers.map((tier, i) => {
        const next = quote.tiers[i + 1]?.minimum;
        const id = `${prefix}tier-${i}`;
        return <div className="grid items-end gap-2 sm:grid-cols-2" key={id}>
          <SettingsField label={`${label('minimum')} (${tier.minimum ?? '?'}${next ? `–${next - 1}` : '+'})`} htmlFor={`${id}-min`}>
            <NumericInput id={`${id}-min`} containerClassName="mb-0" disabled={disabled} value={tier.minimum}
              min={1} maxDecimals={0} onChange={minimum => updateTier(i, { minimum })} />
          </SettingsField>
          <SettingsField label={label('discount')} htmlFor={`${id}-discount`}>
            <NumericInput id={`${id}-discount`} containerClassName="mb-0" disabled={disabled} value={tier.discountPercent}
              min={0} max={100} maxDecimals={4} onChange={discountPercent => updateTier(i, { discountPercent })} />
          </SettingsField>
          {amount(`tier-${i}-cost`, 'exact', tier.quotedUnitCost, value => updateTier(i, { quotedUnitCost: value || undefined }))}
          <Button id={`${id}-remove`} variant="outline" disabled={disabled}
            onClick={() => update({ tiers: quote.tiers.filter((_, index) => index !== i) })}>{label('remove')}</Button>
        </div>;
      })}
      {view.canUpdate && <Button id="msp360-price-add" variant="outline" disabled={disabled || quote.tiers.length >= 100}
        onClick={() => update({ tiers: [...quote.tiers, {}] })}>{label('add')}</Button>}
      {edit && !parsed.success && <p role="alert">{label('invalid')}</p>}
      {parsed.success && <p role="status" className="text-sm">
        {estimate ? `${label('estimate')}: ${estimate.quantity} · ${range ?? label('list')} · ${display(String(estimate.discountPercent))}% · ` : ''}
        {estimate || !quote.tiers.length
          ? `${display(estimate?.unitCost ?? quote.listUnitCost)} ${quote.currency} (${label(quote.period)})`
          : label('unknown')}
        {monthly && quote.period === 'annual' && ` · ${display(monthly)} ${quote.currency} (${label('monthly')})`}
      </p>}
      {row.history.length > 0 && <details id="msp360-price-history">
        <summary className="cursor-pointer">{label('history')}</summary>
        <ol className="space-y-2 text-sm">
          {[...row.history].reverse().map((version, i) => <li key={i}>
            {version.effectiveFrom} · {display(version.listUnitCost)} {version.currency} ({label(version.period)})
            {version.renewalDate && ` · ${label('renewal')}: ${version.renewalDate}`}
            {version.quantityOverride !== undefined && ` · ${label('override')}: ${version.quantityOverride}`}
            {version.tiers.map(tier => <div key={tier.minimum}>{tier.minimum}+ · {display(String(tier.discountPercent))}%
              {tier.quotedUnitCost && ` · ${display(tier.quotedUnitCost)} ${version.currency}`}</div>)}
          </li>)}
        </ol>
      </details>}
    </>}
    <SettingsRow>
      {view?.canUpdate && <Button id="msp360-price-save" disabled={disabled || !edit || !parsed.success}
        onClick={() => void save()}>{label('save')}</Button>}
      <Button id="msp360-price-reload" variant="outline" disabled={loading || saving}
        onClick={() => { setEdit(undefined); setSaved(false); setReload(n => n + 1); }}>{label(edit ? 'discard' : 'reload')}</Button>
    </SettingsRow>
  </SettingsSection>;
}
