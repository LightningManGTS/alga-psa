# Scratchpad — MSP360 marketplace licensing and data usage

Working context for [`PRD.md`](./PRD.md). Not a spec.

## Engineering handoff

This card is an **adapter over the shipped Marketplace & Subscription Core**
(`ee/docs/plans/2026-12-18-marketplace-subscription-core/`, contract `1.0`).
The engineer implementing it should read, in order:

1. `ee/docs/guides/marketplace-adapter-author-guide.md` — the contract, the
   runner/adapter ownership table, sample normalized records, the runnable
   conformance command, and the new-adapter checklist. MSP360 must pass it
   unmodified.
2. `ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts` — a
   complete adapter built solely from public exports; the structural template.
3. The RMM card's client
   (`ee/server/src/lib/integrations/msp360/backupApiClient.ts`, delivered by
   [`../2026-12-28-msp360-rmm-integration/PRD.md`](../2026-12-28-msp360-rmm-integration/PRD.md))
   — reuse it; do not open a second Backup API HTTP layer.
4. `packages/ee/src/lib/integrations/marketplace/registry.ts` — the CE stub,
   which proves why no CE counterpart work is needed beyond not importing from
   `ee/`.

Hard rules inherited from the core: zero I/O and zero registration on module
import; every measure declares units/value type/currency requirement;
credentials are `tenant_secret_ref` only; `readPage` returns ≤ `pageSize`
records with exact coverage; fingerprints via
`computeMarketplaceContentFingerprint`; decimals via `normalizeExactDecimal`;
`first_observed` never backdates; no imports from Billing/Products/Workflows/
invoice rendering; conformance command exits 0; the ee-import counterpart guard
and both typechecks pass.

## Upstream state check (2026-12-28, rebased onto `origin/main` `fc4bfb24c5`)

Re-checked after 33 commits landed since first scoping (`dc7b7dbb2d`):

- **Contract unchanged:** `MARKETPLACE_PROVIDER_CONTRACT_VERSION = '1.0'` in
  `ee/server/src/lib/integrations/marketplace/contracts.ts`; still no live
  provider registered on main — MSP360 remains the first. No marketplace core
  file changed in the delta (`git log` over the marketplace paths is empty).
  **The plan's shape is intact.**
- **Open PR #5164 (AMP 2.13):** tenant export/import gains the marketplace
  pricing tables. Until it merges,
  `packages/jobs/src/lib/migrations/uncarriedRecords.ts` lists
  `marketplace_pricing` as uncarried (policies, versions, assignments,
  decisions, publications, review issues, contract_item_bindings,
  quantity_applications, reconciliation issues, invoice evidence
  snapshots/segments). Consequence for this card: acceptance re-check against
  the AMP version current at implementation time, and the operator doc states
  the tenant-transfer posture (PRD § 7 "Tenant portability").
- **Capability keys** (`packages/core/src/lib/capability.ts`,
  `capabilityKeys.ts` — currently `co-managed`, `co-managed-seat`,
  `ticket-conversations`): marketplace is not a capability. We keep release
  flags as the gate (PRD § 8, last decision).
- **Worker touchpoints:** `ee/temporal-workflows/src/activities/job-activities.ts`
  already carries `marketplace-reader-ingest` and
  `marketplace-renewal-window-scan` job activities — the runner side is wired;
  this card only registers the provider so those jobs find an adapter.
- Related but non-blocking for this card: RMM settings moved to the shared
  settings layout on main, and open PRs #5166 (settings lint widening) and
  #5142 (RMM authz hardening) touch the RMM card's surface, not the
  marketplace adapter's.

## Decisions and dependencies

- **Dependencies:** RMM card S1 (connection, secrets, company mapping table,
  shared client, emulator base). Marketplace core S1–S9 shipped. No new tables
  expected — phase 0 must confirm the core schema covers statement-per-month
  and per-license-type pools without extension.
- **Provider key:** `msp360`, identical to the RMM provider id, so settings,
  docs and reports speak one name.
- **Edition:** file placement under `ee/`. No CE counterpart beyond the
  absence of registration (the core stub answers `edition_unavailable`).
- **Feature flags:** rides `marketplace-core` / `marketplace-subscriptions`;
  adds none.
- **Read-only:** no license grant/release/revoke in v1 (core v1 is
  provider-read-only; writes follow the core's own provisioning cards).
- **Attribution:** company mappings created by the RMM card are the only
  resolver seed. Unattributed stays at pool scope; no heuristics.
- **Trials:** always separated from billable pools, explicitly labelled.

## MSP360 evidence notes (vendor-side facts for the adapter)

All from
[`../2026-12-28-msp360-rmm-integration/evidence/msp360-managed-backup-api-v2.swagger.json`](../2026-12-28-msp360-rmm-integration/evidence/msp360-managed-backup-api-v2.swagger.json)
unless marked otherwise. Auth: `POST /api/Provider/Login` `{UserName,Password}`
→ `access_token`; spec declares an apiKey definition named `Token` (header),
vendor docs and the vendor PowerShell module use `Authorization: Bearer` —
same open item as the RMM card.

| Endpoint | Adapter use | Shape notes |
|---|---|---|
| `GET /api/Licenses?isAvailable=…` | `pool` + `assignment` consumption | Returns a keyed collection (the spec models it as a dictionary-ish object). Rows carry license id, license number, computer name, OS, license kind (trial/paid), in-use flag, type, expiration, transaction, user id. Aggregation to integer seat balances happens in the adapter; evidence keeps the rows |
| `GET /api/Licenses/{id}` | row-level evidence for review deep links | |
| `GET /api/Billing` | `statement` (money) + `gb_month` | `CurrentSpaceUsed` (daily-updated), `AverageSpaceUsed` (month, from plan info), `TotalRestore`, plus `StatisticBilling` per-user rows: user id/login/first/last, company name, average space, total restore volume, plan cost, storage cost, restore cost, total cost |
| `PUT /api/Billing` | month + company selection before a read | Body accepts `CompanyName` and `Date`. It mutates session-ish filter state on the vendor side — reads must set the filter immediately before each `GET`, never assume a previous call's filter persisted |
| `PUT /api/Billing/Details` | per-user detail detail rows | Accepts `UserID` + `Date` |
| `GET /api/Packages` | storage quota terms for `offer` | Package id, GB amounts, Glacier option, user restore limit |
| `GET /api/Companies` | company id/name for attribution + `LicenseSettings`/`DefaultLicense`/`AllowedLicenses` per company | Full list, unpaged. License enums are int 0..33 plus -1, vocabulary unpublished |
| `GET /api/Accounts` | account posture for terms/currency | Settings include destination/storage configuration |
| `GET /api/Monitoring[/{userId}]` | out of scope (operational), but the emulator models it so the RMM card's `isBackupAgent` and future backup fixtures can use it | Plan rows: names, statuses, sizes, durations |

Vendor product/pricing context (secondary sources — help.mspbackups.com
licensing pages and an OpenMSP review; treat as context, not quotes): RMM and
Connect per endpoint; backup per workload/instance with distinct Desktop /
Server / Ultimate / SQL / Exchange / VM types; postpayment billed by assigned
days excluding trials, documented monthly/annual minimums; storage billed
separately. MSP360's own ConnectWise and HaloPSA connectors explicitly sync
**activated license quantities and costs** and **storage billing** — the closest
behavioural spec of what "syncing licensing and data usage" means to this
vendor, and the acceptance bar for this card.

## Open items to close in phase 0 (live tenant)

- [ ] Units: what scale are `CurrentSpaceUsed`/`AverageSpaceUsed`/package GBs
      (bytes? MB? GB?), and do statement costs reconcile to an actual invoice
      line-for-company?
- [ ] License-type vocabulary: the 34-value enum and which types are billable
      seats vs workload-based vs trial.
- [ ] Does `GET /api/Licenses` reflect RMM endpoint licenses, backup licenses
      only, or both? (The billing minimums suggest one account-wide posture.)
- [ ] Is there any per-day history for usage, or only the daily-refreshed
      snapshot? (Determines whether `gb_month` is the only feasible measure or
      whether dated daily observations can be accumulated by the adapter.)
- [ ] `PUT /api/Billing` filter semantics: scoped to the token, to the session,
      or global? Two concurrent readers must not clobber each other's filter —
      if it is global, the runner must serialize the two readers for this
      provider and the adapter must say so via capabilities.
- [ ] Currency of cost fields and whether it is discoverable.
- [ ] Whether MSP360 partner/reseller wholesale pricing is available by API at
      all (expected: no).

## Emulator plan (shared with the RMM card)

One package `@alga-psa/emulator-msp360` (port 4160) serves both surfaces. This
card extends its core with licenses, packages, billing-month state and
per-company statistics, plus controls (`set-license-count`,
`set-license-rows`, `issue-storage-usage`, `advance-billing-month`,
`set-billing-cost`, `expire-license`) and faults (`auth-expiry-mid-walk`,
`billing-filter-clobber`, `licenses-shape-drift`). Scenario
`msp360-license-lifecycle.yaml`: 40-seat pool → 36 assigned → trial rows →
mid-month release → month advance → statement appears → conformance modes all
green. CI: the adapter is exercised by the marketplace conformance command
inside the existing marketplace test lane, and the emulator wire tests stay in
the emulator workspace.

## Gotchas

- The dictionary-shaped license collection in the spec was produced by a .NET
  serializer quirk (`Count/IsFixedSize/Keys/Values`); the live payload is
  almost certainly a plain array or a keys→values map. Parse defensively;
  phase 0 settles it. The emulator's `licenses-shape-drift` fault exists for
  exactly this.
- `PUT /api/Billing` is a stateful filter mutation masquerading as a read
  helper. Never fire `GET /api/Billing` without an immediately preceding `PUT`
  in the same reader pass.
- Statement costs are per reporting month; the core's rule that the first poll
  must not backdate to the invoice-period start still applies — observe the
  month you fetched, with its own effective basis.
- Do not double-count: plan cost + storage cost + restore cost sum to total
  cost per row; bind whichever authority the policy selects, and let the core
  dedupe by fingerprint/revision rather than pre-summing in the adapter.
- License "release" is not an event you can see between two polls as a delta
  with certainty — a row disappearing is only removal evidence under an
  explicitly complete authoritative scope. Mark partial walks incomplete.
