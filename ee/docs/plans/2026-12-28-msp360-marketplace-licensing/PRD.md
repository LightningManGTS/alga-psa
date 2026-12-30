# MSP360 Marketplace Licensing and Data Usage Sync (Enterprise)

- **Date:** 2026-12-28. **Status:** planned. Limited read-only MCP samples
  verified; the REST feeds and supplier invoice are not yet verified.
- **Provider:** `msp360`, Marketplace contract `1.0`, read-only.
- **Dependencies:** the shared MSP360 connection and emulator from the RMM plan
  (`2026-12-28-msp360-rmm-integration`): Backup client, credentials, throttle
  and company directory. The MSP360 RMM integration is optional; when present,
  its company mappings seed attribution.
  [Marketplace & Subscription Core](../2026-12-18-marketplace-subscription-core/PRD.md)
  for ingestion, catalog, reconciliation and billing.
- **Evidence:** [Managed Backup v2 Swagger](https://api.mspbackups.com/help/v2/swagger).
  See the reviewed schema digest in the [scratchpad](./SCRATCHPAD.md#evidence-and-working-baseline). The
  [fixture ledger](./SCRATCHPAD.md#fixture-ledger) is the build and review checklist.
- **Baseline:** Marketplace core and AMP reviewed through `47d9d106b8`.
  Recheck the core and AMP version on integration. This is not a live provider
  announcement.

## 1. Outcome and release boundary

### Problem

An MSP needs to explain which MSP360 licenses were used by each client and
how much storage was consumed in a billing month. Today an operator can count
licenses and copy a report, but a current seat count cannot reconstruct last
month's assignments. A customer's storage charge is not necessarily the MSP's
cost. Treating either as purchase evidence can create an incorrect invoice.

### Goals

1. Show dated procurement and consumption evidence, with a path from each
   quantity back to provider, account, company, measure and reporting period.
2. Reconcile paid capacity, assigned seats, spare capacity, unmapped shares
   and trials separately. Let the operator see why a line is held.
3. Allow verified evidence to drive existing product mappings, pool funding,
   bindings, markup or agreed pricing, and invoice explanations. Reproduce
   the calculation after a correction without rewriting an issued invoice.
4. Prove the complete path without a vendor tenant in CI. A capability can
   ship only as far as its evidence allows: visibility, attribution, then
   billing. An emulator pass alone never qualifies a monetary feed.

### Non-goals

- No license grant, release, revoke, ordering, provisioning, package edits,
  company creation, vendor pricing changes or writes to an MSP360 account.
- No backup jobs, monitoring, incident tickets, device actions, new remote
  access mechanism, AI/MCP feature or second RMM connection.
- No guessed wholesale price, tax, exchange rate, minimum charge, historical
  assignment curve, renewal deadline or automatic product/client creation.
- No new invoice renderer, pricing engine, dashboard, core entity family or
  general-purpose scheduler. No CE provider implementation. A missing core
  seam is a review blocker, not permission to add a provider-specific bypass.

### Users and flows

**Integration administrator**

1. Enter the MSP360 Backup credentials in the shared MSP360 connection, from
   Marketplace settings or the RMM card; the other page shows them as already
   saved. Marketplace settings follow the RMM screen: the administrator picks
   a supported marketplace from a list and that product's card opens. MSP360's
   card shows the Backup credentials, Save and Test. The Marketplace core owns
   the list and the connection and source panels beneath the card; that list is
   not built yet, so see [Anticipated-only UI boundary](#anticipated-only-ui-boundary)
   for what this slice ships and what it only anticipates. If the
   tenant also uses MSP360 RMM, discover companies there and map A and B to
   separate Alga clients, leaving C unmapped deliberately. Marketplace does not
   require RMM to be on.
2. In Marketplace settings select MSP360, test the Backup credentials, confirm
   provider account and enable
   only validated sources. Display connection health, requested streams,
   scope, last successful run and the reason an unavailable stream is held.
3. Start an explicit sync, inspect the run and retry a failed source. No
   automatic schedule, and nothing turns on or bills because RMM was turned on
   or because credentials were saved.
4. Pause the source to stop ingestion without deleting history. After a
   credential change on either page, test Marketplace again before it resumes;
   turning RMM off or on does not change Marketplace. Do not silently adopt a different
   provider account under a previous connection's identities.

**Billing administrator**

1. Review offers and map them to products. Confirm the license type, package,
   unit and cost authority before assigning a pricing policy.
2. Review company attribution, link the subscription to the appropriate pool,
   allocate capacity and bind a contract item. Choose `assigned`, `procured`,
   `contracted` or `cost_only` deliberately; the choices are not synonyms.
3. Preview the dated quantities, residual and price. Resolve incomplete
   evidence in sync health or a billing issue. Apply through the core and
   compare the draft with the approved supplier statement.
4. After issue, view the retained explanation. A subsequent correction is
   a reconciliation decision, not a retroactive change to that snapshot.

**Client contact** sees only the existing optional customer-safe breakdown
of their own invoice. No MSP cost, other companies, raw license identifiers,
internal support notes or provider response is exposed.

### Anticipated-only UI boundary

Maintainer direction, recorded during review of the first card PR: Marketplace
settings will work like the RMM screen — the operator picks from a list of
supported marketplaces and that product's card opens — and what exists today is
the core module each product plugs into. The list, the selector and the panels
around the card are upstream work that has not landed yet.

This slice therefore ships the plug-in point and stops. It anticipates the
surrounding UI through stable seams instead of writing code for it and leaving
it unwired or guessing at core behaviour.

| Piece | In this slice | Anticipated seam only |
|---|---|---|
| Product card (Backup credentials, Save, Test) | shipped — `Msp360MarketplaceSettings.tsx` | — |
| List entry (id, title, mark, lazy load, Enterprise gate) | shipped — `MSP360_MARKETPLACE_CARD` | nothing imports it yet |
| Space under the card | shipped — optional `children` slot | core passes its sources panel there |
| Supported-marketplace list and selector | not written | core page that renders the entry |
| Mounting the card in production | not written | one registration line in that core page |
| Connection and source records, Disconnect | not written | core operations and controls |
| Provider registration so `msp360` is selectable | not written | core bootstrap in the settings and job processes |

Consequences a reviewer should expect:

- No production page imports the card or the list entry, so the card is
  unreachable in the shipped UI until the core list exists. The card and its
  actions are covered by component and action tests, not by a page test.
- Nothing here edits `MarketplaceIntegrationSettings.tsx`, its "Add
  connection" dialog, or the generic connection routes. The current flat
  connection list keeps working unchanged.
- Nothing creates, enables or disables a `marketplace_connections` row, and no
  Disconnect is faked. Setup stays explicit and belongs to the core.
- When the core list lands, adopting MSP360 is expected to be one registration
  plus passing the sources panel as `children`. If it needs more than that,
  treat it as a core seam gap and raise it rather than adding a provider
  specific bypass.

## 2. Provider contract and evidence

### Reuse and implementation map

Read the [adapter author guide](../../guides/marketplace-adapter-author-guide.md)
and [independent adapter](../../examples/marketplace-adapter/independentFixtureAdapter.ts).
All new runtime provider code belongs under `ee/`. The following are planned
responsibilities, not one mandatory file per row.

| Location | Responsibility | Boundary to prove |
|---|---|---|
| `ee/server/src/lib/integrations/msp360/backupApiClient.ts` | Shared MSP360 login, exchange, per-tenant throttling, HTTP limits, one bounded re-login | Extend typed read methods; no second token cache or HTTP stack |
| `ee/server/src/lib/integrations/msp360/companyResolution.ts` | Current company directory and scoped mapping lookup | Extend for user/company keys, not a new matching database |
| `ee/server/src/lib/integrations/msp360/connectionConsumers.ts`, `credentials.ts` | Shared MSP360 connection; Marketplace is already an entry using only the Backup credentials | Use `saveMsp360Connection(tenant, 'marketplace', …)` and the shared actions and form; no second copy of the credentials |
| `ee/server/src/lib/integrations/msp360/marketplace/adapter.ts` | Pure factory, credential slots, streams, measures, reader map | No import-time registration, vendor calls, flags or secret reads |
| `.../marketplace/connection.ts` | Explicit setup, source configuration and authorization using the shared MSP360 connection | No tenant state captured in a process-wide provider object |
| `.../marketplace/records.ts` | Typed decoding, identities, exact values, time and row rejections | Pure, deterministic, no Knex or billing imports |
| `.../marketplace/procurement.ts`, `consumption.ts` | Stream dispatch and bounded normalized pages | Both use the same reporting and licensing translations |
| `ee/server/src/lib/integrations/marketplace/` | Existing registry, operations, runner, evidence repository, coverage and downstream services | Use public exports; keep vendor logic out of core |
| `packages/emulators/msp360/` | Extend RMM emulator with deterministic reports and controls | No provider runtime dependency on emulator code |
| `ee/server/src/__tests__/integration/` | Adapter factory harness, wire and migrated-DB proof | Test-only injected dependencies; never enabled by tenant config |

Enterprise code uses `@ee/lib/integrations/marketplace`. Shared callers use
`@enterprise/lib/integrations/marketplace` and the existing inert CE surface
under `packages/ee/`. If a new cross-edition entry point is unavoidable it
needs an inert counterpart and the counterpart guard in the same slice.

### Registration, connection and job lifecycle

The provider descriptor, shared MSP360 connection, marketplace connection and source
are four different things. Registration is metadata, not tenant activation.

1. Import leaves `defaultMarketplaceProviderRegistry` empty. An explicit EE
   bootstrap installs the factory once per registry in both settings and job
   execution paths. Test cold starts independently; a UI process cannot
   register a provider in another process. Repeated bootstrap is idempotent;
   a different registration under the same key must be surfaced.
2. Discover frozen capabilities for `msp360`. Declare procurement and
   consumption only with their actual enabled contract descriptors. Do not
   mutate a shared registration when a single tenant lacks a license type.
3. On explicit setup require the shared MSP360 Backup credentials, run a
   successful Backup credential test and confirm account identity. Record
   the connection version tested; it does not depend on an MSP360 RMM
   integration being present or on. Through
   `createMarketplaceConnectionAndSources` provision `marketplace_connections`
   and `marketplace_sources` with the stable
   account scope, namespace, reader kind, stream and allowed secret refs.
   Reuse the existing connection on repeat setup. Fail closed on mismatch.
4. Require two `tenant_secret_ref` slots (`secretKind: custom`) for
   `msp360_backup_api_username` and `msp360_backup_api_password`. Resolve only
   those names for this tenant. No RMM bearer, copied password, token, arbitrary
   user-supplied secret reference or endpoint in the connection, payload or
   checkpoint. The Backup auth header and request budget come from the shared
   connection. The runner preflights references; the reader receives refs,
   not plaintext. Construct the shared client only inside authorized work.
5. Use `marketplace-reader-ingest` with tenant, connection and source ids.
   `server/src/lib/jobs/handlers/marketplaceReaderIngestHandler.ts` is an EE
   entry point, **not** an automatic schedule. Temporal forwards this job in
   `ee/temporal-workflows/src/activities/job-activities.ts`. Prove a manual
   run and retry through the actual execution process, not only a test registry.
6. A paused/disabled source, removed shared credentials, a credential change
   not yet re-tested in Marketplace, a changed provider
   account or lost entitlement blocks queued and manual work. Invalidate
   cached sessions on rotation, require an explicit re-test and check binding
   again before resuming a page. Marketplace and RMM are turned on and off
   separately: disabling marketplace alone must not disable inventory, and
   turning RMM off does not stop Marketplace. Disconnecting either removes the
   shared credentials only when the other is off too. Preserve history and
   last-good evidence; never signal removal.

### Wire contract

All routes below are relative to `https://api.mspbackups.com`. The shared MSP360
transport owns deployment-only `MSP360_BACKUP_API_BASE_URL` for the emulator,
redirect policy, size/time limits and credential isolation. Only the listed
read operations and login are in scope. Confirm the reporting PUT behavior
with the vendor before enabling it on a live account.

| Method and route | Documented successful shape | Consumption and limits |
|---|---|---|
| `POST /api/Provider/Login` | `LoginUserBindingModel` → object | Reuse RMM auth; token field, accepted header and lifetime need direct confirmation |
| `GET /api/Companies` | `CompanyModel[]` | Stable `Id`, `Name`; `DefaultLicense` and `AllowedLicenses[]` are integer codes, not purchases |
| `GET /api/Users` | `UsersModels[]` | Candidate join `ID` → `Company` string. Verify meaning and access. Do not persist contact fields |
| `GET /api/Licenses` | `LicensesModels[]`; [method reference](https://api.mspbackups.com/Help/Api/GET-api-Licenses_isAvailable) defaults `isAvailable` to `false` | `ID`, string `LicenseType`, `IsTrial`, `IsTaken`, `UserID`, `DateExpired`. Compare omitted and explicit values; the default does not prove paid inventory completeness |
| `GET /api/Packages` | `PackagesModels[]` | `ID`, `Enabled`, `StorageLimit`, `RestoreLimit`, `UseRestoreLimit`, Glacier fields, `Cost`. Limits are labeled “In Gb”; neither a usage value nor proof of wholesale cost |
| `GET /api/Billing` | `BillingModels` | Reporting-month summary; do not assume historical scope or finality |
| `PUT /api/Billing` | `FilterTotalModels { Date, CompanyName }` → `BillingModels` | Consume the returned report directly. [Method defaults](https://api.mspbackups.com/Help/Api/PUT-api-Billing): empty company ignored, empty date selects current month. Require both before a targeted read |
| `PUT /api/Billing/Details` | `FilterDetailModels { Date, UserID }` → `DetailModels` | Optional verification of byte totals and `UserDetailList`, not a second charge or a required per-user fan-out |
| `GET /api/Accounts` | `ProviderAccountsModel[]` | Storage accounts and destinations, **not** contractual terms, currency or a proven provider identity. Not required on the normal path |

`BillingModels` contains `CurrentSpaceUsed`, `AverageSpaceUsed`,
`TotalRestore` and `StatisticBilling[]`. Each statistic uses `UserId`
(different casing from license `UserID`), `CompanyName`, `AverageSpace`,
`TotalVolumeRestore`, `PlanCost`, `StorageCost`, `RestoreCost` and `TotalCost`.
There is no promised month echo, final flag or ISO currency in this schema.
Validate the requested period, account timezone, returned company and scope
against controlled reports. Do not claim a response proves its own period
when it does not. Distinguish `UsersModels.SpaceUsed` (KB) and detail bytes
from the unspecified scale of `BillingModels` counters.

No offset pagination is documented for these lists. The RMM computers route
is not a pagination template for licensing. A keyed collection, null, an
unexpected wrapper or missing required classification is drift, not `[]`.

### What the live MCP samples establish

Managed Backup exposes an optional per-computer `backupLicense` with numeric
type, dates, trial/free flags and status. It also exposes user/company ids,
and current storage by company or by user, destination and computer in bytes.
These are useful independent checks on attribution and scale. They do **not**
prove the REST `LicenseType` vocabulary, unassigned seat count, historical
averages, cost currency or renewal terms. In particular:

- An RMM app alone is not a Backup license. Multiple installed apps do not
  multiply seats. A free non-trial entitlement is not paid. Verify how REST
  distinguishes free, inactive and expired rows before calling them paid.
- Validate a numeric-type crosswalk against the same license id in both
  sources; never cast the REST string to a number. Do not equate license
  activation with historical assignment or an auto-renew flag with a deadline.
- Use the [projection checks](./SCRATCHPAD.md#read-only-mcp-cross-check)
  separately from the REST wire emulator. MCP is not a production transport,
  fallback secret provider or CI prerequisite.

### Capability matrix and normalized records

Use the five contract families only. The following proposed stream and
measure keys are internal names, not MSP360 enum interpretations. All are
`snapshot`. Each source declares its reader, exact measures, eligible families,
units and removal policy. The rows describe target capabilities; omit or
hold any that lack the evidence in the last column.

| Reader / stream | Family and measure | Value type / unit / currency | Evidence needed |
|---|---|---|---|
| procurement / `catalog` | `offer` / `offer_terms` | `term_metadata` / `term` / none | Confirmed type or package, including quota, enabled and restore terms; no fabricated unit price |
| procurement / `capacity` | `subscription_term` / `paid_capacity` | `integer_seat` / `seat` / none | Complete paid entitlement count for a confirmed seat type, with a stable funding identity. Not simply configured allowances |
| procurement / `statements` | `statement` / `plan_cost`, `storage_cost`, `restore_cost`, `reported_total` | `monetary_amount` / `currency_unit` / required | One dated component or control total per subject. Verify economic meaning and currency before publication |
| consumption / `balances` | `pool` / `taken_seats`, `available_seats`, `trial_seats` | `integer_seat` / `seat` / none | Unique license ids, verified scope, type and flags. Trials informational only |
| consumption / `assignments` | `assignment` / `assigned_seats` | `integer_seat` / `seat` / none | Paid taken license, validated attribution or explicit unallocated share |
| consumption / `usage` | `statement` / `storage_current` | `fractional_usage` / `gb` / none | Current snapshot, daily refresh, no month integral |
| consumption / `usage` | `statement` / `storage_average`, `restore_volume` | `fractional_usage` / `gb_month`, `gb` respectively / none | Independently verified monthly average and restore scales; choose one reporting level |

`gb_month` is a unit, not an entity family. `explicit_zero`, `missing`,
`unsupported`, `stale` and `removed` are statuses, not streams. Distinguish a
source-supplied zero from unavailable data. No null-to-zero coercion.

### Identity, amounts and dates

- Keep tenant + connection + account scope + provider namespace + family
  exactly as supplied by the validated request. Use a stable provider-account
  key, never a company name, email, transient token or arbitrary storage id.
  Phase 0 must identify a stable account boundary or block automatic reuse.
- Proposed external ids within that scope: `license:<type>`, `storage:<ID>`,
  `capacity:<type>`, `pool:<type>`, `assignment:<licenseID>`,
  `report:<YYYY-MM>:<companyId>:<userId>` and a distinct rollup id. Encode
  components unambiguously. Do not split an identity on a vendor display name.
- Set `offerExternalId`, `poolExternalId`, `assigneeExternalId` and
  `subject.externalParentId` as appropriate. Do not rely on arbitrary
  metadata to link core records. A reassignment must produce dated evidence
  for the correct company, not move a previous invoice.
- Use an opaque stable `sourceEvidenceRef` per fact and period. Use
  `sourceRevision` only when authoritative. Compute fingerprints with
  `computeMarketplaceContentFingerprint` on canonical fields. Test replay,
  changes of assignee alone, returns to an earlier value and revised months.
  A source ref must distinguish real transitions without including poll time.
- Parse int64 and decimal tokens losslessly before normalization. Use
  `normalizeExactDecimal` (`numeric(20,6)`, integer option for seats).
  Reject unsafe conversion, excess scale, overflow and fractional seats with
  field and evidence reference. Do not round by passing through JS `Number`.
- Monetary values require a verified uppercase ISO 4217 currency for this
  scope. Never assume USD, tenant invoice currency or a conversion rate.
  Record totals in `totalAmount`, not `unitAmount`. Do not use a monthly
  total as a unit cost. Quarantine conflicting currency evidence.
- `observedAt` is capture time. Use `source_effective` only with a verified
  instant or interval. Monthly periods are `[local month start, next local
  month start)` converted to UTC, including DST. Set `statementPeriodStart`
  and `statementPeriodEnd` independently of effective dates. A report
  without reliable finality is provisional (`isFinal: false`).
- For `first_observed` omit invented effective dates. The runner anchors to
  observation time; never infer month-start entitlement, assignment date
  from expiration or usage on days before the first observation. An
  unchanged replay must deduplicate; see MF07 for the change-back gate.

### Pagination, checkpoints and failures

1. Read only the requested stream and scope. Fetch company/user directories
   at most once per materialized snapshot. Fetch a list once per stable
   snapshot, not per license. Bound bytes, rows and requests; stop on
   exhaustion rather than truncating into a complete result.
2. Validate and sort by stable keys before paging. Bound the **normalized**
   records after expansion to `request.pageSize`, including when one report
   expands to more than a page. Use a versioned, scope-bound continuation
   with window, source digest and position. No tokens, customer names or
   raw records in it. Validate shape, bounds and progress on every resume.
3. A worker restart must reconstruct the same snapshot and verify its digest
   or stop non-authoritatively and require a supported reset/replay from
   the beginning. Never apply an old index to a changed list. Demonstrate
   the reset path with the current runner before enabling long walks.
4. Return exact `accountScope`, `providerNamespace`, `streamKey` and window,
   `coverage.authoritative`, `completeness`, `rowRejections`, `records` and
   `nextCheckpoint` (null at end). Use `explicit_only` by default. Only
   proven exhaustive scopes may opt into `complete_snapshot_absence`.
   Never infer removal from filtered availability, trial exclusion, failed
   joins, rejected rows, partial pages or a different month.
5. The runner owns stream leases, page staging, CAS, dedup, history and
   retries. It commits **per page**. A later failure retains earlier pages,
   not the failed page; never bill an incomplete walk. Replaying records may
   advance checkpoint versions; assert one advance per committed page and
   no duplicate observations or quantity effects, not a constant version.

| Event | Required outcome |
|---|---|
| 401 | Shared client re-authenticates once and retries the exact request. Repeated failure → `invalid_credentials`, no checkpoint for that page, actionable reconnect |
| 429, timeout, transient 5xx | `retryable`, propagate bounded retry delay. Share one retry budget with transport; no multiplied backoff loops |
| Unknown license type, malformed value or ambiguous user | Structured `row_rejection` with field and safe evidence reference; preserve valid siblings, hold affected totals and removal |
| Unsupported stream measure | `unsupported_measure`; no conversion to a different billable unit |
| Scope mismatch, repeated cursor, invalid envelope | Fail the page; never relabel another company's report or return empty success. Record a sanitized cause and explicit operator recovery |

## 3. Catalogue and mapping

### Company attribution

1. Resolve `LicensesModels.UserID` to `UsersModels.ID` if the live contract
   confirms that relationship. Validate the semantics of `UsersModels.Company`.
   For reports, validate `StatisticBilling.UserId` and `CompanyName` against
   the same directory. Prefer a verified immutable id; a name must resolve
   uniquely in the current scope. No partial, fuzzy or hostname join.
2. Take `CompanyModel.Id` from the Backup API company directory; the RMM API
   has no company names. Resolve it to an Alga client through this tenant's
   MSP360 `rmm_organization_mappings.external_organization_id` when the
   MSP360 RMM integration row exists, whether or not RMM is on; otherwise use
   the core Marketplace mapping flow. With no mapping, skip linking for that
   company and report it as unmapped rather than waiting on RMM. Recheck the
   mapping before applying attribution. Treat disabled, conflicting, moved,
   missing and unmapped companies separately in diagnostics.
3. Use the core's subject mapping and allocation services for the confirmed
   client. An RMM mapping is a resolver seed, **not** an Alga billing binding.
   Keep historical attribution effective-dated; require review before a
   changed client receives future quantities. Do not auto-rewrite old shares.
4. Unallocated shares stay visible at pool scope once. A sync rejection is
   visible even without a binding. An eligible bound reconciliation opens a
   single issue per core identity; do not manufacture billing issues for
   every unmapped raw row. Replay after review without a duplicate charge.

### Product and pool setup

- Map offers to existing products in the catalog. Multiple term variants
  may identify a product; require review when an offer has multiple candidates.
  Replaying a renamed package preserves the stable product identity.
- Establish a funding subscription subject and a pool subject, then an
  effective funding link for `paid_capacity`. `poolAllocationContracts.ts`
  reads capacity from `subscription_term`, **not** the pool balance. Use the
  measured funding quantity once; do not add taken and available again.
- Register only demonstrated measures. `LicenseType` is a string, not the
  integer `DefaultLicense` enum. Never translate by ordinal or use a
  hard-coded price list. Keep unrecognized types and workload-based licenses
  out of seat billing until their units and accounting are approved.

## 4. Contracts, markup and billing

### Quantity authority

| Authority | Example proof | Do not infer |
|---|---|---|
| `assigned` | Pool binding; company A releases a paid assignment, lowering A's assigned quantity on the verified change date | A lower purchased count |
| `procured` | Funding subscription or pool binding; unchanged procurement/allocation stays unchanged despite release | A usage-driven refund |
| `contracted` | Existing agreed quantity remains in force; compare evidence only | Automatic changes from a vendor observation |
| `cost_only` | Compare supplier cost without changing the sell quantity | A second billed line |

Bind the correct company, product, contract item, compatible unit and
half-open dates through core APIs. Prevent overlapping authorities. The
adapter cannot write directly to contract quantities, invoice rows or issue
tables. The proof must include dated applications, not only successful reads.

### Monetary and storage acceptance gate

The [vendor billing guide](https://help.mspbackups.com/billing-storage/billing)
distinguishes customer **Total Cost** from **Total due to storage**, the
provider-side amount. It supports fixed limits, usage rates, a combination
of both, restore pricing and company/user overrides. The [REST statistics
model](https://api.mspbackups.com/Help/ResourceModel?modelName=StatisticBillingModels)
does not identify a supplier-due field. Treat `TotalCost` as a reporting
control, not cost of goods. Never assume `StorageCost` is supplier spend.
Compare a closed month with a supplier invoice and a customer report.
Separate plan, storage and restore from their control total. A component sum
that does not reconcile under the verified pricing model is a review item;
never bill both levels or use the
residual as an inferred fee. No minimums from marketing pages.

The binding contract does not take a `statement` as assigned quantity.
Demonstrate the core-supported mapping from verified storage to a compatible
pool/term and the dated supplier-offer cost input required by pricing.
If the core cannot represent fractional quantity or the source cannot
prove supplier cost, keep that part evidence-only and record the unmet
acceptance criterion. Never substitute integer seats or a direct invoice edit.
The positive fixture proves pricing with an approved compatible core input;
it is not proof that the vendor feed supplies it.

Price through existing fixed, markup or target-margin policies. Include a
missing-cost, currency-mismatch and incompatible-unit case. No automatic
publication on an unreviewed new cost. Test a prorating contract and a
non-prorating control over identical evidence. A dated change can split a
period into two segments; count the change once.

## 5. Operations, invoice evidence and workflows

### Settings and triage

Expose last attempt separately from last complete scope, page counts, row
rejections, retry state, stale evidence and sanitized cause through existing
Marketplace operations. For a failed run: verify connection, inspect rejected
rows, correct the source or mapping, retry, compare revisions, then preview.
An unsupported or partial source must not silently use the last quantity as
fresh evidence. Review a draft before re-evaluation; never restate a finalized
snapshot. Confirm the invoice appendix and portal agree after a remap.

### Renewal

Monthly reconciliation is not a contractual deadline. A verified monthly
term may supply `billingTerm` without `renewalAt` or `cancellationDeadlineAt`.
With neither date the renewal scan emits **no** occurrence. With verified
dates prefer the cancellation deadline, then the labelled renewal fallback.
Test repeat scans and the configured lead window; do not derive dates from
report boundaries, payment cadence or `DateExpired` alone.

### Edition, authorization and data handling

- CE imports no provider runtime. EE uses `marketplace-core` for this
  integration's enablement and `marketplace-subscriptions` for its catalog
  and subscription surfaces. Test the four combinations independently.
  No new capability key. Missing flag evaluation fails closed.
- Enforce the integration gate in the provider setup and execution paths,
  not just navigation. The generic job's EE check does not verify tenant
  flags or the shared MSP360 connection. Before vendor work, recheck tenant
  `INTEGRATIONS`, the shared connection and the version Marketplace tested,
  source and current scope, including sessionless workers. Marketplace does
  not require the RMM `ADVANCED_ASSETS` entitlement.
- Follow `ee/server/src/app/api/integrations/marketplace/_guards.ts`:
  `system_settings:read` for settings, `system_settings:update` for changes
  and retries; billing or invoice read/update for issue review/mutation.
  Retain existing catalog, contract and client-portal scope checks. A billing
  reviewer cannot configure secrets by virtue of invoice privileges.
- Scope every lookup and join by tenant, integration and relevant connection
  keys. Denied work makes no vendor request. Do not leak a foreign object's
  existence. Forward no credentials between hosts.
- Allow-list metadata. Do not persist login responses, raw reports, email,
  personal names, computer names, license numbers, raw exception bodies or
  console URLs. Check logs, artifacts, rejected rows, checkpoint data, job
  results, issue payloads, workflow events and customer views separately.

## 6. Implementation slices

Slice numbers retain the original tracking ids, **not** build order. Start
fixture work before readers. S0 blocks live claims, not offline development.

| Slice | Depends on | Deliverable and exit |
|---|---|---|
| S0 | Authorized read access for live sign-off | MF00 evidence matrix: record verified, unsupported or blocked per capability. Identify account boundary, entitlement completeness, units and cost authority |
| S1 | Shared MSP360 connection and emulator / RF01 | Pure factory, explicit registries, shared transport/credential references, connection + source operations, gated manual job and pause/reconnect tests |
| S5a | RMM emulator base | Extend the same host with MF01–MF06 generators, controls, journal and deterministic scenario. Wire tests require no application or live service |
| S4 | S1, S5a | Typed decoders, vocabulary, exact arithmetic, evidence identities, cursor and error classification, negative fixture corpus |
| S2 | S4 | Procurement pages for catalog, verified funding and statements; positive synthetic and held-live postures independently |
| S3 | S4 | Consumption pages for balances, assignments, trial separation and differentiated usage; no guessed attribution |
| S5b | S2, S3 | Conformance mode map, real migrated PostgreSQL, lifecycle and failure injection in existing CI lanes. No live credentials |
| S6 | S5b | Real operations → runner → subject mappings → funding → binding → reconciliation → invoice/portal proof, including blocked paths, correction and tenant transfer |
| S7 | S6, S0 for each enabled capability | Operator runbook, guide, parity ledger, rollback drill and status of any unverified behavior. No live label for emulator-only work |

### CI and emulator

Extend `@alga-psa/emulator-msp360`, default port 4170 subject to RMM catalog
validation, **not** a second suite entry. Reuse the RMM host, injected clock,
random source, call journal and controls. Run integration tests with dynamic
ports. No production hostname fallback if the test host is missing.

Keep pure normalization, HTTP parity, CLI conformance and full billing
acceptance distinct. The CLI supplies synthetic scopes and secret refs; do
not point it at an arbitrary live registration. Use the fixture-backed
mode exports and exact commands in the [scratchpad](./SCRATCHPAD.md#verification-sequence).
Run both `msp360-host-lifecycle.yaml` and `msp360-license-lifecycle.yaml`
from reset and in reverse order. Verify that marketplace controls cannot
change RMM credentials, health, company membership or alert outcomes.

## 7. Acceptance and downstream handoff

### Required proof

| Check | Expected outcome | Fixtures |
|---|---|---|
| Cold start, authorization and isolation | One registration per target registry; zero I/O on import, discovery, disabled or denied work. A second tenant with identical external ids has independent evidence | MF01, MF09 |
| License reconciliation | 40 paid = 20 A + 16 B + 4 available; 5 additional trials never enter capacity. Unmapped variant retains a separate unallocated share | MF02, MF03 |
| Release and replay | One dated change A 20→19; B stays 16; available 4→5; paid stays 40. No duplicate change or backdated first observation | MF07, MF10 |
| Reporting | Daily and monthly usage never added. Company totals reconcile to the control, unrelated report excluded. Verified compatible storage proof or explicit hold | MF04–MF06, MF10 |
| Interrupted walk | Last successful page retained; resume on identical data or controlled reset on drift. No inferred removal or billing from partial evidence | MF07, MF08 |
| Decision and invoice | One open issue per eligible unresolved identity; repeated scans and corrections idempotent. Finalized snapshot unchanged, customer views contain only their own sell-side fields | MF10–MF12 |
| Transfer and rollback | Imported rules do not trigger work. No secrets or enabled provider activity on destination by default. Previous invoices still explainable | MF13 |
| Distribution | CLI modes, emulator scenario, job path, CE guard, typechecks, locale checks and operator drill all accounted for | MF14 |

### Tenant portability

#5164 has merged upstream. Target the actual `marketplaceRecords.ts`,
`apply/marketplaceRules.ts` and `uncarriedRecords.ts` behavior for the
destination version, not the pre-merge all-or-nothing assumption. Reported
offers/costs are re-read; provider-dependent calculations, subscription
quantity links (`assigned`/`procured`), open issues, draft evidence and
quantity application history do not simply travel. Eligible pricing rules
can arrive inactive pending provider references; active renewal rules that
travel arrive disabled. Finalized evidence and its segments must survive.
Re-test for supported earlier AMP versions and document any omissions. Do not
infer that historical vendor facts can always be reconstructed.

### Rollout and rollback

1. Ship dark, then enable for a test tenant with reviewed source permissions.
   Compare sync health and normalized evidence before enabling a binding.
2. Reconcile one closed month and a second period with a change. Record
   approval per measure, unit, price authority, currency and scope. Require
   preview and sign-off before enabling billing on that binding.
3. Pause affected sources and suspend automatic application through core
   controls on drift, attribution conflict or pricing discrepancy. Keep
   evidence, issues, prior invoices and independent RMM operations intact.
   Review pending drafts and resolve held decisions before resuming.
4. Ship `docs/integrations/msp360-marketplace.md`, update the adapter guide
   with the tested capability matrix and examples, and record support
   escalation, credential rotation, retries and transfer steps. Verify
   translation and pseudo-locale coverage for any new operator text.

## 8. Decisions and release risks

| Decision / risk | Required evidence or fallback |
|---|---|
| Provider account, not distributor, is the initial scope | If no stable identifier exists, block reconnect reuse. Never use an arbitrary storage destination as the provider |
| A list of available licenses may be incomplete | Verify against purchased and assigned totals; otherwise visibility only, no capacity or absence inference |
| Customer charge vs supplier cost | Compare against the actual supplier invoice. Unknown basis or currency blocks derived pricing |
| Concurrent filtered reports | Validate returned scope, interleave A/B and two months. If requests affect each other, block filtered ingestion until safe isolation is proven |
| Trial and eligibility boundaries | Explicitly label excluded observations. Never promote trial rows by expiry arithmetic |
| Core compatibility | Prove funding, fractional usage, stable replay, attribution, renewal and guarded worker execution. If a seam is missing, document it and keep the dependent feature dark |
| Schema impact | Expect zero new tables. Any persistence change requires separate design, tenant isolation, migration, deletion manifest and AMP review |

Phase 0 answers, fixture shapes, test ids and verification steps live in
[SCRATCHPAD.md](./SCRATCHPAD.md). [features.json](./features.json) and
[tests.json](./tests.json) track implementation work; none is marked complete
by this planning pass.
