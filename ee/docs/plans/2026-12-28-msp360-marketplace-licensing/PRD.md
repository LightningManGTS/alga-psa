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
- **Revision (coverage and storage):** per-company coverage toggles with master
  defaults, usage-driven columns with a column picker, storage split by
  storage type with current and monthly measures in whole decimal GB rounded
  up, and an optional auto-bind branch. Rechecked against core `027f754f0c`.
  See [Per-company coverage card](#per-company-coverage-card),
  [Storage by type and whole-GB quantities](#storage-by-type-and-whole-gb-quantities)
  and [Optional auto-bind branch](#optional-auto-bind-branch).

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
  access mechanism, separate MCP server or second RMM connection.
- No guessed wholesale price, tax, exchange rate, minimum charge, historical
  assignment curve, renewal deadline or product/client creation during sync.
- No new invoice renderer, pricing engine, dashboard, core entity family or
  general-purpose scheduler. No CE provider implementation. A missing core
  seam is a review blocker, not permission to add a provider-specific bypass.
- No link from Assets → Licenses or the software catalog to contract lines.
  On `origin/main` neither `software_licenses` nor `software_catalog` has a
  service or contract reference, and no billing, contract or marketplace code
  reads them. MSP360 license evidence reaches contract lines only through the
  Marketplace path below; this plan does not add that mechanism.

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
3. Press **Sync now** on the card. It runs every source, allocates covered
   companies and applies contract-line quantities, then shows what it read,
   allocated, applied and held. Inspect the run and retry a failed source
   from the core panels. Recurring sync is anticipated, not shipped: see
   [Sync cadence and the scheduler seam](#sync-cadence-and-the-scheduler-seam).
   Nothing turns on or bills because RMM was turned on or because
   credentials were saved.
4. Pause the source to stop ingestion without deleting history. After a
   credential change on either page, test Marketplace again before it resumes;
   turning RMM off or on does not change Marketplace. Do not silently adopt a different
   provider account under a previous connection's identities.

**Billing administrator**

1. Review offers and map them to products. Confirm the license type, package,
   unit and cost authority before assigning a pricing policy.
2. In the [coverage card](#per-company-coverage-card), choose per company which
   license types and storage types feed its contract lines, and set the master
   defaults applied to newly detected companies.
3. Review company attribution, link the subscription to the appropriate pool,
   allocate capacity and bind a contract item. Choose `assigned`, `procured`,
   `contracted` or `cost_only` deliberately; the choices are not synonyms.
   For storage, pick the current or monthly measure on the binding. Binding
   is manual unless the [auto-bind branch](#optional-auto-bind-branch) is
   merged and switched on, and a manual binding always wins.
4. Preview the dated quantities, residual and price. Resolve incomplete
   evidence in sync health or a billing issue. Apply through the core and
   compare the draft with the approved supplier statement.
5. After issue, view the retained explanation. A subsequent correction is
   a reconciliation decision, not a retroactive change to that snapshot.

**Client contact** sees only the existing optional customer-safe breakdown
of their own invoice. No MSP cost, other companies, raw license identifiers,
internal support notes or provider response is exposed.

### Per-company coverage card

The billing administrator decides, per MSP360 company, which evidence may
drive that company's contract lines. The table lives inside the MSP360 card
and follows the card's [UI boundary](#anticipated-only-ui-boundary): it ships
as a component and stays unreachable until the card is mounted.

- **Rows** are companies from the Backup company directory, keyed by
  `CompanyModel.Id`, with the mapped Alga client beside the name. An unmapped
  company's cells are read-only with an "unmapped" state; nothing it reports
  can bill until it is mapped.
- **Columns** are one per license type, keyed by the exact `LicenseType`
  string, and one per storage type, keyed by the exact
  `ProviderAccountsModel.StorageType` string of the storage account behind
  each destination. Cloud types (for example `BackblazeB2`, `AmazonS3`,
  `Azure`) and local storage (`LocalFS`) each get their own column. A type
  gets a column only when the API reports usage for it. There is no
  hard-coded list: the strings above come from a live read-only check
  ([MF00](./SCRATCHPAD.md#mf00--manual-evidence-gates-t014-t015)), and any
  other string, such as MSP360-provided storage, gets its own column the
  same way.
- **Cells** are toggles. On means the company's evidence for that type is
  allocated to its client and can reach a bound contract line. Off keeps the
  evidence visible but allocates nothing, shown as "excluded by coverage",
  separate from unmapped and unattributed. Turning a cell off ends the
  allocation from the next sync. It never changes an applied or invoiced
  period.
- **Master toggles** sit at the top of each column and set the starting value
  for companies first detected on a later discovery or sync. Changing a master
  does not change existing companies. Masters start off, and so does the
  master of a column that appears for the first time. Nothing bills because a
  company or type was discovered.
- **Column visibility.** After discovery or sync a column is visible by
  default only when at least one company uses that type: it holds a license
  row of that `LicenseType`, or it has a destination on that storage type,
  even at zero bytes. Unused columns are hidden, but their toggles and
  masters are kept. Column choice uses the shared list **View** menu
  (`ListViewMenu` from `@alga-psa/list-views`, columns only, as on the
  Projects list), which replaced the hand-built Columns dropdown modelled on
  the Bucket hours report once main's `ui-list-view-control` lint rule
  landed:
  - the catalog has the company column fixed first and one column per type,
    with `hiddenByDefault` for unused types and `fixedOrder`, so there are no
    move handles; an unused type's label adds "not in use";
  - per user, only the columns set apart from their default are saved through
    `useUserPreference` (`@alga-psa/user-composition/hooks`) with a
    `localStorageKey` and a 300 ms debounce, so a type that comes into use
    later still shows by default;
  - going back to the default means switching the column back; there is no
    separate reset action;
  - the table uses the DataTable `columnVisibility` and `columnOrder` props;
  - ids: `msp360-marketplace-coverage-view-picker` (trigger
    `…-trigger`, checkboxes `…-column-<column>`).
- **Storage of toggle state.** Keep it in the core marketplace connection
  `config` JSON under one provider key, such as `msp360Coverage` with
  `version`, `defaults`, per-company `license` and `storage` maps and
  `autoBind`. Write it only through core `updateMarketplaceConnectionConfig`
  (`PATCH /api/integrations/marketplace/connections/[connectionId]`, which
  requires marketplace `update` access).
  - The core replaces the whole object, so read, modify and write, and refuse
    the save if the connection's `updated_at` changed since the read.
  - Keys are company ids and type strings, never names. No new table.
  - With no marketplace connection row yet, the table shows a setup-required
    state that points at Sync now; the table itself creates nothing. The
    first Sync now creates the row with both masters off, so it allocates
    nothing until a cell is turned on.
  - Each Sync now also saves what it saw under `msp360Discovery`
    (`observedAt`, every directory company with the license and storage
    types it used, and every type in the license and account lists), so the
    card draws rows and default columns without calling MSP360. Companies
    first seen on that sync get their own copy of the masters in the same
    write.
- Labels live under `integrations.marketplace.msp360.coverage.*` in every
  locale.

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
| Coverage table (toggles, masters, column picker) | shipped inside the card | reachable only once the card is mounted |
| Sync now (readers, allocation, quantity apply) | shipped inside the card | — |
| Connection and source setup | shipped — the first Sync now provisions them through core `createMarketplaceConnectionAndSources` after its own sign-in check | core panels pause, retry and disconnect them |
| Provider registration so `msp360` is selectable | shipped — idempotent `registerMsp360MarketplaceProvider(registry)`, called by Sync now | core bootstrap calls it once in the settings and job processes |
| Scheduled sync | `msp360MarketplaceSyncStrategy` shipped, unregistered | core recurring marketplace job registers it, like RMM device-sync strategies |
| Supported-marketplace list and selector | not written | core page that renders the entry |
| Mounting the card in production | not written | one registration line in that core page |
| Disconnect | not written | core controls |

Consequences a reviewer should expect:

- No production page imports the card or the list entry, so the card is
  unreachable in the shipped UI until the core list exists. The card and its
  actions are covered by component and action tests, not by a page test.
- Nothing here edits `MarketplaceIntegrationSettings.tsx`, its "Add
  connection" dialog, or the generic connection routes. The current flat
  connection list keeps working unchanged.
- Only Sync now creates the `marketplace_connections` row and its sources, and
  only through the core operation after its sign-in check passes. Nothing
  here enables, pauses or disables one, and no Disconnect is faked.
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
| `.../marketplace/identity.ts`, `bootstrap.ts` | Provider key, `mbs-v2` namespace, login-derived account scope and the two secret refs; idempotent registration into a registry | Bootstrap installs once per registry, survives a hot reload and surfaces a different `msp360` registration instead of replacing it |
| `.../marketplace/connectionRecord.ts` | Find, create and validate the one MSP360 connection and its four sources through core operations under a tenant advisory lock; config writes with a stale-read check | No tenant state captured in a process-wide provider object; a changed login, namespace or secret ref fails closed |
| `.../marketplace/records.ts` | Typed decoding, identities, exact values, time and row rejections | Pure, deterministic, no Knex or billing imports |
| `.../marketplace/consumption.ts` | Stream dispatch, one cached snapshot per sync and bounded normalized pages | The only reader. Procurement is not declared until its evidence exists (see the capability matrix) |
| `.../marketplace/coverage.ts` | Read, validate and save the `msp360Coverage` connection config; give newly discovered companies the masters; keep the last discovery under `msp360Discovery` | Only through core `updateMarketplaceConnectionConfig`; no table, no direct config SQL |
| `.../marketplace/partitionResolver.ts` | MSP360 `MarketplaceIdentityPartitionResolver`: per company and type allocations gated by coverage, storage rounded up to whole GB | Implements the core seam; writes through `recordPoolAllocationOutcomes`, never contract tables |
| `.../marketplace/sync.ts`, `settings.ts`, `syncStrategy.ts` | Sync now orchestration (runs, discovery, allocation, quantity apply), the card's coverage load/save, and the unregistered scheduler entry point | Every core call is injectable for unit tests; quantities only through core `applyMarketplaceContractItemQuantity` |
| `ee/server/src/components/settings/integrations/Msp360CoverageTable.tsx` | Coverage toggles, masters and column picker inside the MSP360 card | Reuses DataTable, `useUserPreference` and the shared `ListViewMenu` |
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
   successful Backup credential test and confirm account identity. Sync now
   is that setup: every run signs in, lists companies and derives the login
   scope before any source runs, so a rotated password needs no separate
   Marketplace re-test. It does not depend on an MSP360 RMM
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
   The reader never resolves the refs itself: it reads only the shared MSP360
   connection, so an edited ref cannot widen access. Sync now fails closed
   when an existing connection's refs differ from these two names.
5. Use `marketplace-reader-ingest` with tenant, connection and source ids.
   `server/src/lib/jobs/handlers/marketplaceReaderIngestHandler.ts` is an EE
   entry point, **not** an automatic schedule. Temporal forwards this job in
   `ee/temporal-workflows/src/activities/job-activities.ts`. Prove a manual
   run and retry through the actual execution process, not only a test registry.
   Sync now runs each source inline through core `runMarketplaceReader`, the
   same call core `retryMarketplaceSourceIngestion` makes for an operator
   retry, so leases, page staging and history are the core's.
6. A paused/disabled source, removed shared credentials, a changed provider
   account (login scope) or lost entitlement blocks queued and manual work.
   Invalidate cached sessions on rotation and check binding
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
| `GET /api/Users` | `UsersModels[]` | Candidate join `ID` → `Company` string. Verify meaning and access. Do not persist contact fields. `DestinationList[]` (`UserDestinationsModel`: `AccountID`, `Destination`, `CurrentVolume`) is the per-destination current storage source. `CurrentVolume` is bytes. The swagger labels `SpaceUsed` "(KB)", but live it equals the sum of the user's `CurrentVolume`, so it is bytes too |
| `GET /api/Licenses` | `LicensesModels[]`; [method reference](https://api.mspbackups.com/Help/Api/GET-api-Licenses_isAvailable) defaults `isAvailable` to `false` | `ID`, string `LicenseType`, `IsTrial`, `IsTaken`, `UserID`, `DateExpired`. Compare omitted and explicit values; the default does not prove paid inventory completeness |
| `GET /api/Packages` | `PackagesModels[]` | `ID`, `Enabled`, `StorageLimit`, `RestoreLimit`, `UseRestoreLimit`, Glacier fields, `Cost`. Limits are labeled “In Gb”; neither a usage value nor proof of wholesale cost |
| `GET /api/Billing` | `BillingModels` | Reporting-month summary; do not assume historical scope or finality |
| `PUT /api/Billing` | `FilterTotalModels { Date, CompanyName }` → `BillingModels` | Consume the returned report directly. [Method defaults](https://api.mspbackups.com/Help/Api/PUT-api-Billing): empty company ignored, empty date selects current month. Require both before a targeted read |
| `PUT /api/Billing/Details` | `FilterDetailModels { Date, UserID }` → `DetailModels` | `TotalBackupBytes`, `TotalRestoreBytes` and `UserDetailList[]` (`Computer`, `SizeBackup`, `SizeRestore`, `Prefix`, `AccountID`, `Destination`). Monthly per-storage-type source, one call per user per month, only for users of companies with at least one storage toggle on. Not a second charge beside the company rollup. `SizeBackup` is bytes; the plan owner accepted it as the monthly figure, and MF00 still records whether it is an average, peak or month-end value. `Destination` is formatted differently from Users `DestinationList[].Destination`, so join on `AccountID` only. Rows can name an `AccountID` that `GET /api/Accounts` does not list |
| `GET /api/Accounts` | `ProviderAccountsModel[]` | `AccountID` → `StorageType` string for per-type columns; read once per snapshot. Storage accounts and destinations, **not** contractual terms, currency or a proven provider identity |

`BillingModels` contains `CurrentSpaceUsed`, `AverageSpaceUsed`,
`TotalRestore` and `StatisticBilling[]`. Each statistic uses `UserId`
(different casing from license `UserID`), `CompanyName`, `AverageSpace`,
`TotalVolumeRestore`, `PlanCost`, `StorageCost`, `RestoreCost` and `TotalCost`,
plus the contact fields `Email`, `FirstName` and `LastName`, which are never
persisted.
There is no promised month echo, final flag or ISO currency in this schema.
Validate the requested period, account timezone, returned company and scope
against controlled reports. Do not claim a response proves its own period
when it does not. On the live check every storage counter was bytes:
`UsersModels.SpaceUsed` despite its KB label, `CurrentVolume`, `SizeBackup`,
per-user `AverageSpace`, and the company `CurrentSpaceUsed` and
`AverageSpaceUsed`. Decoders still check scale against the emulator profile
and treat a changed scale as drift.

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
| consumption / `assignments` | `assignment` / `assigned_seats` | `integer_seat` / `seat` / none | Paid taken licenses per company and type, aggregated so no license number is persisted; validated attribution or explicit unallocated share |
| consumption / `usage` | `statement` / `storage_current` | `fractional_usage` / `gb` / none | Current snapshot, daily refresh, no month integral |
| consumption / `usage` | `statement` / `storage_average`, `restore_volume` | `fractional_usage` / `gb_month`, `gb` respectively / none | Independently verified monthly average and restore scales; choose one reporting level |
| consumption / `usage` | `statement` / `storage_current` per company and storage type | `fractional_usage` / `GB` / none | Users `DestinationList[].CurrentVolume` grouped by `AccountID` → Accounts `StorageType`; bytes |
| consumption / `usage` | `statement` / `storage_monthly` per company and storage type | `fractional_usage` / `GB` / none | Billing/Details `UserDetailList[].SizeBackup` grouped the same way; bytes; accepted by the plan owner as the monthly figure and recorded only for completed months |
| consumption / `storage_pools` | `pool` / `storage_current`, `storage_monthly` per storage type | `fractional_usage` / `GB` / none | Exact total of every classified row above, attributed to a company or not; the unattributed part and exact bytes are in record metadata. Coverage gates allocation, not this total. Per-company allocations to this pool are whole decimal GB rounded up, in unit `GB`. See [Storage by type](#storage-by-type-and-whole-gb-quantities) |

`gb_month` is a unit, not an entity family. `explicit_zero`, `missing`,
`unsupported`, `stale` and `removed` are statuses, not streams. Distinguish a
source-supplied zero from unavailable data. No null-to-zero coercion.

**Shipped declaration.** The provider declares the consumption reader only,
with the `balances`, `assignments`, `usage` (per company and storage type)
and `storage_pools` streams, all `explicit_only`. The procurement rows and the
company-wide `storage_current`, `storage_average` and `restore_volume` rows
lack the evidence above and are not declared. Adding them later adds streams
without changing any existing identity.

### Operator-entered supplier pricing

Use the same protected pricing operation for the card and the Alga API/MCP
registry. Store account-scoped versions on manual supplier offers; never
infer procurement from availability, a transaction ID or customer charges.
Use confirmed paid assignments or an explicit override for all-units
discounts, retaining exact discounted amounts and the original quoted period.
Record estimated unit costs through Marketplace. Apply dates prospectively:
never backdate a new quote or a newly observed tier to previous usage.

An explicit pricing save for a customer or organization license links or
creates a real quoteable catalog product. New products are unpriced. Keep
administrator and tenant costs internal, and keep coverage driven by usage.
The [operator guide](../../../../docs/integrations/msp360.md#supplier-pricing-and-the-quote-catalog)
describes the permissions, input and recovery procedure.

### Identity, amounts and dates

- Keep tenant + connection + account scope + provider namespace + family
  exactly as supplied by the validated request. Use a stable provider-account
  key, never a company name, email, transient token or arbitrary storage id.
  Phase 0 must identify a stable account boundary or block automatic reuse.
  No provider-account id exists, so reuse is blocked by a login-derived
  scope; see the decisions table.
- Proposed external ids within that scope: `license:<type>`, `storage:<ID>`,
  `capacity:<type>`, `pool:<type>`, `assignment:<companyId>:<type>` (one
  aggregate per company and license type, so license numbers are never
  persisted), `report:<YYYY-MM>:<companyId>:<userId>` and a distinct rollup
  id. Storage
  by type adds `storage_pool:<StorageType>:<measure>` and
  `storage_usage:<companyId>:<StorageType>:<measure>:<period>`, where period is
  the observation date for current and `YYYY-MM` for monthly. Encode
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
  MSP360 has no revision for license or current-storage facts, so their refs
  end in the UTC observation day (`msp360:pool:<type>:<measure>:<day>`): a
  value that changes and returns (20→19→20) on different days is new
  evidence, and a same-day replay deduplicates. A same-day return can
  deduplicate in evidence, but the sync still records it as an allocation
  share. Monthly refs end in `YYYY-MM`, the identity's own period.
- Parse int64 and decimal tokens losslessly before normalization. Use
  `normalizeExactDecimal` (`numeric(20,6)`, integer option for seats).
  Reject unsafe conversion, excess scale, overflow and fractional seats with
  field and evidence reference. Do not round by passing through JS `Number`.
- Monetary values require a verified uppercase ISO 4217 currency for this
  scope. Never assume USD, tenant invoice currency or a conversion rate.
  Record totals in `totalAmount`, not `unitAmount`. Do not use a monthly
  total as a unit cost. Quarantine conflicting currency evidence.
- `observedAt` is capture time. Use `source_effective` only with a verified
  instant or interval. MSP360's report month carries no time zone, and core
  quantity periods are dates, so monthly periods are UTC months
  `[YYYY-MM-01T00:00Z, next month start)`. Set `statementPeriodStart`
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
   or stop non-authoritatively. Never apply an old index to a changed list.
   Core has no checkpoint reset or replay (only the CAS in
   `evidenceRepository`), so the reader restarts the walk itself: a cursor
   that is malformed, past the end or names a different stream digest
   restarts the stream at record 0 in the same run, returns `completeness:
   'unknown'` with `coverage.authoritative: false` and logs a warning. A
   non-authoritative page only stops `last_complete_*` from advancing. The
   cursor is `msp360.v1:<16-hex stream digest>:<offset>`; the digest covers
   scope, namespace, stream, finalize months, each record's external id,
   measure and content fingerprint, and each rejection's reference, field and
   reason. One snapshot is cached for five minutes per tenant, connection,
   scope, connection version, finalize months and coverage, so the four
   streams of one sync share one set of Backup reads; a failed read is never
   cached.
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
| Scope mismatch, invalid envelope | Fail the page; never relabel another company's report or return empty success. Record a sanitized cause and explicit operator recovery |
| Cursor that no longer matches the snapshot | Restart the stream at record 0, non-authoritative, with a logged warning (item 3). The runner already stops on a repeated cursor |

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
   MSP360 RMM integration row exists, whether or not RMM is on. With no
   mapping, skip linking for that company and report it as unmapped rather
   than waiting on RMM. Without an MSP360 RMM integration row there is no
   per-company mapping at all: every company is `no_client_mapping` and Sync
   now warns `no_rmm_integration`. Core Marketplace account mappings are not
   a fallback, because they map one login (connection, account scope and
   namespace) to one client, not each MSP360 company. A per-company client
   picker on the Marketplace card is possible later work, not in this plan.
   Recheck the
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
5. Coverage gates allocation, not ingestion. The MSP360 partition resolver
   allocates a company's share of a license or storage pool only when that
   company is mapped and its toggle for the type is on. An excluded share is
   reported as "excluded by coverage" at pool scope, never moved to another
   company or counted as unallocated capacity. Core records it as an
   `unallocated` share with reason `msp360_excluded_by_coverage`; see the
   decisions table. Resolve toggles as of the
   sync, record the coverage version used on the allocation, and never
   re-allocate an applied period because a toggle changed later.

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
Storage therefore reaches a contract line through per-type storage pools and
their client allocations, as described below. The core applies whole
quantities only: `parseWholeSeatQuantity` rejects a fraction with
`non_integer_quantity`, and a segment unit must equal the binding's
`unit_of_measure` exactly or the application fails with `unit_mismatch`. If
the source cannot prove supplier cost, keep pricing for that part
evidence-only and record the unmet acceptance criterion. Never substitute
seat counts for storage or edit an invoice directly.
The positive fixture proves pricing with an approved compatible core input;
it is not proof that the vendor feed supplies it.

Price through existing fixed, markup or target-margin policies. Include a
missing-cost, currency-mismatch and incompatible-unit case. No automatic
publication on an unreviewed new cost. Test a prorating contract and a
non-prorating control over identical evidence. A dated change can split a
period into two segments; count the change once.

### Storage by type and whole-GB quantities

1. **Current measure.** Group `GET /api/Users` `DestinationList[].CurrentVolume`
   by user company and `AccountID`, then classify each account through
   `GET /api/Accounts` `StorageType`. This costs no extra per-user calls. It is
   a point-in-time snapshot and is never summed across days.
2. **Monthly measure.** Group `PUT /api/Billing/Details`
   `UserDetailList[].SizeBackup` by `AccountID` the same way, for the
   reporting month. Call it once per user per month, only for users of
   companies with at least one storage toggle on, inside the shared throttle
   and request budget. Join on `AccountID` only: the two routes format
   `Destination` differently. The value is bytes. The plan owner accepted
   the API's figure as the monthly measure without waiting for MF00 to prove
   whether `SizeBackup` is an average, peak or month-end value. The
   company-wide `storage_average` from `PUT /api/Billing` stays a separate,
   all-types measure. On the live check, rows on listed
   accounts were within about 4% of current volume and 1% of MSP360's billed
   `AverageSpace`, so the measures are close but not identical.
   - **Completed months only.** Core refuses to revise a bounded allocation
     share: a second share with the same start but a different quantity or
     end fails with `overlap_conflict`. So `storage_monthly` shares are
     recorded once per company, type and month, `[month start, next month
     start)` with basis `source_effective`, and only after the month has
     closed. A company that already has a share for that month is skipped;
     a different value on a later read is reported as a revision warning,
     not written. Contract lines bound to `storage_monthly` for the month
     still in progress hold as `missing` until it closes, which is intended.
   - **Finalize window.** Any sync during the first five days of a month
     also reads the month before, so a missed or late run still finalizes it.
     Outside that window a sync makes no Billing/Details calls; the month in
     progress is never read.
   - **Monthly pool totals are covered-only.** Billing/Details is read only
     for users of companies with a storage toggle on, so the `storage_monthly`
     pool total sums those companies, not the whole account. Turning a toggle
     on during the finalize window reads that month again; the new pool
     observation supersedes the earlier one because the latest observation
     in the same effective window wins.
   - A user with no detail rows for the month contributes nothing. MSP360's
     own billing report has no row for that user either. A row whose
     `SizeBackup` is missing or not a number holds that company's type.
   - A row whose `AccountID` is not in `GET /api/Accounts` has no storage
     type. Live, these rows had path-shaped destinations, likely local
     storage set up on the agent, and MSP360's billed `AverageSpace` left
     them out. Show them as unclassified storage. Never add them to a column
     or allocate them.
3. **Both are synced; the binding picks.** Each contract-line binding names
   `storage_current` or `storage_monthly` in its core `measure` field. One
   line never bills both, and current and monthly are never added together.
4. **Whole decimal GB, rounded up.** Keep the exact value in evidence. When
   allocating, convert bytes to decimal GB (1,000,000,000 bytes)
   and round up once per company, storage type, measure and period with exact
   integer arithmetic, not JS floating point. Any partial GB bills as 1 GB.
   An explicit zero stays 0. A missing or stale reading is held, never zero.
   Record the exact value and the rounding on the allocation evidence so an
   invoice explanation shows both. Observations carry GB rounded up at the
   sixth decimal, the most `numeric(20,6)` holds, with the exact bytes in
   record metadata.
5. **Unit.** Allocations carry unit `GB`. A service billed from MSP360
   storage must use unit of measure `GB`. Any other unit, such as `TB` or
   `gb`, is held by the core as `unit_mismatch`, not converted.
6. **Authority.** Storage bindings use `assigned`. It reads only client pool
   allocations, while `procured` needs funded capacity, which storage does not
   have. Confirmed in core: with `assigned`, an unfunded pool reports funding
   `missing` without holding the line, and reconciliation reads the client's
   allocation even without a pool observation.

### Sync cadence and the scheduler seam

Licenses and current storage are open-ended allocation shares that start at
the sync instant with basis `first_observed`. Each sync re-sends every company
that already has an open share: no usage sends 0, coverage off sends
`unallocated` with `msp360_excluded_by_coverage`, and an unmapped company sends
`unallocated` with `no_client_mapping`. Core closes the old share and opens
the new one only when the value changed. Quantities are then applied for the
calendar month containing the sync. Monthly storage follows the completed-month
rule above and applies to the month that closed.

What a sync leaves alone rather than zeroing:

- A license type with an unreadable row is held: the pool is reported
  `held` and nothing is sent. So is a mapped type missing from the license
  list while any license row had no readable type, because its seats may be
  in that row.
- A company whose current-storage reading is held, or that has current
  storage MSP360 could not classify, keeps its open share unchanged.
- Sync now runs the four sources first and allocates nothing unless all four
  complete. If coverage was saved mid-sync and the sources read different
  snapshots, the last one is used and `snapshot_changed_between_streams` is
  reported.
- One pool or contract line failing is reported and the rest continue.

The quantity period is a calendar month, which need not match a contract's
billing cycle. Core reads the client's allocations as dated segments inside
the period it is given, so a share that changed mid-month still prorates;
the month only decides which unbilled period is applied.

| Run | Purpose |
|---|---|
| Daily | Keep license and current-storage allocations fresh so prorated lines see changes within a day |
| Last day of the month | A billing-close reading of current storage and licenses before invoices are generated |
| Days 1–5 of the month | Finalize the previous month's `storage_monthly` shares and apply them |

This slice ships **Sync now** and stops at the scheduler seam. Core has no
recurring marketplace job yet, so `msp360/marketplace/syncStrategy.ts` exports
`msp360MarketplaceSyncStrategy.syncMarketplace({ tenantId })`,
shaped like the RMM device-sync strategies (`action1DeviceSyncStrategy`): it
runs under the tenant context, calls the same `syncMsp360Marketplace` as Sync
now, and throws when any source run, pool or contract line did not finish so
the job retries. What already applied stays applied. It takes no connection
id or cursor: there is one MSP360 connection per tenant, and every sync is a
full snapshot.
Nothing registers it. When core adds a marketplace schedule it registers the
strategy, the same way RMM providers register theirs. The runs above are the
cadence MSP360 needs from that schedule; the strategy works from any run
because the finalize window covers late or missed days.

### Optional auto-bind branch

Auto-bind is built on its own branch on top of the marketplace branch, so
maintainers can accept or veto it separately, like RMM auto-map. Without it,
every binding is made by hand in the core contract-item Marketplace panel.

- One switch, `msp360Coverage.autoBind`, defaults to off. Turning it on
  requires `system_settings:update` and `billing:update`, because it
  delegates binding writes to the sync job. Saving changed coverage with
  the switch on requires both permissions too. Store the approver and the
  approved coverage version in server-controlled connection metadata, not
  editable configuration or tenant settings. Only copying the approved
  defaults to newly discovered companies advances this version without a
  new approval. A settings editor can revoke approval by switching it off.
- After a successful sync, for each mapped company and covered type: when the
  client has exactly one active contract line whose service is the product
  mapped to that type's offer, with unit `GB` for storage, and that line has
  never had a binding, create one through core `createContractItemBinding`
  (`contractBindingRepository.ts`), which already serializes writes and
  rejects overlapping authorities. Use `assigned` and the storage measure
  rule below.
- **Storage measure.** Default to `storage_monthly`, MSP360's per-type
  monthly figure. If no monthly figure is available for that
  company and storage type when the line is bound, bind `storage_current`
  instead. "Available" means the latest complete month's Billing/Details
  returned a numeric `SizeBackup` for at least one of that company's accounts
  of that type. Billing/Details does include storage the MSP connected
  itself (live: its own Backblaze, AWS and local accounts), so this mainly
  covers a company with no complete month yet. The binding records
  `measureReason: 'monthly_unavailable'` in `metadata`. The measure is chosen
  once, when the line is bound. If a monthly binding later has no reading,
  the line is held and listed for review; auto-bind does not swap the measure.
  An empty report can establish absence, but a malformed row or a report
  that was never requested cannot. Outside the finalize window use only a
  unique, non-held share spanning the previous month for that company and
  client, or defer the choice.
- Zero or several candidate lines create nothing and are listed for review.
- Auto-bind never edits, replaces or ends an existing binding. It only binds
  a line that has never had a Marketplace binding, using the binding rows the
  core already keeps, so a binding ended or replaced by hand is not
  re-created. A manual binding or change always wins. Turning the switch off
  stops new auto-binds and keeps the ones already made.
- Auto-bind creates bindings only, never products, clients, contracts or
  contract lines. Bindings set `boundBy: 'msp360-auto-bind'` and carry the
  coverage version in `metadata`.
- The worker rechecks the switch, coverage, mapping and entitlements before
  each write, as for any sessionless work. Binding starts at observation,
  after quantity application. A subsequent sync applies eligible quantities
  under the normal binding interval and invoice protections.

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
  `INTEGRATIONS`, the shared connection and the login scope the sources
  were created for,
  source and current scope, including sessionless workers. Marketplace does
  not require the RMM `ADVANCED_ASSETS` entitlement.
- Follow `ee/server/src/app/api/integrations/marketplace/_guards.ts`:
  `system_settings:read` for settings, `system_settings:update` for changes
  and retries; billing or invoice read/update for issue review/mutation.
  Retain existing catalog, contract and client-portal scope checks. A billing
  reviewer cannot configure secrets by virtue of invoice privileges.
  The card's Sync now, load-coverage and save-coverage actions check, in
  order: Enterprise build, not a client-portal user, `marketplace-core` for
  the tenant and user, `system_settings` read (load) or update (sync, save),
  then the `INTEGRATIONS` tier. Their errors show only MSP360 and core
  Marketplace messages written for operators; anything else is logged and
  shown as a generic failure.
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
| S6 | S5b | Real operations → runner → subject mappings → funding → binding → reconciliation → invoice/portal proof, including blocked paths, correction and tenant transfer. Ships Sync now and the unregistered `msp360MarketplaceSyncStrategy` |
| S7 | S6, S0 for each enabled capability | Operator runbook, guide, parity ledger, rollback drill and status of any unverified behavior. No live label for emulator-only work |
| S8 | S1, S3 | Coverage card: per-company license and storage type toggles, masters for new companies and new columns, usage-driven column defaults, column picker with per-user preference, config stored through core `updateMarketplaceConnectionConfig`. Ships inside the unmounted card |
| S9 | S3, S4, S8 | Storage by type: Users destinations + Accounts classification for current, gated Billing/Details fan-out for monthly, MSP360 partition resolver allocating whole GB rounded up for covered companies. S6 depends on S9 for storage |
| S10 | S6, S8 — **separate optional branch** | Auto-bind: switch off by default, single-candidate binding through core `createContractItemBinding`, never overrides a manual binding. Vetoable without affecting S1–S9 |

### CI and emulator

Extend `@alga-psa/emulator-msp360`, default port 4170 subject to RMM catalog
validation, **not** a second suite entry. Reuse the RMM host, injected clock,
random source, call journal and controls. Run integration tests with dynamic
ports. No production hostname fallback if the test host is missing. The
emulator already serves `GET /api/Companies` and `GET /api/Licenses`. S5a adds
`GET /api/Users` with `DestinationList`, `GET /api/Accounts` with
`StorageType`, `GET /api/Packages`, `PUT /api/Billing` and
`PUT /api/Billing/Details`.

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
| Coverage and columns | Only covered, mapped companies are allocated; excluded shares stay visible once. A new company takes the masters; an existing one does not change. Unused types are hidden by default, a user's column choice wins and survives reload, and switching a column back to its default stores nothing for it | MF15 |
| Storage by type and whole GB | Per-type current and monthly allocations round up once (1 byte → 1 GB, explicit 0 → 0, missing → held). Rows on accounts missing from `GET /api/Accounts` stay unclassified and are never allocated. A binding bills only its chosen measure; a `TB` service is held as `unit_mismatch`. Billing/Details calls only for covered companies | MF15, MF16 |
| Auto-bind branch | Off: no binding is created. On: exactly one candidate line is bound once; zero or several are listed; a manual binding or unbind is never overridden; storage binds monthly, or current when monthly is unavailable | MF16 |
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
4. Complete the Marketplace section of `docs/integrations/msp360.md`,
   update the adapter guide
   with the tested capability matrix and examples, and record support
   escalation, credential rotation, retries and transfer steps. Verify
   translation and pseudo-locale coverage for any new operator text.

## 8. Decisions and release risks

| Decision / risk | Required evidence or fallback |
|---|---|
| Provider account, not distributor, is the initial scope | The Backup API exposes no provider-account id, so the scope is `login-` plus the first 16 hex digits of the SHA-256 of the lowercased Backup API username. Sync refuses when the current login's scope differs from the sources', so a reconnect to another account never reuses identities; Disconnect in core and Sync now again to start over. Never use an arbitrary storage destination as the provider |
| Provider namespace | `mbs-v2`, the MSP360 Managed Backup Service API version every read uses. A later API version gets a new namespace instead of relabelling existing evidence |
| A list of available licenses may be incomplete | Verify against purchased and assigned totals; otherwise visibility only, no capacity or absence inference |
| Customer charge vs supplier cost | Compare against the actual supplier invoice. Unknown basis or currency blocks derived pricing |
| Concurrent filtered reports | Validate returned scope, interleave A/B and two months. If requests affect each other, block filtered ingestion until safe isolation is proven |
| Trial and eligibility boundaries | Explicitly label excluded observations. Never promote trial rows by expiry arithmetic |
| Core compatibility | Prove funding, fractional usage, stable replay, attribution, renewal and guarded worker execution. If a seam is missing, document it and keep the dependent feature dark |
| Contract-line quantities | Core quantity application and the identity partition resolver seam have no production caller on `027f754f0c`. Sync now and the unregistered `msp360MarketplaceSyncStrategy` call them; no core change was needed |
| Storage quantity | Whole decimal GB, rounded up per company, type, measure and period; unit `GB`. Exact value kept in evidence. Chosen by the plan owner because core accepts whole quantities only |
| Monthly storage meaning | Live, `SizeBackup` is bytes and within about 1% of MSP360's billed `AverageSpace`. The plan owner accepted the API's figure as the monthly measure. It is recorded only for completed months, because core cannot revise a bounded share; MF00 still records whether it is an average, peak or month-end value |
| Sync cadence | Sync now ships; recurring sync stops at the unregistered strategy seam until core adds a marketplace schedule. Needed cadence: daily, the last day of the month, and days 1–5 for the monthly finalize |
| Coverage exclusion | Core partition outcomes are only `unique`, `unallocated` or `conflicting`. A mapped company with its toggle off is recorded as `unallocated` with reason `msp360_excluded_by_coverage`, so it appears in the pool's unallocated bucket but is never attributed to another company. Its contract lines hold as `missing` rather than billing 0 |
| Coverage state | Lives in the marketplace connection `config` JSON (`msp360Coverage`) through the core update path. Masters and new columns start off |
| Auto-bind | Separate optional branch, switch off by default, never overrides manual binding. Storage binds `storage_monthly`, or `storage_current` when no monthly figure is available, as chosen by the plan owner. Rejecting the branch leaves manual binding unchanged |
| Assets → Licenses | Out of scope: no core link from software licenses or the catalog to contract lines exists, so none is added |
| Schema impact | Expect zero new tables. Any persistence change requires separate design, tenant isolation, migration, deletion manifest and AMP review |

Phase 0 answers, fixture shapes, test ids and verification steps live in
[SCRATCHPAD.md](./SCRATCHPAD.md). [features.json](./features.json) and
[tests.json](./tests.json) track implementation work; none is marked complete
by this planning pass.
