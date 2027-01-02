import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { z } from 'zod';
import { registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { isSupportedCurrency } from '@alga-psa/core/formatters';
import {
  msp360PricingUpdateSchema, msp360QuoteSchema, type Msp360PriceRow, type Msp360PricingView,
} from 'server/src/lib/api/schemas/msp360Pricing';
import {
  findSupplierOfferByKey, marketplaceCatalogTables, recordManualSupplierCost, upsertSupplierOffer, type MarketplaceSupplierOfferRow,
} from '../../marketplace/catalogMappingRepository';
import { marketplaceTables } from '../../marketplace/evidenceRepository';
import { findMsp360MarketplaceConnection, Msp360MarketplaceError, validateMsp360Sources } from './connectionRecord';
import { readMsp360Discovery } from './coverage';
import { hasMsp360SecretRefs, MSP360_MARKETPLACE_NAMESPACE } from './identity';
import { isMsp360CustomerLicense, msp360LicenseScope, msp360QuoteCatalog } from './licenseCatalog';
import { estimateMsp360LicenseCost } from './licenseEstimate';
import { msp360LicensePoolExternalId, MSP360_MARKETPLACE_STREAM_KEYS, MSP360_SEAT_UNIT, type Msp360MarketplaceSnapshot } from './records';

const countsSchema = z.object({
  observedAt: z.iso.datetime(),
  rows: z.array(z.object({ type: z.string(), quantity: z.number().int().nonnegative().nullable(), refs: z.array(z.string()) })),
});
type Counts = z.infer<typeof countsSchema>;
const historySchema = z.array(z.object({
  id: z.uuid(), actor: z.uuid(), savedAt: z.iso.datetime(), quote: msp360QuoteSchema,
}));
type History = z.infer<typeof historySchema>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyFor = (connectionId: string, type: string) => `msp360:quote:${connectionId}:${digest(type)}`;
const conflict = () => new Msp360MarketplaceError('pricing_conflict', 'MSP360 pricing or license counts changed. Reload before saving.');
const invalid = (message: string) => new Msp360MarketplaceError('invalid_pricing', message);

// Only a completed reader cycle supplies counts. Generic settings/config writes
// cannot change the tier, and a disappearing ID is not a confirmed release.
export function msp360PriceCounts(snapshot: Msp360MarketplaceSnapshot, previous: Counts | null): Counts {
  const old = new Map(previous?.rows.map(row => [row.type, row]));
  const rows: Counts['rows'] = [];
  for (const totals of snapshot.licenses) {
    const type = totals.licenseType;
    const prior = old.get(type);
    const held = !snapshot.licenseTypesComplete || totals.held || prior?.refs.some(ref => !totals.listedRefs.has(ref));
    const quantity = msp360LicenseScope(type) === 'tenant' ? Math.min(1, totals.paidTaken) : totals.paidTaken;
    rows.push({ type, quantity: held ? null : quantity, refs: held ? prior?.refs ?? [] : [...totals.paidRefs] });
    old.delete(type);
  }
  for (const row of old.values()) rows.push({ ...row, quantity: null });
  return { observedAt: snapshot.observedAt, rows };
}

async function pricingContext(trx: Knex.Transaction, tenant: string, accountScope: string) {
  const row = await findMsp360MarketplaceConnection(trx, tenant);
  if (!row) throw new Msp360MarketplaceError('not_set_up', 'Select Sync now before entering MSP360 costs.');
  const id = row.connection_id;
  if (row.status !== 'active' || !hasMsp360SecretRefs(row.credential_secret_refs)) throw conflict();
  const sources = await marketplaceTables(trx, tenant).sources().where({ connection_id: id });
  validateMsp360Sources(sources, accountScope);
  const discovery = readMsp360Discovery(row.config);
  if (sources.length !== MSP360_MARKETPLACE_STREAM_KEYS.length || !discovery) {
    throw new Msp360MarketplaceError('not_set_up', 'Complete Sync now before entering MSP360 costs.');
  }
  const counts = countsSchema.nullable().parse(row.metadata.msp360PriceCounts ?? null);
  const offers = await marketplaceCatalogTables(trx, tenant).supplierOffers()
    .where({ connection_id: id, account_scope: accountScope, provider_namespace: MSP360_MARKETPLACE_NAMESPACE })
    .where('offer_key', 'like', `msp360:quote:${id}:%`).forUpdate();
  return { id, row, counts, offers, trx, tenant, accountScope, observedAt: discovery.observedAt };
}
type Context = Awaited<ReturnType<typeof pricingContext>>;

function describePrice(ctx: Context, type: string, now: string, offer?: MarketplaceSupplierOfferRow) {
  const history = historySchema.parse(offer?.metadata.msp360Quotes ?? []);
  const active = history.filter(v => v.quote.effectiveFrom <= now.slice(0, 10))
    .sort((a, b) => a.quote.effectiveFrom.localeCompare(b.quote.effectiveFrom)).at(-1);
  const syncedQuantity = ctx.counts?.observedAt === ctx.observedAt
    ? ctx.counts.rows.find(row => row.type === type)?.quantity ?? null : null;
  const row: Msp360PriceRow = {
    licenseType: type, scope: msp360LicenseScope(type), syncedQuantity,
    version: digest([ctx.id, type, syncedQuantity, history.map(v => v.id), offer?.service_id]),
    history: history.map(v => v.quote), active: active?.quote ?? null,
    estimate: active ? estimateMsp360LicenseCost(active.quote, syncedQuantity) : null,
    supplierOfferId: offer?.supplier_offer_id ?? null, productId: offer?.service_id ?? null,
  };
  return { row, history, active };
}

async function pricingView(ctx: Context, now: string, canUpdate: boolean, canCreate: boolean): Promise<Msp360PricingView> {
  const types = new Set([...msp360QuoteCatalog, ...(ctx.counts?.rows.map(r => r.type) ?? [])]);
  const offers = new Map(ctx.offers.map(offer => [offer.offer_key, offer]));
  const serviceTypes = canUpdate && canCreate ? await tenantDb(ctx.trx, ctx.tenant).table('service_types')
    .where({ is_active: true }).orderBy('name').select('id', 'name') : [];
  return {
    canUpdate, serviceTypes, observedAt: ctx.counts?.observedAt === ctx.observedAt ? ctx.observedAt : null,
    licenses: [...types].map(type => describePrice(ctx, type, now, offers.get(keyFor(ctx.id, type))).row),
  };
}

export async function loadMsp360Pricing(knex: Knex, tenant: string, accountScope: string, canUpdate: boolean, canCreate: boolean) {
  return knex.transaction(async trx => pricingView(await pricingContext(trx, tenant, accountScope), new Date().toISOString(), canUpdate, canCreate));
}

async function mappedProduct(ctx: Context, type: string) {
  const identity = await marketplaceTables(ctx.trx, ctx.tenant).externalIdentities().where({
    connection_id: ctx.id, account_scope: ctx.accountScope, provider_namespace: MSP360_MARKETPLACE_NAMESPACE,
    entity_family: 'pool', external_id: msp360LicensePoolExternalId(type),
  }).first();
  if (!identity) return null;
  const mapping = await marketplaceCatalogTables(ctx.trx, ctx.tenant).subjectMappings().where({
    connection_id: ctx.id, subject_family: 'pool', external_identity_id: identity.identity_id,
    mapping_status: 'mapped',
  }).first();
  if (!mapping?.service_id) return null;
  if (mapping.unit_of_measure !== MSP360_SEAT_UNIT || (mapping.billing_term && mapping.billing_term !== 'monthly')) {
    throw invalid('The mapped license must have a monthly seat unit before applying supplier costs.');
  }
  return mapping.service_id;
}

async function checkProduct(ctx: Context, productId: string, currency: string, bySku = false) {
  const product = await tenantDb(ctx.trx, ctx.tenant).table('service_catalog').where({
    service_id: productId, item_kind: 'product', cost_currency: currency, is_active: true,
  }).forShare().first('is_license', 'license_billing_cadence', 'manufacturer');
  if (!product || (bySku && (!product.is_license || product.manufacturer !== 'MSP360'))
    || (product.license_billing_cadence && product.license_billing_cadence !== 'monthly')) throw conflict();
}

async function licenseProduct(
  ctx: Context, type: string, previousId: string | null, currency: string, actor: string,
  serviceTypeId: string | undefined, canCreate: boolean,
) {
  if (!isMsp360CustomerLicense(type)) return null;
  const { createProductCore, findProductBySkuCore, ProductCatalogCoreError } = await import('@alga-psa/billing/lib/catalog/productCatalogCore');
  const db = tenantDb(ctx.trx, ctx.tenant);
  const sku = `MSP360:${type.length <= 120 ? type : digest(type)}`;
  const mapped = await mappedProduct(ctx, type);
  if (previousId && mapped && previousId !== mapped) throw conflict();
  const known = previousId ?? mapped;
  const match = await findProductBySkuCore(ctx.trx, ctx.tenant, sku);
  if (known && match && known !== match.service_id) throw conflict();
  const productId = known ?? match?.service_id;
  if (productId) {
    await checkProduct(ctx, productId, currency, !known);
    return productId;
  }
  if (!canCreate) throw new Msp360MarketplaceError('catalog_denied', 'Creating a license requires service:create.');
  if (!serviceTypeId || !await db.table('service_types').where({ id: serviceTypeId, is_active: true }).first('id')) {
    throw invalid('Select an active catalog service type for the new license.');
  }
  const created = await createProductCore(ctx.trx, ctx.tenant, {
    service_name: `MSP360 ${type}`, custom_service_type_id: serviceTypeId, sku, manufacturer: 'MSP360',
    is_license: true, license_term: 'monthly', license_billing_cadence: 'monthly',
    unit_of_measure: MSP360_SEAT_UNIT, cost_currency: currency, cost: null,
  }, { unpriced: true }).catch(error => {
    if (error instanceof ProductCatalogCoreError && error.code === 'sku_conflict') throw conflict();
    throw error;
  });
  const { publishEvent } = await import('@alga-psa/event-bus/publishers');
  registerAfterCommit(ctx.trx, () => publishEvent({
    eventType: 'SERVICE_CATALOG_CREATED',
    payload: {
      tenantId: ctx.tenant, serviceId: created.serviceId, userId: actor, itemKind: 'product',
      changedFields: created.changedFields, timestamp: new Date().toISOString(),
    },
  }), `SERVICE_CATALOG_CREATED service=${created.serviceId}`);
  return created.serviceId;
}

async function applyPrice(ctx: Context, offer: MarketplaceSupplierOfferRow, now: string) {
  const type = offer.vendor_sku;
  if (!type || offer.offer_key !== keyFor(ctx.id, type)) throw conflict();
  const { active, row } = describePrice(ctx, type, now, offer);
  if (!active) return;
  const { quote } = active;
  const customer = isMsp360CustomerLicense(type);
  const unit = customer ? MSP360_SEAT_UNIT : row.scope;
  if (offer.currency_code !== quote.currency || offer.cost_authority_policy !== 'manual'
    || offer.mapping_status !== (customer ? 'mapped' : 'unmapped') || Boolean(offer.service_id) !== customer
    || offer.unit_of_measure !== unit || offer.billing_term !== (quote.period === 'one_time' ? 'one_time' : 'monthly')) throw conflict();
  // A flat unit cost needs no usage evidence. Never pick a volume tier from missing evidence.
  const estimate = row.estimate ?? (quote.tiers.length ? null : estimateMsp360LicenseCost(quote, 0));
  if (!estimate) return;
  if (offer.service_id) {
    const mapped = await mappedProduct(ctx, type);
    if (mapped && mapped !== offer.service_id) throw conflict();
    await checkProduct(ctx, offer.service_id, quote.currency);
  }
  const { minimum, unitCost, monthlyUnitCost } = estimate;
  const ref = `msp360:quote:${active.id}:${minimum ?? 'list'}`;
  const existing = await marketplaceCatalogTables(ctx.trx, ctx.tenant).offerCosts()
    .where({ supplier_offer_id: offer.supplier_offer_id, source_kind: 'manual', entry_kind: 'unit_cost',
      status: 'active', finality: 'estimated' }).whereNull('effective_end').first();
  if (existing?.source_evidence_ref === ref) return;
  if (existing && (!existing.source_evidence_ref.startsWith('msp360:quote:')
    || new Date(existing.effective_start).getTime() > Date.parse(now))) throw conflict();
  // Do not backdate a newly entered price or today's volume to earlier invoice periods.
  const basis = quote.quantityOverride === undefined && quote.tiers.length ? now : `${quote.effectiveFrom}T00:00:00.000Z`;
  const effectiveStart = active.savedAt > basis ? active.savedAt : basis;
  await recordManualSupplierCost(ctx.trx, ctx.tenant, {
    supplierOfferId: offer.supplier_offer_id, unit, currencyCode: quote.currency,
    unitCost: monthlyUnitCost ?? unitCost, effectiveStart, observedAt: now,
    attributedBy: active.actor, attributionNote: 'MSP360 supplier quote; volume range applied to all units.',
    sourceEvidenceRef: ref, contentFingerprint: digest([ref, existing?.cost_entry_id, now]),
    metadata: { quantity: row.estimate?.quantity ?? null, minimum, quotedPeriod: quote.period, periodUnitCost: unitCost,
      countSource: quote.quantityOverride === undefined ? 'sync' : 'override', observedAt: ctx.counts?.observedAt },
  });
}

export async function saveMsp360Pricing(
  knex: Knex, tenant: string, accountScope: string, actor: string, input: unknown, canCreate: boolean,
): Promise<Msp360PricingView> {
  const parsed = msp360PricingUpdateSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid(`Invalid ${issue.path.join('.') || 'pricing'}: ${issue.message}`);
  }
  const { licenseType: type, expectedVersion, quote, serviceTypeId } = parsed.data;
  if (!isSupportedCurrency(quote.currency)) throw invalid('Enter an ISO 4217 currency code.');
  const scope = msp360LicenseScope(type);
  if (serviceTypeId && !isMsp360CustomerLicense(type)) throw invalid('Internal purchases cannot have a catalog type.');
  if (scope === 'tenant' && (quote.quantityOverride ?? 0) > 1) throw invalid('A tenant purchase covers one tenant.');
  if (quote.period === 'one_time' && scope !== 'tenant') throw invalid('Only tenant purchases can be one-time costs.');
  return withTransaction(knex, async trx => {
    const ctx = await pricingContext(trx, tenant, accountScope);
    if (!msp360QuoteCatalog.includes(type) && !ctx.counts?.rows.some(row => row.type === type)) {
      throw invalid('Select a catalog or synced MSP360 license type.');
    }
    const now = new Date().toISOString();
    const offerKey = keyFor(ctx.id, type);
    const previous = ctx.offers.find(o => o.offer_key === offerKey);
    if (!previous && await findSupplierOfferByKey(trx, tenant, offerKey)) throw conflict();
    const { row, history } = describePrice(ctx, type, now, previous);
    if (expectedVersion !== row.version) throw conflict();
    const period = quote.period === 'one_time' ? 'one_time' : 'monthly';
    if (previous && (previous.vendor_sku !== type || !history.length || previous.cost_authority_policy !== 'manual'
      || previous.mapping_status !== (isMsp360CustomerLicense(type) ? 'mapped' : 'unmapped'))) throw conflict();
    if (previous && (previous.currency_code !== quote.currency || previous.billing_term !== period)) {
      throw invalid('Cannot mix currencies or recurring and one-time amounts on the same supplier offer.');
    }
    const next: History = [...history, { id: randomUUID(), actor, savedAt: now, quote }];
    const serviceId = await licenseProduct(ctx, type, previous?.service_id ?? null, quote.currency, actor, serviceTypeId, canCreate);
    if (previous?.service_id && previous.service_id !== serviceId) throw conflict();
    const offer = await upsertSupplierOffer(trx, tenant, {
      connectionId: ctx.id, accountScope, providerNamespace: MSP360_MARKETPLACE_NAMESPACE,
      offerKey, offerName: `MSP360 ${type}`, vendorSku: type, serviceId,
      unitOfMeasure: isMsp360CustomerLicense(type) ? MSP360_SEAT_UNIT : scope, currencyCode: quote.currency,
      billingTerm: period, costAuthorityPolicy: 'manual', resolvedBy: actor,
      metadata: { ...previous?.metadata, msp360Quotes: next },
    });
    ctx.offers = [...ctx.offers.filter(o => o.offer_key !== offerKey), offer];
    await applyPrice(ctx, offer, now);
    return pricingView(ctx, now, true, canCreate);
  });
}

export async function refreshMsp360Pricing(
  knex: Knex, tenant: string, connectionId: string, accountScope: string, snapshot: Msp360MarketplaceSnapshot,
) {
  await knex.transaction(async trx => {
    const ctx = await pricingContext(trx, tenant, accountScope);
    if (ctx.id !== connectionId || ctx.observedAt !== snapshot.observedAt
      || (ctx.counts && Date.parse(ctx.counts.observedAt) > Date.parse(snapshot.observedAt))) throw conflict();
    ctx.counts = msp360PriceCounts(snapshot, ctx.counts);
    await marketplaceTables(trx, tenant).connections().where({ connection_id: ctx.id }).update({
      metadata: { ...ctx.row.metadata, msp360PriceCounts: ctx.counts },
    });
    for (const offer of ctx.offers) await applyPrice(ctx, offer, snapshot.observedAt);
  });
}
