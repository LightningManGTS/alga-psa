// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ variant: _variant, children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange, placeholder, disabled, id }: any) => (
    <select id={id} aria-label={placeholder} value={value} disabled={disabled}
      onChange={event => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/SettingsSection', () => ({
  SettingsField: ({ children, label, htmlFor }: any) => <div><label htmlFor={htmlFor}>{label}</label>{children}</div>,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, options: any) => String(options?.defaultValue ?? key)
      .replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}));

import {
  Msp360ConnectionFields, emptyMsp360ConnectionDraft, msp360ConnectionInput,
} from '../../../../components/settings/integrations/msp360/Msp360ConnectionFields';

afterEach(cleanup);

describe('shared MSP360 connection fields', () => {
  it('shows a Backup-only integration only its credentials and names the integrations already using them', () => {
    const draft = { ...emptyMsp360ConnectionDraft(), rmmToken: 'stale-token', backupPassword: 'new-password' };
    render(<Msp360ConnectionFields
      consumer="marketplace"
      draft={draft}
      stored={{ hasRmmToken: true, hasBackupUsername: true, hasBackupPassword: true, consumers: { rmm: true, marketplace: false } }}
      disabled={false}
      onChange={vi.fn()}
    />);
    expect(screen.queryByLabelText('RMM API token')).toBeNull();
    expect(screen.getByLabelText('Backup API password')).toBeTruthy();
    expect(screen.getByText(/Also in use by RMM\./)).toBeTruthy();
    expect(msp360ConnectionInput('marketplace', draft)).toEqual({
      backupUsername: undefined,
      backupPassword: 'new-password',
      backupAuthHeader: 'Bearer',
      requestsPerMinute: 30,
    });
  });

  it('edits requests per minute as a number and keeps the stored budget when the field is cleared', () => {
    const onChange = vi.fn();
    const draft = emptyMsp360ConnectionDraft({ requestsPerMinute: 60 });
    render(<Msp360ConnectionFields consumer="rmm" draft={draft} stored={null} disabled={false} onChange={onChange} />);
    const field = screen.getByLabelText('Requests per minute');
    fireEvent.change(field, { target: { value: '45' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...draft, requestsPerMinute: 45 });
    fireEvent.change(field, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...draft, requestsPerMinute: undefined });
    expect(msp360ConnectionInput('rmm', { ...draft, requestsPerMinute: undefined }).requestsPerMinute).toBeUndefined();
  });
});
