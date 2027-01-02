# Scratchpad — MSP360 marketplace licensing and data usage

Implementation notes for [the PRD](./PRD.md). The examples below are synthetic
design inputs, not tenant captures, vendor price quotes or completed tests.
Use [features.json](./features.json) and [tests.json](./tests.json) to track work.

## Manual supplier pricing

The Managed Backup license inventory, computer MCP projection, license history
export and storage billing export did not establish an MSP-specific supplier
rate card. Taken, available, expired and trial sets differ. Billing details
cannot establish negotiated unit costs, purchases or tier thresholds.
Use operator-confirmed terms only. The Alga MCP operations expose the same
pricing model as the card; MSP360 MCP is not a runtime dependency.

Use synthetic quotes to verify tier boundaries, manual overrides, concurrent
edits, monthly normalization, quote picker results and invoice privacy.
Keep the original release adjustment and finalized customer totals unchanged
when a discount changes. The EE registry override marks the write for approval:
the OpenAPI generator nests the route extensions, whereas the registry
generator reads top-level approval metadata.

## Evidence and working baseline

- Reviewed through `47d9d106b8`. Core contract `1.0`.
  See [contracts](../../../server/src/lib/integrations/marketplace/contracts.ts),
  [runner](../../../server/src/lib/integrations/marketplace/runner.ts),
  [author guide](../../guides/marketplace-adapter-author-guide.md) and
  [example](../../examples/marketplace-adapter/independentFixtureAdapter.ts).
- Depend on the shared MSP360 connection, emulator and RF01 from
  `2026-12-28-msp360-rmm-integration`, **not** on RMM being on, remote links
  or alert ticket completion. Marketplace is already an entry in
  `connectionConsumers.ts` (Backup credentials only, `INTEGRATIONS` tier).
- [Managed Backup v2 schema](https://api.mspbackups.com/help/v2/swagger).
  Reviewed snapshot SHA-256: `67E0F42D665A03F4943D2C7873997E23ADF4982C28D8A583542EFC4CBABC7A67`.
  Check `paths` **and**
  referenced `definitions` before updating mock shapes. Diff changed fields,
  don't copy an entire response into a test.
- `GET /api/Licenses` → array of `LicensesModels`, string `LicenseType`.
  [Method reference](https://api.mspbackups.com/Help/Api/GET-api-Licenses_isAvailable)
  describes trial vs paid and defaults `isAvailable` to false. Confirm the
  id sets and free-license treatment rather than inferring from the flag alone.
  `CompanyModel.DefaultLicense` and `AllowedLicenses` use integers 0–33 and
  -1. `LicenseSettings` has a different domain. No ordinal translation.
- `PUT /api/Billing` returns `BillingModels` directly. Treat it as a filtered
  report request, not a setter for `GET`. `PUT /api/Billing/Details` returns
  `DetailModels`, not the `StatisticBilling` array. Confirm scoped semantics.
- Secondary licensing descriptions (activation days, minimums, annual terms,
  storage and ConnectWise/HaloPSA comparisons) are business context only.
  Neither `ProviderAccountsModel` nor a customer's plan charge establishes
  wholesale unit price, purchase date, commitment or cancellation deadline.

### Read-only MCP cross-check

On 2026-12-28, read one result per query. No raw records, customer names,
identifiers, contact fields, actual quantities, dates or network details belong
in the fixtures. These are **MCP projections**, not REST v2 captures.

| Query | Observed fields | Synthetic checks to carry forward |
|---|---|---|
| `get_companies`, `get_users` | Paged `companies[]` / `users[]` with `total`; user `id`, nested `company.id`, `enabled`; company `storageLimit`, `storageUsageBackup`, `storageUsageApps` | Immutable company join candidate; test non-positive limits separately from zero actual usage. Do not assume units or map a missing id by email |
| `get_computers`, RMM filter | `id`, `hid`, `company.id`, `userAccount.id`, `apps[].applicationId`; sampled RMM-only computer had no `backupLicense` | Missing optional object is not proof of zero purchased licenses. Distinguish HID and computer UUID |
| `get_computers`, Backup filter and a separate Apple/Linux filter | Dual-app sample and Apple sample with `backupLicense.{licenseId,licenseType,activated,validUntil,autoRenew,isTrial,isFree,status,licenseKind,isExpired}` | `licenseType` numeric; statuses/kind need interpretation. Join on verified ids, not computer label. Host and app online flags may differ |
| `get_storage_usage`, ordered by used bytes | `total`, `rows[]` with `policyId`, `companyId`, `userId`, `hid`, `storageAccountId`, `destinationId`, `usedBytes`, `unlimited`, `limitStatus` | Point-in-time user/destination/computer detail. Preserve multiple destinations; not historical `AverageSpaceUsed` |
| `get_company_storage_usage`, same ordering | `companies[]` with `companyId`, `usedBytes`, `unassigned`; `companyCount`, `storageAccountCount` | Counts are distinct entities, not total rows. A full page needs another read. Include the unassigned bucket outside the distinct-company count |

Both usage tool descriptions exclude AzureVM accounts and certain inherited
Google Apps destinations. Do not force equality to storage-account totals.
Company filters omit unassigned rows; search narrows detail **before**
aggregation. Reconcile only matching scope, capture time and filters. The
available MCP tools did not expose the REST license inventory, filtered monthly
billing, package catalog or raw Agent stats. No vendor changes are required.

## Marketplace settings placement

- **Direction.** The maintainer said Marketplace will work like the RMM screen:
  a list of supported marketplaces, with a core module that each product plugs
  into. No list, selector or "Add" design exists on `origin/main` yet.
  `MarketplaceIntegrationSettings.tsx` is a flat connection list with an
  "Add connection" dialog and is not edited here.
- **What the MSP360 slice ships.** `Msp360MarketplaceSettings.tsx` is a
  self-contained card laid out like the RMM card: a Connection section with the
  shared `Msp360ConnectionFields` (`consumer="marketplace"`, Backup credentials
  only), Save, and Test, then an optional `children` slot. The core passes its
  sources panel as `children`; with no children nothing extra renders.
- **Test is Backup-only.** `testMsp360MarketplaceConnectionAction` reads the
  Backup company directory through the shared connector. It needs the
  `INTEGRATIONS` tier and `system_settings:update`, and never creates, enables
  or disables a Marketplace connection. Those records belong to the core.
- **List entry.** `MSP360_MARKETPLACE_CARD` carries the id, title, mark and lazy
  loader, mirroring the RMM list's per-provider mark and component map, so the
  core adds MSP360 to its list with one registration.
- **Left to the core, anticipated only.** The supported-marketplace list and
  selector, the page that hosts the card, the connection and source records,
  Disconnect, and provider registration are upstream work that has not landed.
  This slice writes no code for them. The only production import of
  `MSP360_MARKETPLACE_CARD` is the flagged developer door (see the 2027-01-03
  notes), so the card stays unreachable in the shipped UI until the core list
  exists. The seams it does rely on are the
  `children` slot, the lazy card entry, and the shared connection consumer, so
  the core should need one registration plus its sources panel as `children`.
  If adoption needs more, that is a core seam gap to raise in review, not a
  reason to add a provider-specific bypass here. A future third integration,
  such as a Backup-only product, slots in the same way: add a consumer to
  `connectionConsumers.ts`, a card and a list entry.
- **No core UI edits.** `MarketplaceIntegrationSettings.tsx`, its "Add
  connection" dialog and the generic connection routes are untouched apart
  from the developer door wrapper on its default export; the flat connection
  list still behaves as before. No test asserts the card is reachable from a
  page other than through the door, because that page does not exist yet.
- **Locale.** Card labels live under `integrations.marketplace.msp360.*` in all
  ten locales; the shared form's labels stay under
  `integrations.msp360.connection.*`.
- **Coverage table (S8).** It renders inside the card under the Connection
  section and above `children`, so it stays unreachable with the card. Rows
  are companies, columns are license types and storage types, cells and
  column masters are toggles. The column picker first copied the Bucket hours
  report (`ContractReports.tsx` DropdownMenu with checkboxes and a reset); it
  now uses the shared list View menu, see the 2027-01-02 notes. State is
  saved to the core connection `config.msp360Coverage`; column visibility is a
  per-user preference, not connection config.

## Implementation Notes (2026-12-30) — coverage and Sync now (S8 backend)

- **Files.** `marketplace/connectionRecord.ts` (connection and four sources),
  `coverage.ts` (schema, merge, version, discovery), `partitionResolver.ts`,
  `sync.ts` (orchestrator), `settings.ts` (card load/save view),
  `syncStrategy.ts` (scheduler seam). The actions in
  `msp360MarketplaceActions.ts` are `syncMsp360MarketplaceNowAction`,
  `loadMsp360MarketplaceCoverageAction` and
  `saveMsp360MarketplaceCoverageAction`; Test is unchanged.
- **Sign-in first.** Sync now reads the Backup company list before it finds
  or creates the marketplace connection, so a refused login creates no
  connection, source or run.
- **Gate order.** Enterprise build, then not a client user, then
  `marketplace-core` (off by default in `featureFlagRuntime.ts`), then
  `system_settings` read or update, then the `INTEGRATIONS` tier. Error text
  shown to users comes only from `Msp360MarketplaceError`, `Msp360Error`
  and core marketplace operation and configuration errors; anything else is
  logged and shown as a generic failure. The unregistered scheduler strategy
  revalidates the connection, sources and tier but not `marketplace-core`;
  that check belongs to the core schedule that registers it, so F013 stays
  open until then.
- **Attribution decision.** Per-company client comes only from the MSP360 RMM
  organization mappings. Core marketplace account mappings are keyed by
  login (connection, scope, namespace), so they cannot attribute one
  MSP360 company; without an RMM row every company is `no_client_mapping`
  and Sync now warns `no_rmm_integration`. A Marketplace-only company picker
  remains possible later.
- **What is never zeroed.** Held license pools (unreadable row, or a type
  missing while any row had no type), held current storage and
  unclassified current storage keep their open shares.
- **Monthly storage.** The first `SizeBackup` reading for a closed month
  wins. A later, different value is reported as
  `monthly_storage_recorded` and does not change the share. `SizeBackup` is
  used as MSP360 reports it; whether it is a month average or month-end value
  is still unconfirmed and accepted as is.
- **Quantity periods** are calendar months: the sync month for licenses and
  current storage, the closed month for monthly storage. Core handles dated
  allocation segments inside that period.
- **Coverage saves.** Sync merges discovery without a stale-read check, so a
  coverage save based on a load from before a sync returns
  `coverage_conflict`; the user reloads and saves again.
- **Scheduler.** `msp360MarketplaceSyncStrategy.syncMarketplace({ tenantId })`
  runs the same sync and throws when a run, pool or line did not finish.
  Nothing registers it until core adds a marketplace schedule.
- **Tests.** `marketplaceSync.test.ts`, `marketplaceActions.test.ts` and
  `marketplaceSyncStrategy.test.ts` under
  `ee/server/src/__tests__/unit/integrations/msp360/` inject every core call;
  the database-backed conformance run in the verification sequence is still
  to do.

## Implementation Notes (2026-12-31) — coverage table (S8 UI)

- **Files.** `Msp360CoverageTable.tsx` sits below the credentials on the
  Marketplace card. `msp360/msp360CoverageModel.ts` is a pure, client-safe
  model: columns, visibility, rows, cell and master setters, equality, sync
  counts, and the warning, stream and measure keys the labels use. The card
  passes `credentialsReady` only when credentials are saved and not being
  edited.
- **Columns.** License types come first, then storage types, taken from the
  last discovery plus any type that exists only in saved coverage. A
  license and a storage type with the same name get separate ids. Types in
  use show by default. The View menu keeps per-user overrides through
  `useUserPreference` under
  `integrations.marketplace.msp360.coverage.columnVisibility`. A hidden
  column keeps its switches and master.
- **Switches.** Cells are read-only for unmapped companies and for users
  without system settings update. A master changes only the defaults. A
  company with no saved entry gets a copy of the masters when one of its
  switches changes, which matches the server's `msp360CompanyCoverage`.
  `autoBind` is preserved but not editable; that belongs to S10.
- **Save and conflicts.** A save sends the loaded `updatedAt`. On
  `coverage_conflict` the card reloads the server's coverage, so the draft is
  discarded, and shows the conflict message.
- **Sync now** stays off until credentials are saved, while edits are
  unsaved, and for read-only users. The summary shows pool and contract line
  counts, run failures and warnings from `coverage.warnings.<code>`, with
  company ids replaced by names and stream and measure labels translated.
- **Load once.** The load effect depends only on `load`, so a new `t` (for
  example after a language switch) neither reloads nor wipes a draft.
- **Tests.** `coverageModel.test.ts`, `coverageTable.test.tsx`,
  `marketplaceCard.test.tsx` and `locales.test.ts`. The locale test checks
  every warning code, stream key and measure label in each locale. All run in
  `ee/server/vitest.unit.config.ts`. T031 and T032 stay open until the MF15
  run on a migrated database covers two users, reloads and real allocations.

## Implementation Notes (2027-01-02) — main merge, lint and helper reuse

- **Why.** Main added the `ui-list-view-control`, `ui-settings-spacing` and
  DataTable column-kind lint rules plus the sentence-case locale check. After
  merging main through `feature/msp360-emulator-connector`, the coverage
  table had 6 lint errors, the card 1, and 8 locales failed the
  sentence-case check on 4 strings each (`af` on 2).
- **Column picker.** The hand-built DropdownMenu with checkboxes and a reset
  is replaced by the shared `ListViewMenu` (columns only, `fixedOrder`, as
  `ProjectViewMenu.tsx` does). `msp360CoverageColumnCatalog` builds the
  `ListColumnCatalog` (company fixed first, unused types `hiddenByDefault`);
  `normalizeListColumns` resolves visibility; and
  `msp360CoverageColumnOverrides` stores only the columns that differ from
  their default, keeping saved choices for types not listed now. The
  preference key and its `Record<string, boolean>` shape are unchanged, so
  saved choices carry over. The reset action is gone; switching a column back
  to its default removes its override. Locale keys
  `coverage.columns.{trigger,title,reset,unused}` became
  `coverage.columns.{label,unusedLabel}`.
- **Column kinds and spacing.** The switch column is `kind: 'status'` and the
  company column `kind: 'name'`, with no hand-set widths. Raw `gap-2`, `mr-2`
  and `space-y-1` in the settings tree became the named `toolbar` and `fact`
  steps; the warnings list follows `list-inside list-disc space-y-fact`.
- **Non-null assertions.** The Save row reads `view.connection` into a local
  and returns early without a draft.
- **Core helper.** `msp360CoverageVersion` now hashes core
  `canonicalJsonStringify` (`lib/integrations/marketplace/fingerprint.ts`)
  instead of a private copy. The version string changes once; it is only
  compared with itself within a load and save, so no stored data depends on
  the old value.
- **Locales.** Button names in prose are quoted per locale ("Sync now" → “Sync
  now”, «…», „…”, ‘…’), and "marketplace" is lowercase mid-sentence. Pseudo
  locales were regenerated for `msp/integrations` only.

## Implementation Notes (2027-01-03) — flagged developer door

- **Why.** The card cannot be reached until the core Marketplace list exists,
  which blocks manual checks of the card against the emulator. A developer
  door opens it at the address the list is expected to use:
  `/msp/settings/integrations?category=marketplace&marketplaceProvider=msp360`.
- **Flag.** `msp360-marketplace-dev-door`, off by default. It is not in
  `DEFAULT_BOOLEAN_FLAGS`; unknown flags already evaluate to false, so core
  flag code is unchanged.
- **Mount.** `Msp360MarketplaceDevDoor.tsx` wraps the default export of the
  EE `MarketplaceIntegrationSettings.tsx`. Without
  `marketplaceProvider=msp360` it returns the panel and never evaluates the
  flag. With the param and the flag on (and resolved), it lazy-loads the card
  through `MSP360_MARKETPLACE_CARD.load` and passes the core panel as
  `children`, which is how the list is expected to mount it. With the flag off
  or still loading, the panel renders alone. Core `IntegrationsSettingsPage`
  is unchanged, so the Marketplace category still needs an Enterprise build
  and `marketplace-core`.
- **Not an auth bypass.** The flag is UI only and no server action reads it.
  `marketplaceAccess()` keeps its gate order (above), and Test and the shared
  connection actions keep the tier and `system_settings` checks.
- **Enabling it.** On the rolling release the operator bootstrap
  (`rootFeatureFlagBootstrap.ts`) evaluates extra keys listed in
  `FEATURE_FLAG_BOOTSTRAP_KEYS`; the key matches its
  `^[a-z0-9][a-z0-9_.-]*$` pattern. Set
  `FEATURE_FLAG_BOOTSTRAP_KEYS=msp360-marketplace-dev-door`,
  `FEATURE_FLAG_TENANTS__MSP360_MARKETPLACE_DEV_DOOR=<tenant-uuid>` and
  `FEATURE_FLAG_TENANTS__MARKETPLACE_CORE=<tenant-uuid>` (`marketplace-core`
  is a built-in bootstrap key). Elsewhere use PostHog, or locally
  `NEXT_PUBLIC_FORCE_FEATURE_FLAGS=marketplace-core:true,msp360-marketplace-dev-door:true`.
  `NEXT_PUBLIC_DISABLE_FEATURE_FLAGS=true` turns every client flag on, so it
  opens the door too, as it already does for `marketplace-core`.
- **Removal.** When the core list mounts the card, delete
  `Msp360MarketplaceDevDoor.tsx`, the wrapper in
  `MarketplaceIntegrationSettings.tsx` and the flag.
- **Tests.** `marketplaceDevDoor.test.tsx`: no param or another provider
  leaves the panel's markup unchanged and never reads the flag; flag off or
  loading leaves the panel alone; flag on renders the card around the panel;
  the Marketplace settings default export mounts the door. The existing
  server Marketplace UI suites (S16, S17, hardcoded text) render the default
  export without the param and pass unchanged.

## Fixture ledger

### MF00 — manual evidence gates (T014, T015)

For each row record source and version, date, scope, field paths and types,
nullable/absent behavior, timezone/units, redacted reconciliation outcome,
owner, reviewer and status (`confirmed`, `blocked`, `unsupported`). Keep
only schema notes and regenerated examples. Do not save raw credentials,
responses, files, personal or commercial data. A production failure is not
required: exercise faults and state changes against synthetic data.

| Owner | What would close the question | If not proven |
|---|---|---|
| RMM maintainer | Direct login field, Backup header, read permissions, rotation and stable account identity; verify account-change detection | No reuse of existing mappings across reconnect |
| License reviewer | Compare unfiltered, `isAvailable=true` and `false` id sets with console paid, available, free, trial, expired and RMM-only rows. Identify duplicate, type and lifecycle rules | No authoritative paid count, inferred removal or purchase term |
| Integration maintainer | Same scoped ids across license/user/computer/report; determine `UsersModels.Company` format, renamed and unassigned behavior | Hold ambiguous attribution at pool scope |
| Billing reviewer | Compare a known closed company month, current month and month boundary; verify reporting timezone, date selection, date echo if any, finality and history | Provisional display only, no retroactive quantities |
| Billing reviewer | Reconcile each counter independently to known units and scale, including GB vs GiB; compare like-for-like detail and rollup | No usage conversion, no monthly billing from a current snapshot |
| Integration maintainer | List the `ProviderAccountsModel.StorageType` strings in use, whether local or NAS destinations appear in Users `DestinationList` at all, and the scale of `CurrentVolume` | No column for an unreported type; current per-type measure held until the scale is known. **Answered by the live check below**; re-check on an API version change |
| Billing reviewer | Determine whether Billing/Details `SizeBackup` is a monthly average, peak or month-end value, against a known closed month. Scale is answered below: bytes | **Accepted by the plan owner as the monthly figure** without this proof; the measure ships for completed months only. Record the answer here when it is known |
| Integration maintainer | Check whether Billing/Details returns rows for storage accounts the MSP connected itself (for example its own Backblaze or AWS) as well as MSP360-provided storage, and what `GET /api/Accounts` `ResellerAccountID` marks | Monthly measure unavailable for those accounts: manual monthly bindings held, auto-bind binds current. **Own storage answered below: included.** `ResellerAccountID` stays open; it was empty on every own account and no MSP360-provided account was available to compare |
| Finance approver | Match cost components to supplier document, unit rate, currency, minimum, tax and correction policy. Identify customer vs supplier side | No markup, derived sell price or automatic publication |
| Operator | Confirm documented reporting PUT is non-mutating, isolated across concurrent scopes and allowed for read-only integration | Disable filtered reports if unsafe; never fall back to unfiltered company data |

#### Live read-only check, 2026-12-30

Run against one provider tenant (the plan owner's), read only:
`POST /api/Provider/Login`, `GET /api/Accounts`, `GET /api/Users`, and
`PUT /api/Billing/Details` plus `PUT /api/Billing` for month 2026-11 on a
small sample of users and companies. Only field names, type strings and
ratios were kept. No names, ids, emails or totals were kept.

- **Storage types:** `BackblazeB2`, `AmazonS3`, `Azure`, `AzureVM`,
  `LocalFS`. Camel case, no spaces, and local storage is reported. The
  `Azure` and `AzureVM` accounts had no user destination volume, so their
  columns stay hidden by default.
- **Scale, bytes everywhere:**
  - Each user's `SpaceUsed` equalled the sum of its `CurrentVolume` values,
    although the swagger says "(KB)". Read as KB, the tenant would hold
    petabytes.
  - `SizeBackup` sits beside `TotalBackupBytes` and was within about 4% of
    `CurrentVolume`.
  - Company `CurrentSpaceUsed` was within about 1.3% of its users'
    `CurrentVolume` sum. `AverageSpaceUsed` matched the per-user
    `AverageSpace` in every sampled company.
- **Own storage:** Billing/Details returned rows for the MSP's own
  `BackblazeB2`, `AmazonS3` and `LocalFS` accounts. `ResellerAccountID` was
  empty on every account.
- **Join key:** for the same user and account, Billing/Details
  `Destination` never matched Users `Destination`,
  `DestinationDisplayName` or `ID`. Join on `AccountID` only.
- **Unlisted accounts:** one user had detail rows on accounts that
  `GET /api/Accounts` does not list, with path-shaped destinations, beside
  one row on a listed account.
  - Summing every row gave about 7 times the user's current volume.
  - MSP360's billed `AverageSpace` matched the listed-account row alone.
  - Hence the PRD's unclassified rule.
- **No rows:** a user with current volume but no detail rows for the month
  also had no `StatisticBilling` row, so MSP360 billed nothing for it. No
  rows contributes nothing and is not a missing reading.
- **Meaning:** on listed accounts, `SizeBackup` was 0.96–1.00 of current
  volume a month later and 0.99–1.01 of billed `AverageSpace`. It is close
  to both but equal to neither, so average vs month-end stays open.
- **Contact fields:** `StatisticBilling` also returns `Email`, `FirstName`
  and `LastName`. They are never persisted.

### MF01 — shared host and tenant factory (T001, T002, T011, T016)

Depend on RMM RF01: clock `2026-12-01T00:00:00Z`, companies `Fixture A`
through `Fixture D`, UUIDs `00000000-0000-4000-8000-000000000001` through
`00000000-0000-4000-8000-000000000004`. A and B mapped to separate clients,
C discovered but unmapped, D disabled. Keep the RMM 25-host inventory
unchanged. Synthetic licenses are independent of host count.

The emulator owns wire data; the DB factory owns tenants, users, RMM and
marketplace connections, sources, permissions, mappings, products and contract
items. Use stable aliases in expectations, fresh physical keys per test.
Tenant beta repeats alpha's external ids with unrelated clients. Add a second
account and namespace as **isolation tests**, not a multi-account product.

Start an in-process `EmulatorHost` with only `msp360`, dynamic control and
wire ports. Set both deployment overrides to its origin; no live fallback.
Use injected test-only secret references and client dependencies. Reset
clock, auth, pages, faults, registry, journal and seeded state between cases;
tear down host, DB and environment in `finally`. Confirm zero outbound
traffic on import/discovery, CE, missing flags and denied work.

### MF02 — inventory and offers (T003, T004, T017)

Generate stable ids in the emulator. `FixtureSeat` below is deliberately not
a claimed real license type. The test profile declares a verified synthetic
seat vocabulary and reporting scope. Baseline is one complete array of 45:

| Id range | Count | Flags / subject | Expected contribution |
|---|---:|---|---|
| L01–L20 | 20 | paid, taken, user UA → A | 20 assigned to A |
| L21–L36 | 16 | paid, taken, user UB → B | 16 assigned to B |
| L37–L40 | 4 | paid, available, no user | 4 spare paid seats, no assignment |
| L41–L45 | 5 | trial, taken, UA | 5 labelled trials, zero paid or billable |

Expected: `paid_capacity=40`, `taken_seats=36`, `available_seats=4`,
`trial_seats=5`. One paid funding identity, one paid pool, 36 paid
assignment subjects. Do not sum four measures. A free entitlement is not
the same as spare **paid** capacity. Include disabled package, enabled package
with `StorageLimit`, `RestoreLimit`, `UseRestoreLimit`, Glacier option and
`Cost`, package rename, quota change and a second type. Re-labeling keeps
the id; changing quota must change the terms evidence. Neither is usage.

Baseline mock: omitted and false both return 45 ids, true returns L37–L40.
This tests the proposed interpretation, not a guarantee about live coverage.
The [initial wire tests](../../../../packages/emulators/msp360/tests/rest.test.ts)
exercise this baseline through the shared Backup login. Report and package
fixtures, negative feed variants, normalization and billing proof remain open.
Run independently: available-only result, overlapping filtered lists,
duplicate/conflicting ID, unknown string, missing flag, trial conversion,
expired or free non-trial, recycled license number, workload license and
unrecognized envelope. Only count unique eligible ids. A missing required
classification invalidates affected totals even where valid siblings survive.

### MF03 — attribution and remap (T004, T010, T015, T018)

Use distinct user GUIDs UA/UB/UC/UD consistently across sources.
`LicensesModels.UserID` → `UsersModels.ID` → verified company →
`CompanyModel.Id` → tenant/integration mapping. Check `StatisticBilling.UserId`
independently. Include duplicate computer names, user without company, unknown
user, same-name companies, inconsistent id/name pair, vendor rename, mapping
change between read and commit and disabled D.

Move L36 from UB to UC **without changing taken count**. Assert
20 A + 15 B + 1 unattributed + 4 available = 40 paid. The unallocated assignment is
not another unused seat. No C charge. For a seeded affected binding check
one reconciliation issue after repeated evaluations. Without a binding check
sync diagnostics, not a guaranteed issue. Map C, approve attribution, re-run:
20 A + 15 B + 1 C + 4 available. No new license or historic invoice rewrite.

Projection-only comparison: generate an RMM-only Linux host, a Windows
dual-app computer with numeric license code and a Mac whose Backup app is
offline. Do not limit license or user attribution to Windows merely because
the v2 paged computer directory excludes the other platforms.
Keep `isFree`, `isTrial`, `isExpired`, auto-renew and availability independent.
Do not teach the REST parser to accept MCP shapes without REST evidence.

### MF04 — scoped reporting (T003, T005, T012, T019)

Use a closed November 2026 and a provisional December, in UTC for the base
case. Request `PUT /api/Billing` with `CompanyName: "Fixture A"` and
`Date: "2026-11-01T00:00:00Z"`. Return A's `BillingModels` **in that
response**. Separately test current `GET` with distinct values. Interleave
A-November, B-December and B-November; the journal must show exact request
scope, no dependent GET and no state leakage. A blank company or invalid
date must not widen a targeted query. Missing month echo requires separate
period validation, not an invented response field.

Synthetic wire row for the A response (numbers are fake; the fixture profile
alone defines the scale and currency):

```json
{
  "CurrentSpaceUsed": 130,
  "AverageSpaceUsed": 120,
  "TotalRestore": 3,
  "StatisticBilling": [{
    "UserId": "10000000-0000-4000-8000-000000000001",
    "CompanyName": "Fixture A",
    "AverageSpace": 120,
    "TotalVolumeRestore": 3,
    "PlanCost": 10,
    "StorageCost": 24,
    "RestoreCost": 1.5,
    "TotalCost": 35.5
  }]
}
```

For B use current 90, average 80, restore 2; components 6 + 16 + 1 = 23.
Combined controls: current 220, average 200, restore 5, reported total 58.50,
of which 40 is the synthetic storage component. This additive example is
not a supplier statement. Do not ingest the rollup and the same detail as additive
facts. `PUT /api/Billing/Details` uses `UserID`, not `UserId`; return byte
totals and `UserDetailList` separately. No N+1 detail calls by default.

### MF05 — units, windows and sparse reports (T005, T015, T020)

- Base profile explicitly assumes decimal GB for current/restore and a
  monthly average expressed as GB-month. Remove the scale: expect a hold,
  not the same conversion. Inject empty month, explicit zero, null,
  missing field, stale reading, current-only report and late arrival.
- Verify the half-open month boundary just before and at the next local
  midnight, a DST-changing timezone, leap February, year rollover and a
  first poll mid-month. Retain original observation time on replay.
- Separate MCP-shaped oracle: A has two rows for the same user/HID on
  different destinations (1,000,000,000 and 500,000,000 bytes), B has
  2,000,000,000, unassigned has 250,000,000. Four detail rows, three
  groups, two distinct companies, 3,750,000,000 bytes. At limit two the
  grouped second page matters. Verify a company-only filter, unlimited
  destination, at-limit and over-limit states, and an excluded destination.
  These are byte snapshots, never a substitute monthly charge.

### MF06 — monetary evidence (T006, T009, T021)

Supply an approved synthetic currency and supplier document **outside**
the wire body. Compare the MF04 control sums. Test component mismatch,
missing or mixed ISO codes, unexpected credit, currency disagreement with
contract, `0.1` + `0.2`, six vs seven decimals, overflow, an int64 above
JS safe integer and fractional seats. No binary float accumulation.
Verify `totalAmount` vs `unitAmount` and missing vs explicit zero.

Independent [console reconciliation](https://help.mspbackups.com/billing-storage/billing)
cases, all in one synthetic currency:

- Fixed limit: 500 GB package at 12.00, 120 GB used → 12.00, not 120 units
  times the package price. With verified metered pricing only at 0.30 per
  GB-month, 120 average → 36.00. Combined pricing → 48.00 before restore.
- Keep usage fixed and change the company or user price to 0.25. Verify
  customer storage becomes 30.00, not 36.00, without changing independently
  approved supplier cost. Test conflicting overrides without assuming precedence.
- With a separate 0.10 supplier rate, provider due is 12.00 on 120 GB-month,
  not the customer total. Without that independent evidence, hold markup.
  [Vendor PSA settings](https://help.mspbackups.com/integrations/halopsa/billing)
  can default an unconfigured license price/cost to zero. Test that separately
  from a confirmed zero; this is not proof of the REST default.

Positive core pricing control: with separately verified 0.20 cost per GB-month
and a 25% markup the unit sell rate is 0.25; A 120 → 30.00, B 80 → 20.00
before tax. Do not add plan/restore or the control total. A 20% target
margin gives the same price by a different formula. A 25% **margin** must
not be mistaken for 25% markup. Without approved supplier evidence keep the
report informational. Customer charges must never feed back as supplier cost.

### MF07 — normalized examples and replay (T008, T017, T022)

Expected projections for one scope. Expand aliases in fixtures. Each record
also needs matching `subject.entityFamily`, `accountScope`, `providerNamespace`,
`observedAt`, `effective`, stable `sourceEvidenceRef`, `valueStatus` and
`contentFingerprint`. Generate through public helpers; compare decoded values
independently of the adapter. Blank amount/currency means absent, not zero.

| Family / external id | Measure / unit | Selected expected values |
|---|---|---|
| `offer` / `license:FixtureSeat` | `offer_terms` / `term` | stable vendor SKU; no price |
| `subscription_term` / `capacity:FixtureSeat` | `paid_capacity` / `seat` | `quantityValue="40.000000"`, `offerExternalId="license:FixtureSeat"`; no invented dates |
| `pool` / `pool:FixtureSeat` | `taken_seats` / `seat` | `"36.000000"`; available and trials separate |
| `assignment` / `assignment:<A>:FixtureSeat` | `assigned_seats` / `seat` | `"20.000000"`, `subject.externalParentId="pool:FixtureSeat"`, assignee `company:<A>`; C is `explicit_zero`. No license number is persisted |
| `statement` / `report:2026-11:A:UA` | `storage_average` / `gb_month` | `"120.000000"`, `[2026-11-01,2026-12-01)` UTC for verified November |
| Same report subject | `storage_cost` / `currency_unit` | `totalAmount="24.000000"`, fixture currency, no synthetic unit rate |

The canonical fingerprint excludes `observedAt` but includes effective
timestamps, revision, subject parent, evidence reference and values. It does
not include arbitrary metadata or `assigneeExternalId`. Prove a reassignment
changes a canonical field. Avoid using poll time in a ref. For first-observed
records fingerprint the source fact before the runner anchors its timestamp.
Replay with reordered rows and a later clock; compare inserted and deduplicated
counts. Test 20→19→20 and A→B→A. A static value-only digest can lose the
return transition. Require a verified revision or deterministic transition
identity tied to prior accepted evidence; if unavailable, block automatic
application of that stream until solved, not a random UUID per poll.

**Chosen transition identity (S4 records).** The runner persists
`subject.externalParentId` but drops `poolExternalId` and
`assigneeExternalId`, so the pool link rides on the subject parent. License
and current-storage refs end in the UTC observation day; monthly refs end in
the month. Proven in `marketplaceRecords.test.ts`: a replay with reordered
users and a later clock on the same day keeps every fingerprint, the next day
changes snapshot fingerprints, and a monthly fingerprint never changes with
the day. Allocation shares come from the sync, not from evidence dedup, so a
same-day 20→19→20 still closes and reopens shares.

### MF08 — bounded walks, conflicts and removal (T006, T008, T023, T024)

Seed five normalized records and page size two. Expected sizes 2/2/1; cursor
at 2, 4, null. Include a single vendor row expanding across a page, reordered
input, invalid or foreign cursor, repeated cursor, restart and changed snapshot
between reads. Confirm exact coverage and no skipped or duplicated facts.
Exercise `maxPages=1` as a separate truncation case.

**Chosen restart (S4 adapter).** Core has no checkpoint reset, so a cursor
whose stream digest no longer matches (or that is malformed or past the end)
restarts the stream at record 0 in the same run: `completeness: 'unknown'`,
`coverage.authoritative: false`, a logged warning and the first page's row
rejections again. Unchanged data re-read after the five-minute snapshot
cache keeps the same digest (fingerprints exclude `observedAt`) and resumes.
Proven offline in `marketplaceAdapter.test.ts`; the Postgres pause/resume
runs above still need a migrated database.

Pause just after page one commits. Fail page two; inspect run history,
staged vs committed pages, last complete coverage and lease release. Resume
with unchanged data, then repeat with changed data and require controlled
replay. Run competing workers, expired lease and stale CAS loser. An accepted
page increments version once; a rejected transaction does not. Compare
observation counts and billed effects separately from checkpoint versions.

Remove one id from a verified complete eligible snapshot and repeat from a
fresh baseline with filtered, incomplete, rejected, non-authoritative and
different-window data. Only the eligible absence policy permits inference.
For `explicit_only`, absence alone never removes. A confirmed release row
with `IsTaken=false` is an explicit quantity change, not a disappeared license.

### MF09 — failure, isolation and permissions (T002, T006, T011, T016, T025)

Inject 401 on a later read then success; 401 again after re-login; 429 with
and without `Retry-After`; 503; timeout; malformed envelope; redirect;
oversize response and wrong-company report. Verify attempts, bounded virtual
delay, `MarketplaceReaderError` classification, safe field rejection and
absence of fallback calls. Scan logs, persisted metadata, checkpoints, errors,
workflow payloads and customer output for synthetic credential and PII canaries.

Exercise CE, EE flags off/on independently, settings reader/editor, billing
reader/editor, invoice-only access, low tier, missing source, foreign source,
paused connection, revoked entitlement after enqueue, credential rotation,
disconnection, cold worker and same external ids in tenant beta. Count calls
to both HTTP and secret resolution. Denied jobs cannot invoke a reader; a
missing required ref fails preflight without contacting MSP360.

### MF10 — full billing path (T009, T026)

Use `ee/tests/integration/marketplaceSharedPoolCutover.integration.test.ts`
for the migrated-DB setup pattern. Exercise real operations, not inserts
straight into observation or invoice tables. Use separate bindings/contracts
for competing authorities, not overlapping rules on one item.

1. Run both readers. Map product, funding subscription and pool, add funding
   link, approve A/B shares, bind A and B and inspect pool capacity.
2. Base period `[2026-12-01, 2027-01-01)` UTC. Release L20 on December 16 at
   00:00. For assigned daily proration A has 20 × 15 + 19 × 16 = 604 seat-days;
   B has 16 × 31 = 496. At a synthetic 31 per seat/month the before-tax
   assigned amounts are 604 and 496. A's full-period baseline was 620, so
   adjustment is -16 if already billed on that baseline. Do not apply twice.
3. Compare unchanged purchased 40 and residual 4→5. Repeat against fixed
   `contracted`, `cost_only`, `procured` and non-prorating controls. A held
   unsupported path cannot be marked as passing the positive test.
4. Exercise MF06 on a separate storage line. Trace input through core-supported
   quantity and cost paths, pricing decision, draft, snapshot and customer
   presentation. Storage binds to a per-type pool allocation in whole GB
   (MF16). Block a fractional quantity, a non-`GB` unit or missing cost
   authority.

### MF11 — issue and invoice corrections (T010, T027)

Evaluate MF03 twice. Check issue identity, occurrence history, acknowledge,
map, retry and resolve with appropriate roles. Include stale and conflicting
evidence. Correct the November storage value before issue and then after
finalization. Compare persisted snapshot and segment identities, totals,
invoice HTML/PDF and authorized portal output. No duplicate adjustment,
restatement, other-client data, raw identity or supplier margin disclosure.

### MF12 — renewal and workflow (T028)

Run a monthly term with neither deadline (no occurrence), a real cancellation
date ahead of renewal (cancellation wins), renewal-only (labelled fallback),
an expired term and disabled rule. Evaluate before, at and after the lead
boundary twice. Compare business occurrence keys, not generated job ids.
Replaying a sync must not send a second workflow event for the same window.

### MF13 — portability and rollback (T029)

Use upstream `server/test-utils/marketplacePricingFixture.ts` with the
`stays` cases and `server/src/lib/migrations/ampWorkspaceMarketplacePricing.db.test.ts`
after integrating #5164. Export tenant A and import into a clean destination.
Check exclusion counts, disabled renewal rules, held assignments, finalized
segments, omitted drafts and missing provider credentials. No network calls
until reconnection and review. Repeat with an older supported export. Pause
ingestion during correction and verify RMM inventory and historical invoice
views survive. Document any manual mapping rebuild.

### MF14 — CI and release evidence (T007, T012, T013, T030)

Use `packages/emulators/msp360/tests/` for wire tests, the EE integration
directory for reader/transport tests, and existing `server/src/test/integration/marketplace*`
suites as the core assertion reference. Keep scalar normalization and mapper
fixtures in unit tests. The YAML drives vendor state, **not** Alga billing.

| Planned control | State change and independent observation |
|---|---|
| `set-license-count`, `set-license-rows` | Generate base cohort or replace explicit rows. Inspect both availability variants and deterministic ids |
| `release-license`, `expire-license` | Change one synthetic license only; distinguish release, expiry and disappearance. Emulator controls, not vendor API writes |
| `set-package`, `issue-storage-usage` | Change quota vs consumption independently; verify current, monthly and restore fields |
| `advance-billing-month`, `set-billing-cost` | Freeze prior fixture values, open next month, then explicitly revise one selected report |
| `auth-expiry-mid-walk`, `licenses-shape-drift`, `billing-scope-mismatch` | Target one request, verify the journal and reset; use inherited rate, timeout and transport faults |
| `set-storage-accounts`, `set-user-destinations`, `set-billing-details` | Replace Accounts `StorageType` rows, a user's `DestinationList` volumes, or one user's month of `UserDetailList`. Verify journal counts per route for MF15 and MF16 |

Scenario `packages/emulators/suite/scenarios/msp360-license-lifecycle.yaml`:
reset → seed MF02 → assert 40/36/4 plus 5 trial → release → assert 40/35/5
→ advance month → fetch report → revise one cost → replay → reset. Run the
RMM scenario before and after. Confirm no changed company ids, leaked faults
or duplicate catalog entries. Update `packages/emulators/PROTOCOL_PARITY.md`
with documented routes, chosen emulator behavior and unresolved live gates.

### MF15 — coverage toggles and columns (T031, T032)

Reuse MF01 companies and MF02 licenses. Add `Fixture E`
(`00000000-0000-4000-8000-000000000005`, user UE, mapped) on the **second**
sync only. Storage account types use the live MF00 strings: `ACC-B2`
`BackblazeB2`, `ACC-S3` `AmazonS3`, `ACC-AZ` `Azure`, `ACC-L` `LocalFS`.
License types: `FixtureSeat` (MF02) and `FixtureServer`, which no company
holds.

1. **Start.** All masters are off. Discovery shows A and B mapped and C
   unmapped, with every cell off. Sync records evidence and makes **zero**
   allocations. A and B show "excluded by coverage" and C shows "unmapped".
2. **Enable.** Turn on A `FixtureSeat` + `BackblazeB2` and B `FixtureSeat` +
   `BackblazeB2` + `AmazonS3`, then masters `FixtureSeat` and `BackblazeB2`.
   Sync: license allocations A 20 / B 16 (MF02) and storage allocations per
   MF16. C still allocates nothing, and its cells cannot be toggled until
   mapped.
3. **New company.** The second sync adds E with `BackblazeB2` and
   `FixtureSeat` usage. E starts with `FixtureSeat` on, `BackblazeB2` on and
   `AmazonS3` off. Existing rows do not change. Turning a master off later
   leaves E alone.
4. **Turn off.** After December is applied, turn A `BackblazeB2` off. January
   has no A `BackblazeB2` allocation, the December application and invoice
   are unchanged, and the share shows once as "excluded by coverage".
5. **Columns.** Visible by default: `FixtureSeat`, `BackblazeB2`, `AmazonS3`,
   `LocalFS`. Hidden: `Azure` (account but no destination volume) and
   `FixtureServer`. User 1 shows `Azure` through the View menu. It is
   still shown after a reload, user 2 still sees the defaults, and switching
   it off again stores nothing for it. When `Azure` gets volume on a later sync it becomes visible
   by default. A hidden column keeps its toggles and master.
6. **Saving.** Two admins load the same config; the second save is refused
   because `updated_at` changed, and nothing is merged silently. A user with
   only billing rights cannot save coverage. With no marketplace connection
   row the table shows setup-required and creates nothing; the first Sync now
   creates the row with both masters off.

### MF16 — storage by type, whole GB and auto-bind (T033, T034, T035, T036)

`CurrentVolume` and `SizeBackup` are bytes, as on the live tenant (MF00).
1 GB = 1,000,000,000 bytes. A has a second user, UA2, in MF16 only. As
live, the fixture's Billing/Details `Destination` strings differ from the
Users ones, so matching uses `AccountID` only.

| Company / type | Current destinations (bytes) | Current GB | December `SizeBackup` (bytes) | Monthly GB |
|---|---|---:|---|---:|
| A / `BackblazeB2` | 1,100,000,000 (UA) + 400,000,000 (UA2) | 2 (rounded once, not 2 + 1) | 1,200,000,000 (UA); UA2 has no rows | 2, not held |
| A / `LocalFS` | explicit 0 | 0 | explicit 0 | 0 |
| A / unlisted `ACC-X` | none | — | 5,000,000,000 (UA, path-shaped `Destination`) | unclassified, never allocated |
| B / `BackblazeB2` | 2,000,000,000 | 2 | 999,999,999 | 1 |
| B / `AmazonS3` | 1 | 1 | field missing | held, not 0 |
| C / `BackblazeB2` (unmapped) | 3,000,000,000 | not allocated | not called | — |

- **Measures.** A's `BackblazeB2` line binds `storage_current` and applies 2.
  B's `BackblazeB2` line binds `storage_monthly` and applies 1. No line ever
  gets 2 + 1. A line whose service unit is `TB` is held as `unit_mismatch`.
- **Month close.** December monthly shares are written by a sync on
  2027-01-01 through 2027-01-05, bounded `[2026-12-01, 2027-01-01)` with
  basis `source_effective`. A sync on 2026-12-20 writes no monthly share,
  and B's December `storage_monthly` line holds as `missing` until January.
  A second January sync leaves December's shares unchanged; a different
  December value on that read is reported as a revision warning only.
- **Rows.** UA2 has no December detail rows and no `StatisticBilling` row,
  so it adds nothing and A's monthly is not held. UA's `ACC-X` row appears
  once as unclassified storage, with no column and no allocation.
- **Calls.** December Billing/Details is called once each for UA, UA2 and
  UB, and never for UC. With every storage toggle off it is called zero
  times. Accounts is read once per snapshot. All calls share the RMM
  throttle.
- **Auto-bind (S10 branch only).** With the switch off nothing is bound.
  Switch on:
  - A has exactly one active `BackblazeB2` line with unit `GB` and a December
    monthly reading: bound once with `storage_monthly` and
    `boundBy: 'msp360-auto-bind'`, and applies 2; a replay adds nothing.
  - B has exactly one active `AmazonS3` line, but December Billing/Details
    has no usable `SizeBackup` for B's S3 account: bound with
    `storage_current` and `measureReason: 'monthly_unavailable'`, and
    applies 1.
  - B has two `BackblazeB2` lines: none bound, listed for review.
  - E has no line: listed.
  - A's manually bound `FixtureSeat` line is untouched.
  - After someone ends A's auto binding by hand, the next sync does not
    re-bind it.
  - Turning the switch off keeps A's binding and stops new ones.
  - Enabling the switch without `billing:update` is refused.
- **Emulator.** `GET /api/Users` returns `DestinationList`, `GET /api/Accounts`
  returns `StorageType`, and `PUT /api/Billing/Details` takes
  `{ UserID, Date }` and returns `TotalBackupBytes`, `TotalRestoreBytes` and
  `UserDetailList`, including rows on accounts that Accounts does not list.
  Details are keyed by month; a month with no fixture rows returns an empty
  list. Reset restores the table above.

## Consumption verification

`ee/tests/integration/msp360Marketplace.integration.test.ts` runs the core
reader and temporal conformance functions against PostgreSQL at page size
two, using synthetic account scopes. It also exercises the real four-source
sync, a mapped company with RMM off, stale coverage saves, a 2 GB monthly
share alongside an unclassified 5 GB account, and a manual Assigned binding.
The 20-to-19 release produces -1600 cents once and a 60400 cent December
invoice. The finalized projection is tested with an authorized customer,
a different client and an internal reviewer.

The consumption suite is not an all-mode CLI pass. Packages and company
reports have separate diagnostic decoders and HTTP tests; neither adds a
procurement stream. The vendor model does not establish statement currency,
finality, wholesale price or purchased capacity. `DateExpired` with an
explicit offset excludes expired seats, not a renewal date. Free or inactive
classification beyond the documented REST flags still needs vendor evidence.

## Optional automatic binding verification (S10)

On `feature/msp360-marketplace-auto-bind`, the migrated PostgreSQL suite
also exercises T035. It preserves A's manual seat binding, links B's seats,
selects monthly BackblazeB2 for A and current AmazonS3 for B, and reports
B's two BackblazeB2 lines and E's missing line. A malformed reading and a
TB product do not bind. A later S3 monthly reading does not replace the
current choice. A's manually ended line stays ended. E can bind to a
previously recorded month after the finalize window.

Coverage saves audit the authenticated actor. Generic config changes do not
grant or expand approval. The test exercises discovery under approved
defaults, an inactive approver before the reader runs, scheduled invocation
without a session user, revocation and replay. The binding test proves the
choices, not retroactive charges for a month before a binding existed.

## Verification sequence

Planned commands from repository root **after implementation**. These are
not results from this planning review.

```sh
npm run marketplace:conformance -- --mode all
npm run marketplace:conformance -- --adapter ee/server/src/__tests__/integration/fixtures/msp360/adapter.ts --mode all --page-size 2
npm run guard:ee-import-counterparts
npm run typecheck --workspace server
npm run typecheck --workspace ee/server
npm run test:i18n
```

Provide the test adapter module as a mode map (`procurement`, `consumption`,
`combined`) using the real factory and injected synthetic transport, directory
and credential resolution. No module import may start a server. The CLI
creates its own migrated PostgreSQL database and synthetic scopes. Supply a
compact complete first snapshot stream in every mode, at least one accepted
observation per stream and evidence valid at `2026-12-20T00:00:00Z` that
becomes stale by `2027-06-01T00:00:00Z`. Do not weaken coverage assertions or pretend a live partial
feed is authoritative. Run the larger lifecycle separately over HTTP.

In CI retain the mode report, scenario result, redacted request counts,
pre/post evidence and invoice assertions, and list of blocked capabilities.
No live secrets, network dependency on MSP360 or production fixtures. Confirm
the guide, runbook and parity section agree with enabled behavior before
handing off to a billing reviewer.
