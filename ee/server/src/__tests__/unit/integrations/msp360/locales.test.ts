import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MSP360_SYNC_STORAGE_MEASURES,
  MSP360_SYNC_STREAM_KEYS,
  MSP360_SYNC_WARNING_CODES,
} from '../../../../components/settings/integrations/msp360/msp360CoverageModel';
import { MSP360_CONNECTION_CONSUMERS } from '../../../../lib/integrations/msp360/connectionConsumers';
import { MSP360_ALERT_SIGNAL_IDS } from '../../../../lib/integrations/msp360/rmmSettings';

const repoRoot = path.resolve(__dirname, '../../../../../../..');
const read = (relativePath: string) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

/** One entry per MSP360 label group. Each integration's branch adds its own group here. */
const BLOCKS: Array<{ name: string; path: string[]; source: string | string[] }> = [
  {
    name: 'Marketplace card',
    path: ['integrations', 'marketplace', 'msp360'],
    source: [
      'ee/server/src/components/settings/integrations/Msp360MarketplaceSettings.tsx',
      'ee/server/src/components/settings/integrations/Msp360CoverageTable.tsx',
      'ee/server/src/components/settings/integrations/msp360/Msp360Pricing.tsx',
    ],
  },
  {
    name: 'shared connection',
    path: ['integrations', 'msp360', 'connection'],
    source: 'ee/server/src/components/settings/integrations/msp360/Msp360ConnectionFields.tsx',
  },
  {
    name: 'RMM card',
    path: ['integrations', 'rmm', 'msp360'],
    source: 'ee/server/src/components/settings/integrations/Msp360IntegrationSettings.tsx',
  },
];

const locales = ['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'af', 'xx', 'yy'];

const block = (locale: string, keyPath: string[]) =>
  keyPath.reduce<unknown>(
    (node, key) => (node as Record<string, unknown> | undefined)?.[key],
    JSON.parse(read(`server/public/locales/${locale}/msp/integrations.json`)),
  ) as Record<string, unknown>;

const leaves = (value: unknown, prefix = ''): string[] =>
  value && typeof value === 'object'
    ? Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key))
    : [prefix];

const valueAt = (root: Record<string, unknown>, dotted: string): unknown =>
  dotted.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], root);

// Same rule as scripts/validate-translations.cjs: a count key carries every CLDR
// category the locale produces for integer counts 0..100, plus 'other'.
const PLURAL_SUFFIXES = ['zero', 'one', 'two', 'few', 'many', 'other'];
const pluralBase = (key: string) => {
  const index = key.lastIndexOf('_');
  const suffix = index === -1 ? '' : key.slice(index + 1);
  return PLURAL_SUFFIXES.includes(suffix) ? { base: key.slice(0, index) } : null;
};
const requiredCategories = (locale: string) => {
  const rules = new Intl.PluralRules(locale === 'xx' || locale === 'yy' ? 'en' : locale);
  const categories = new Set(['other']);
  for (let count = 0; count <= 100; count++) categories.add(rules.select(count));
  return categories;
};
const expectedKeys = (keyPath: string[], locale: string) => {
  const keys = new Set<string>();
  for (const key of leaves(block('en', keyPath))) {
    const plural = pluralBase(key);
    if (!plural) {
      keys.add(key);
      continue;
    }
    for (const category of requiredCategories(locale)) keys.add(`${plural.base}_${category}`);
  }
  return [...keys].sort();
};
const placeholders = (text: unknown) => (typeof text === 'string' ? (text.match(/\{\{\w+\}\}/g) ?? []).sort() : []);

describe.each(BLOCKS)('MSP360 locale keys: $name', ({ path: keyPath, source }) => {
  it.each(locales)('%s defines every English key and no extras', locale => {
    expect(leaves(block(locale, keyPath)).sort()).toEqual(expectedKeys(keyPath, locale));
  });

  it.each(locales.filter(locale => locale !== 'en'))('%s keeps the English placeholders', locale => {
    const english = block('en', keyPath);
    const translated = block(locale, keyPath);
    for (const key of leaves(english).filter(leaf => !pluralBase(leaf))) {
      expect(placeholders(valueAt(translated, key)), key).toEqual(placeholders(valueAt(english, key)));
    }
  });

  it.each(Array.isArray(source) ? source : [source])('every label %s requests resolves in English', source => {
    const prefix = `${keyPath.join('.')}.`;
    const requested = [...read(source).matchAll(new RegExp(`'${prefix.replace(/\./g, '\\.')}([A-Za-z_.]+)'`, 'g'))]
      .map(match => match[1]);
    expect(requested.length).toBeGreaterThan(0);
    const english = block('en', keyPath);
    for (const key of requested) {
      expect(valueAt(english, key) ?? valueAt(english, `${key}_other`), key).toBeTruthy();
    }
  });
});

describe('MSP360 Marketplace sync labels', () => {
  // The coverage table builds these keys from server codes, so no literal key names them.
  const coverage = (locale: string) => block(locale, ['integrations', 'marketplace', 'msp360', 'coverage']);

  it.each(locales)('%s labels every sync warning, stream and storage measure', locale => {
    const labels = coverage(locale);
    for (const code of MSP360_SYNC_WARNING_CODES) expect(valueAt(labels, `warnings.${code}`), code).toBeTruthy();
    for (const stream of MSP360_SYNC_STREAM_KEYS) expect(valueAt(labels, `streams.${stream}`), stream).toBeTruthy();
    for (const measure of MSP360_SYNC_STORAGE_MEASURES) expect(valueAt(labels, `measures.${measure}`), measure).toBeTruthy();
  });
});

describe('MSP360 consumer labels', () => {
  it.each(locales)('%s translates every registered MSP360 integration', locale => {
    const consumers = block(locale, ['integrations', 'msp360', 'connection', 'consumers']);
    for (const consumer of MSP360_CONNECTION_CONSUMERS) {
      expect(consumers[consumer.key], consumer.key).toBeTruthy();
    }
  });
});

describe('MSP360 RMM condition signals', () => {
  // The card builds these keys from the signal id, so the source scan above cannot see them.
  it.each(locales)('%s has a label and help text for every alert signal', locale => {
    const signals = block(locale, ['integrations', 'rmm', 'msp360', 'signals']);
    for (const id of MSP360_ALERT_SIGNAL_IDS) {
      expect(valueAt(signals, `${id}.label`), `${id}.label`).toBeTruthy();
      expect(valueAt(signals, `${id}.help`), `${id}.help`).toBeTruthy();
    }
  });
});
