# MSP360 Marketplace Licensing and Data Usage Sync (Enterprise)

- **Date:** 2026-12-28
- **Status:** Planned. Vendor facts verified against MSP360's published
  Managed Backup API v2 specification (snapshot in
  [`../2026-12-28-msp360-rmm-integration/evidence/`](../2026-12-28-msp360-rmm-integration/evidence/msp360-managed-backup-api-v2.swagger.json));
  nothing verified against a live tenant.
- **Provider key:** `msp360` (Marketplace provider contract `1.0`)
- **Depends on:** [`../2026-12-28-msp360-rmm-integration/PRD.md`](../2026-12-28-msp360-rmm-integration/PRD.md)
  (connection, company mapping and the shared MSP360 client + emulator) and the
  Marketplace & Subscription Core
  ([`../2026-12-18-marketplace-subscription-core/PRD.md`](../2026-12-18-marketplace-subscription-core/PRD.md),
  slices S1–S9 shipped; the adapter contract is documented in
  [`ee/docs/guides/marketplace-adapter-author-guide.md`](../../../docs/guides/marketplace-adapter-author-guide.md)).
- **Upstream state at plan date:** verified against `origin/main` `fc4bfb24c5`
  (re-checked 2026-12-28 after a 33-commit delta since first scoping). The
  contract is still `1.0`, no live provider is registered, and no marketplace
  core file changed — the plan's shape is unaffected. Two additive facts to
  track: open PR #5164 (AMP 2.13) adds the marketplace tables to tenant
  export/import, and main's
  [`packages/jobs/src/lib/migrations/uncarriedRecords.ts`](../../../../packages/jobs/src/lib/migrations/uncarriedRecords.ts)
  currently lists `marketplace_pricing` as an **uncarried** record family —
  see § 7 "Tenant portability".

## 1. Outcome and release boundary

An MSP running MSP360 can see, inside Alga Billing, what they bought and what
they consumed from MSP360: activated license counts per license type and
company, monthly storage consumption, and the dated cost evidence behind a
recurring charge — and can bind that evidence to client contract lines so
recurring invoices track actual MSP360 usage, the same way MSP360's own
ConnectWise and HaloPSA connectors bill storage and activated licenses today.

This card is **an adapter, not a subsystem**. Everything it delivers is expressed
through the versioned Marketplace provider contract (`1.0`): two readers
(procurement and consumption), normalized records, checkpoints, and tenant-scoped
secret references. A conformant adapter requires **zero changes** to Billing,
Products, Workflow Designer or invoice rendering — the core's pools, pricing
policies, bindings, issue queue, renewal triggers and invoice appendix already
exist and are gated behind the `marketplace-core` / `marketplace-subscriptions`
flags. The adapter registers through the enterprise integration boundary
(`@enterprise` placement under `ee/`), so Community Edition builds carry no
MSP360 marketplace code at all, exactly as they carry no marketplace providers
at all.

Out of scope: writing back to MSP360 (license grant/release/revoke, plan
changes) — v1 of the marketplace core is provider-read-only by design;
backup **operational** visibility (jobs, jobs history, failed-backup tickets),
which waits on upstream backup-handling fixtures; MSP360 reseller/OEM wholesale
pricing, which is not exposed by the public API at all; and the AI/MCP surface,
which is a separate card.

## 2. Provider contract and evidence

Register `msp360` with contract version `1.0`, both reader kinds, capability
metadata only at discovery, zero I/O and zero auto-registration on module
import. Credentials are declared as `storageMode: 'tenant_secret_ref'` and
reuse the **same tenant secrets** the RMM card created
(`msp360_backup_api_username`, `msp360_backup_api_password`); the adapter must
not add a second copy of them. Connection state (active/inactive, last
successful test) is shared through the existing `rmm_integrations` row for
`msp360`; the marketplace runner consumes a connection, it does not own one.

**Procurement reader** (`procurement`), paged by company:

| Record family | MSP360 source | Notes |
|---|---|---|
| `offer` | License type vocabulary + `GET /api/Packages` storage quota rows | MSP360 has no per-offer catalogue endpoint. An offer is a (license type) or (storage quota term) under the provider account, with the package's GB allowance and Glacier flag as terms. Vendor namespace scopes the offer id |
| `subscription_term` | Postpayment account posture (`GET /api/Accounts`, license settings on `GET /api/Companies`) | Terms are monthly, billed by assigned days excluding trial days, with the documented monthly/annual minimums as floor terms. Renewal semantics: monthly postpayment has no renewal date; emit a reconciliation-cycle term (`monthly`) rather than inventing one |
| `statement` | `GET /api/Billing` (+ `PUT /api/Billing` to select the reporting month and company, `PUT /api/Billing/Details` for per-user detail) | One dated monetary statement per reporting month, company-scoped where the filter supports it. `StatisticBilling` per-user rows (plan, storage, restore, total cost) become row-level evidence with company attribution. Cost currency is the account's; never infer exchange rates |

**Consumption reader** (`consumption`), paged by license type then company:

| Record family | MSP360 source | Notes |
|---|---|---|
| `pool` | `GET /api/Licenses?isAvailable=…` aggregated per license type | Seats are integer balances: taken + available = pool. Trial rows are excluded from billable pools and emitted as a separate explicitly-labelled observation. `IsTrial`, `LicenseType`, expiration carried as evidence |
| `assignment` | License rows' `ComputerName`/`UserID` joined to the company map, and `GET /api/Companies` license settings | Subject identity scopes by tenant, connection, account and provider namespace; the company id from the RMM card's mapping table is the attribution key where available. Unattributed shares stay at pool scope |
| `gb_month` | `GET /api/Billing` (`CurrentSpaceUsed` daily-updated, `AverageSpaceUsed` monthly) and `GET /api/Packages` quotas | Units declared explicitly (`gb_month`, `gb`); the daily-vs-monthly distinction is preserved as effective-date basis, never blended. `TotalRestore` is usage with its own measure |
| `explicit_zero` / `removed` | License release/revoke visible as a row disappearing between observations | Only an explicitly complete authoritative scope may infer removal, per the core's feed semantics |

Checkpointing, deduplication (source identity + revision or canonical content
fingerprint), late/out-of-order admission, observed-vs-effective time, and run
history are all owned by the core runner. The adapter's job is exactly: the
`Provider/Login` exchange and its 401 re-login once, offset paging
(`/api/Computers/{offset}/{count}` style path paging; month selection via
`PUT /api/Billing` before a billing read), translation of the 34-value license
enum and the billing/statistics payloads into normalized records, and
`MarketplaceReaderError` classification (`retryable` on 429/5xx/timeout,
`invalid_credentials` on auth failure, `unsupported_measure` where a license
type has no Alga-compatible unit).

The unpublished parts of the vendor model are handled the same way as in the
RMM card: the license-type enum vocabulary and the billing units
(`CurrentSpaceUsed` scale, reconciliation against invoices) are phase-0 items;
until verified, the adapter declares only the measures phase 0 confirmed, and
unknown license types become **row-level rejections**, never silent zeros.

## 3. Catalogue and mapping

MSP360 offers map to existing Alga products through the core's catalog mapping
service; this card contributes the vendor side only:

- Vendor product identity: `license:<LicenseType>` and `storage:<packageId>`
  namespaced under account + provider namespace, stable across syncs.
- Multiple MSP360 term variants (monthly postpayment, annual prepay, trial) may
  map to one Alga product; the core already owns multi-offer-per-product
  semantics and ambiguity review.
- The company → Alga client attribution reuses the **existing**
  `rmm_organization_mappings` rows created by the RMM card as the resolver
  seed: an assignment whose company id has a mapped client resolves through it;
  everything else stays unattributed at pool scope. No new mapping table.
- Unmapped evidence remains available for later mapping and replay, per the
  core's rules.

The MSP-side decisions (which product, which pricing policy, which binding) are
operator work in the existing billing-admin surfaces under the
`marketplace-subscriptions` flag; this card adds no new screens.

## 4. Contracts, markup and billing

All billing behaviour is the core's, exercised through bindings this card makes
possible:

- A recurring MSP360 resell line binds to a pool (license seats) or to
  statement-driven cost (storage), with the core's quantity authorities:
  seats follow allocated purchases or assigned units; storage follows dated
  consumption evidence.
- Pricing uses the core's markup/target-margin policies over the statement cost
  evidence, or fixed contract prices. The adapter supplies cost and quantity;
  it never computes a sell price.
- Mid-period seat changes produce the core's dated quantity segments and
  ordinary true-up. MSP360's bill-by-assigned-day postpayment maps naturally to
  that representation; the adapter supplies the dated observations and the core
  does the proration.
- Issued invoices keep their snapshot; a late billing correction on the MSP360
  side becomes a core reconciliation issue, never a silent restatement.

## 5. Operations, invoice evidence and workflows

Everything here is the core's S16/S14/S15/S18 surface becoming live for a real
provider for the first time:

- Integration Settings → Marketplace shows the `msp360` connection's sync
  health, coverage, last successful run, stale-data diagnostics, row rejections
  and retry controls, because the runner records them.
- Billing Issue Queue receives the core's reconciliation issues when
  procurement, assignment and billed quantities disagree — including the
  predictable first-month cases (trial rows, unattributed licenses, a company
  not yet mapped).
- The renewal-window trigger fires on the reconciliation-cycle term with the
  configured lead window (monthly terms make the "cancellation deadline" the
  month boundary; the core's labelled fallback handles the annual case).
- The optional customer-safe licence breakdown on invoices and the client
  portal renders from the core's snapshot; this card only ensures the segments
  are populated and company-attributed.

## 6. Implementation slices

| Slice | Depends on | Deliverable and independently releasable posture |
|---|---|---|
| S1 | RMM card S1 | Provider registration (`msp360`, contract `1.0`, capabilities, shared tenant secrets), adapter module skeleton under `ee/server/src/lib/integrations/msp360/marketplace/`, connection bridging to `rmm_integrations`. Dark: registered only when the connection is configured; zero I/O on import |
| S2 | S1 | Procurement reader: offers, terms, dated statements with month selection and company filtering. Dark until configured; conformance-passing in procurement mode |
| S3 | S1 | Consumption reader: license pools, trial separation, assignments via company mapping, gb_month storage usage with explicit units and date bases. Dark until configured; conformance-passing in consumption mode |
| S4 | S2, S3 | License-type vocabulary handling: unit/value-type declarations per measure, row rejections for unknown types, currency rules. Dark until configured |
| S5 | S1 (emulator) | Emulator extension: license/billing/packages wire surface, controls (`set-license-count`, `issue-storage-usage`, `advance-billing-month`, `set-billing-cost`, `expire-license`), faults (auth expiry mid-walk, month-filter drift), lifecycle scenario `msp360-license-lifecycle.yaml`, and `npm run marketplace:conformance -- --adapter … --mode …` wired into CI |
| S6 | S2–S5 | End-to-end proof against the emulator through real application and DB paths: sync runs, evidence lands, pools form, an operator binding (scripted) drives a dated contract change, an invoice snapshot segment appears. No live vendor |
| S7 | S6 | Operator docs (`docs/integrations/msp360-marketplace.md`), the assumed-list, and the phase-0 live-tenant punch list handed to whoever holds the demo tenant |

All migrations are additive and additive-only (the core already created every
marketplace table; this card expects **zero** new tables, and phase 0 must
confirm that). Writes activate only for explicitly configured connections and
bindings. Ordinary product, price-book, contract and invoice behaviour is
unchanged throughout rollout.

## 7. Acceptance and downstream handoff

Against the emulator, with two mapped companies sharing one license-type pool:

- A sync produces offers, terms and a dated statement for the current
  reporting month; re-running the identical sync produces no new revisions
  (fingerprint dedup) and advances no checkpoint twice.
- 40 licenses of one type with 36 taken and 4 available form one integer pool;
  5 trial rows never join the billable pool; releasing a license mid-month is
  observed as a dated change and produces exactly one dated quantity segment on
  a bound prorating contract.
- Storage: `CurrentSpaceUsed` and `AverageSpaceUsed` land as distinct measures
  with distinct date bases; a bound storage line prices from the statement at
  the policy rate; the two client invoices split the pool by their attributed
  shares and the residual stays visible at pool scope exactly once.
- An unmapped company's licenses appear in the Issue Queue as one open issue
  across repeated syncs and resolve to no charge.
- `npm run marketplace:conformance` passes in procurement, consumption and
  combined modes against both the built-in fixtures and this adapter;
  `npm run guard:ee-import-counterpart`, server and ee/server typecheck pass.
- With `marketplace-core` off, every surface this card lights up is absent in
  CE and inert in EE, and the runner performs zero MSP360 requests.

**Tenant portability (AMP).** Marketplace records now interact with tenant
export/import: open PR #5164 (AMP 2.13) extends export to the marketplace
pricing tables, and while it is unmerged main treats `marketplace_pricing`
(policies, versions, assignments, decisions, publications, review issues,
contract item bindings, quantity applications, reconciliation issues, invoice
evidence snapshots/segments) as **uncarried** — an operator moving tenants gets
a labelled warning, not silently-stale pricing. This card changes no AMP
behaviour, but its acceptance must be re-checked against whichever AMP version
is current at implementation time, and the operator doc must state which
MSP360 marketplace records survive a tenant transfer (connection secrets never
do; synced evidence re-derives from the vendor on next sync).

Handoff: the adapter ships the capability matrix for `msp360`, sample
normalized input/output per record family, the credential requirements, and the
updated adapter-author guide line that names MSP360 as the first live provider.
The live-tenant phase-0 items (units, enum vocabularies, invoice reconciliation)
are handed over as an explicit list; until they close, `docs/integrations/msp360-marketplace.md`
labels the affected measures emulator-verified only.

## 8. Decisions for slice review

- The provider account (not a distributor) is the procurement source; MSP360
  reseller wholesale pricing is out of scope because the public API does not
  expose it. If the partner program later provides wholesale feeds, a second
  procurement reader registers under the same provider key without core change.
- Trial licenses are always separated, never billed, and their absence from
  billable pools is an explicit labelled observation.
- Monthly postpayment is modelled as a reconciliation-cycle term; no synthetic
  renewal date is invented. The renewal-window trigger therefore fires on the
  month-boundary basis for monthly accounts.
- Assignments attribute only through existing company mappings; the adapter
  never guesses a client, and unattributed shares remain at pool scope.
- License grant/release/revoke stay out of v1. When writes come, they follow the
  core's follow-on ordering/provisioning cards, not an adapter-specific
  mutation path.
- No new `CAPABILITY_KEY` is claimed for marketplace or for `msp360`. The
  capability kernel (`packages/core/src/lib/capability.ts`) is the durable
  entitlement axis and marketplace is not on it yet; this card keeps the
  existing `marketplace-core` / `marketplace-subscriptions` release flags as
  the gate. If the platform later promotes marketplace to a capability key,
  that migration belongs to the core, not to this adapter.
