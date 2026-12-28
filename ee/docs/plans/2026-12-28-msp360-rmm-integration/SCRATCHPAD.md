# Scratchpad — MSP360 RMM integration

Working context for [`PRD.md`](./PRD.md). Not a spec. Facts with sources,
codebase findings, decisions and the phase-0 punch list.

## How this started

Ryan asked for two scoped plans, in order:

1. make MSP360 RMM work as an RMM integration in Alga PSA with minimal-to-no
   changes to core RMM files;
2. a follow-up integrating MSP360 into the Marketplace flow for licensing and
   data usage, again minimal-to-no core changes.

Both plans must include an API emulator for CI, following main's emulator
conventions rather than inventing a new one.

Three links were given as the vendor's canonical docs:
`https://mspbackups.com/AP/Help/ai-integration-mcp`,
`https://mspbackups.com/AP/Help/integrations` and
`https://mspbackups.com/AP/Help/mbs-api-specification`.

Decisions taken during scoping, at Ryan's direction:

- Backup **visibility** (plans, jobs, storage, failed-backup tickets) is out of
  scope; it is waiting on upstream fixtures for backup handling.
- Ignore MSP360 Connect session launching. Remote Access should be **links** in
  the dropdown: the RMM page, and the Backup page where a backup agent is
  installed.
- Do not go looking for a gating mechanism. EE-ness comes from **file
  placement** in `ee/` at build time.
- Client mapping comes from the **Backup API**, not the RMM API.
- **One** emulator package covering both MSP360 API surfaces.
- Per-provider map entries in core files (e.g. `PROVIDER_CONNECTION_ORDER` in
  `packages/types/src/lib/connectionTypes.ts`) are acceptable when there is no
  other option.

## How the MSP360 facts were obtained

- The three `/AP/Help/` URLs render an Angular app shell (they redirect to a
  login when unauthenticated), so they are not fetchable as text. The same
  documentation is publicly readable at **https://help.mspbackups.com/**, and
  that is what was read.
- The two machine-readable API documents were fetched directly and are
  snapshotted in this folder so the plan does not rot if the vendor changes
  them:
  - [`evidence/msp360-rmm-agent-api-v1.openapi.json`](./evidence/msp360-rmm-agent-api-v1.openapi.json)
    — from `https://api.rmm.mspbackups.com/swagger/docs/v1/agent` (OpenAPI 3,
    title "Agent API", version v1, 30 paths, 43 component schemas).
  - [`evidence/msp360-managed-backup-api-v2.swagger.json`](./evidence/msp360-managed-backup-api-v2.swagger.json)
    — from `https://api.mspbackups.com/help/v2/swagger` (Swagger 2.0, title
    "MBSAPI2.0", version v2, ~45 paths).
  - Swagger UIs: `https://api.rmm.mspbackups.com/swagger/index.html` and
    `https://api.mspbackups.com/Swagger/`.
- A **live-tenant reference implementation** exists outside this repo at
  `C:\Users\rfixl.THD\source\IT-Flow-Import-Scripts\RMM ITFlow\rmm-itflow.py`
  (a Python MSP360→ITFlow asset sync that has run against a real MSP360
  account). It is reference only, but it independently confirms the shapes the
  published RMM schema omits — most importantly that fleet items carry `hid` in
  `item.header`. Read its `flatten_host_item`, `fetch_rmm_pages`,
  `mb_login` and `fetch_mb_company_map` before writing the client.
- Everything not covered by one of those three sources is marked *assumed* in
  the PRD and listed under Phase 0.

## MSP360 API notes

### Two hosts, two auth models

| | RMM Agent API | Managed Backup API |
|---|---|---|
| Origin | `https://api.rmm.mspbackups.com` | `https://api.mspbackups.com` |
| Base path | `/api/v1` | `/api` |
| Auth | `Authorization: Bearer <JWT>` (spec's only security scheme: `{"type":"http","scheme":"Bearer","bearerFormat":"JWT"}`, named "Access token") | `POST /api/Provider/Login` `{UserName, Password}` → `access_token` |
| Credential source | console → Settings → General → RMM API tokens, for a licensed administrator | console → Settings → General → API, an API username/password distinct from the portal login |
| Writes | none | yes (companies, users, plans, licenses, billing filters) |
| Availability | not on MSP360 RMM Community Edition | provider accounts |

The live ITFlow script sends **both** `Authorization: Bearer <key>` and
`X-API-KEY: <key>` to the RMM host and only `Authorization: Bearer <token>` to
the Backup host, and it works. The Backup *spec* declares an apiKey definition
named `Token` in the header. Both spellings must be tried in phase 0; the
emulator can enforce either.

### RMM Agent API surface

Fleet-paged (query `pageNumber`, `pageSize`; response
`{ items, total, pageNumber, pageSize }`):

```
GET /api/v1/computers/stat/{host|summary|software|update|hdd|hddsmart|antivirus|
                             eventtotal|hyperv|memory|printer|runtime|service}/latest
```

Per-device (path `hid`, no paging):

```
GET /api/v1/computers/{hid}/stat/{same kinds}/latest
```

There is no list of computers, no companies, no tags, no agent-status endpoint,
no scripts, no patch deployment, no remote-control launch, no webhooks.

`HostInfo` fields worth mapping (from the spec):
`computerName, osName, osType, productType, x64, version, osShort,
frameworkVersion, userName, userDomainName, domainName,
network{ip4Address,ip6Address,macAddress}, utcOffsetInMinutes, timeZone,
lastBoot, systemUptime, vm, physicalProcessorsCount, coresCount,
logicalProcessorsCount, cpuName, gpuName, totalPhysicalMemory,
totalVirtualMemory, temperatureInfos[], updatesInfo{updateServiceFound,status,
state,startMode,availableUpdatesCount}, computerSystemProduct, lastLogin,
systemType, serialNumber, model, manufactured, operationSystemID, platformID,
location, wakeOnLanInfos[{macAddress,wakeOnLanEnabled}], computerState`.

`SummaryInfo`: `cpu, ram, hdd, antivirus, update, eventLog, smart, systemTime,
temperature, alerts[], pendingReboot, computerState`.

`SummaryAlertInfo`: `alertId, type, state, title, message, data, beginUtcTime,
endUtcTime, isLiveAlert, isNewAlert, postAction`.

`computerState` is `int32` enum `[0,1,2,3]` with **no description anywhere**.
Treat unknown values as unknown.

### The fleet item shape the spec does not describe

`HostInfoStatResult.items` is `HostInfo[]`, and `HostInfo` has **no `hid`**. The
live response is a different envelope:

```jsonc
{
  "items": [
    {
      "id": 123,
      "time": "2026-12-28T14:00:00Z",      // last stat collection = last-seen proxy
      "header": { "hid": "{GUID}", "ownerId": "{GUID}", "computerName": "WS-01" },
      "data":   [ { /* the HostInfo fields */ } ]
    }
  ],
  "total": 1000, "pageNumber": 1, "pageSize": 100
}
```

The ITFlow script flattens `data[0]` then overlays `header`
(`rmm-itflow.py:278` `flatten_host_item`), reads `hid` from
`header` with a deep-search fallback (`rmm-itflow.py:629`), and uses the item's
`time` as the last-seen proxy. `ownerId` is the **provider account**, identical
for every host — it is not a company.

The emulator serves the live shape by default and has a `hid-shape-mismatch`
fault to exercise the strict-schema future.

### Company resolution (the join)

- `GET /api/Companies` → `CompanyModel[]`:
  `{ Id: uuid, Name, StorageLimit: int64, LicenseSettings: 0|1|2,
  DefaultLicense: int32(-1..33), AllowedLicenses: int32[] }`.
  Unpaged, full list, no pagination parameters at all.
- `GET /api/Computers/{offset}/{count}` → paged computers; each record carries
  `ComputerHID` and `CompanyName` (the ITFlow script reads exactly those two,
  `rmm-itflow.py:517`). Offset paging is in the **path**, not the query.
- Join: `normalize_hid(rmm.hid) === normalize_hid(backup.ComputerHID)` where
  `normalize_hid` strips braces and lowercases (`rmm-itflow.py:238`). The
  reference script also falls back to company-name matching when a host has no
  backup record; Alga does **not** — it reports Unmapped instead.
- `CompanyName` is a name, not an id, so mapping rows key on `Company.Id` from
  `/api/Companies` and the computer listing is used only to attribute hosts.
  If phase 0 finds a `CompanyId` on the computer record, prefer it.
- Vendor method docs state the computers listing is **Windows only**
  (help.mspbackups.com → mbs-api-specification → managed-backup-api → methods →
  `GET /api/Computers`). Mac/Linux attribution is therefore at risk; measure in
  phase 0.

### Backup API surface we deliberately do not use (phase 1)

`GET /api/Licenses`, `POST /api/Licenses/{Grant|Release|Revoke}`,
`GET /api/Billing` + `PUT /api/Billing[/Details]`, `GET /api/Monitoring[/{userId}]`,
`/api/Computers/{hid}/Plans*`, `/api/Packages`, `/api/Users`, `/api/Administrators`,
`/api/Destinations`, `/api/Accounts`, `/api/Builds`.
These are the plan-2 surface; see
[`../2026-12-28-msp360-marketplace-licensing/SCRATCHPAD.md`](../2026-12-28-msp360-marketplace-licensing/SCRATCHPAD.md).

### Rate limits and cadence

No numerical quota published on either host. Vendor best-practice docs say poll
RMM alerts every **10 minutes** and other statistics every **60 minutes**. The
customer's own ConnectWise/HaloPSA/Autotask integrations and their scripts share
the same account budget.

### Webhooks

None for RMM. "Push notifications" in the product docs means the MSP360 mobile
app, not an external URL. The vendor's own PSA ticketing scenario is
poll-and-dedupe on `alertId`, which is what the reconciliation pipeline already
does for derived conditions.

### Console URLs (assumed)

Assumed formats, to be confirmed in phase 0:

- RMM: `https://<rmm console origin>/…?computer={hid}`
- Backup: `https://<backup console origin>/…?computer={hid}`

The HaloPSA integration docs show MSP360 generating browser links into its
console (including Connect sessions), so console deep links are the vendor's own
pattern. Until confirmed, `docs/integrations/msp360.md` must label them
unverified, and operator template links (`asset_remote_access_links`) are the
self-service escape hatch.

### Licensing (context for plan 2)

- RMM and Connect are licensed **per endpoint**; administrator-assigned licenses
  remain valid. RMM CE is free up to 50 endpoints with no API.
- Postpayment bills by days assigned, excluding trial days; documented minimum
  $25/month or $250/year.
- `GET /api/Licenses` returns per-license rows (`ID`, `LicenseType`, `IsTaken`,
  `IsTrial`, `ComputerName`, `UserID`, expiration, transaction) — a *list*, not
  a balance. Aggregating it gives counts but not a period consumption curve.
- `GET /api/Billing` gives `CurrentSpaceUsed` (updated daily), `AverageSpaceUsed`
  for the month, `TotalRestore`, and per-user `StatisticBilling` rows with
  `CompanyName`, `AverageSpace`, plan/storage/restore/total cost.
- Third-party pricing reviews (secondary, not quotes): RMM from ~$1.75/endpoint/mo,
  backup from ~$2.50/workload/mo, storage separate.

### Existing integrations (market expectation)

MSP360 documents PSA integrations for **ConnectWise PSA, HaloPSA, Autotask,
SyncroMSP/RepairShopr** (and legacy OptiTune). ConnectWise and HaloPSA are the
deep ones: company/computer mapping, asset sync, Connect launch, RMM tickets,
backup tickets, storage billing and activated-license billing. Alga would be the
fifth PSA and, per the public list, the only one that does not yet get backup
billing — which is precisely what plan 2 adds. A hosted MSP360 integration
marketplace or formal technology-partner program was **not** verified; there is
a reseller portal (partner.msp360.com) and rebranding docs.

### MCP (context, not in either plan)

MSP360 hosts an official MCP server at `https://mcp.msp360.com`, OAuth via the
management console, scoped to Managed Backup and to the consenting
administrator's permissions; provider-wide read-only by default, changes
possible with full access; access renews for up to 12 hours of active use. The
public docs describe capabilities, not a machine-readable tool list. An
independently published `msp360-mcp` exists and must not be quoted as MSP360's
official tool surface. Riding the MCP instead of the REST API is worth a card
later, mainly for AI-assisted backup diagnosis.

## Alga codebase notes

### Action1 PR (the template)

`ee/docs/plans/2026-12-04-action1-rmm-integration/` is the closest precedent:
same shape (EE provider, polled conditions, no webhooks, emulator-first,
console-deep-link fallback for remote). Its provider registration checklist is
copied into this PRD almost verbatim. Differences that matter:

- Action1 has one host, one OAuth2 token pair; MSP360 has two hosts and two
  unrelated credential models.
- Action1's organizations come from its own API; MSP360's come from a different
  product's API.
- Action1 can launch a real remote session; MSP360 cannot, so its remote access
  is links.
- Action1's `externalDeviceId` is a plain id; MSP360's needs normalization
  (braces/case) to survive the cross-API join.

### Shared contracts

- `NormalizedRmmExternalDeviceSnapshot` + `ingestNormalizedRmmDeviceSnapshot`
  are the only write path into assets. `externalScopeId` is the mapped-company
  field; `externalDeviceId` is the per-host key.
- `rmm_integrations` holds `instance_url` + settings JSON; secrets live in the
  tenant secret store and settings responses report presence only.
- `rmm_organization_mappings` holds `external_organization_id` → `client_id`,
  with `moveRmmOrganizationAssets` for re-mapping.
- Software inventory: `syncAssetSoftwareList`; rotation timestamps live in
  `tenant_external_entity_mappings.metadata`.
- Alerts: `reconcileConditionObservations` + `rmm-alert-reconciliation` job;
  `PROVIDERS_WITHOUT_ALERT_RESET` suppresses the reset switch for derived-condition
  providers (UniFi, Action1).
- Scheduled sync: `rmm-device-sync` job, `DEVICE_SYNC_SUPPORTED_PROVIDERS`,
  `RmmDeviceSyncSettings`, schedule reconciler. Polling handler strategies are
  loaded through `@enterprise` dynamic imports in
  `packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts`; in CE the EE
  strategies are simply unavailable.

### Remote access UI (worth reading before implementing)

`packages/assets/src/components/RemoteAccessButton.tsx` merges **two** sources
into one dropdown: provider connection types
(`rmm.getAssetRemoteControlTypes` → `orderRmmConnectionTypes`) and operator
template links (`getRemoteAccessLinksForAsset` over
`asset_remote_access_links`). It already renders a "none available" state and
already opens provider URLs in a reserved popup tab.

`packages/types/src/lib/connectionTypes.ts` is deliberately open: unknown type
ids pass through and get `describeRmmConnectionType`'s generic presentation
(label = humanized id, monitor icon, order 1000). So `console` and
`backup_console` work **without** touching the known-type tuple; the only core
edit worth making is the ordering hint
`msp360: ['console', 'backup_console']` in `PROVIDER_CONNECTION_ORDER`.

`packages/assets/src/lib/remoteAccessTemplate.ts` restricts template
placeholders to `{asset.name|asset_tag|serial_number|rmm_device_id|rmm_provider|rmm_organization_id}`,
`{client.name}` and `{field.<attr>}`, requires a literal https authority, and
rejects templates that render with a missing value. `rmm_device_id` is exactly
the normalized `hid`, so operator-authored MSP360 console links work out of the
box — but any `hid` containing braces will be URL-encoded (`%7B…%7D`). If the
MSP360 console needs raw braces, either strip braces when storing
`externalDeviceId` (preferred — do it in the mapper, not in core) or the
template link will not work for that tenant. Flag for phase 0.

### How other providers treat missing devices

Datto, Level.io and Action1 leave a device that vanishes from a listing alone in
phase 1; absence is never deletion. MSP360 follows suit. Xcitium instead imports
only operator-selected devices because its API scoping was unverified — not
ported here.

### Edition boundary reality check

Verified while scoping (do not re-litigate):

- Edition is decided at build time: root `package.json` scripts set
  `EDITION` / `NEXT_PUBLIC_EDITION`; `tsconfig.base.json` maps `@enterprise/*`.
  EE-only server routes use `createEeRouteDelegate`
  (`server/src/lib/eeRouteDelegate.ts`) which answers an edition-gate response
  outside EE.
- `RmmIntegrationsSetup.tsx` filters the provider registry by
  `NEXT_PUBLIC_EDITION === 'enterprise'` and `requiresEnterprise`.
- Tactical RMM is the **only** CE-capable RMM provider
  (`providerRegistry.ts` `requiresEnterprise: false`). NinjaOne, Datto, Tanium,
  Action1, Level.io, Xcitium, UniFi, Huntress are EE.
- Tier gating is a separate axis: `assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS)`
  in provider settings actions (`server/src/lib/tier-gating/assertTierAccess.ts`).
  "EE" ≠ "licensed to this tenant". Per Ryan: do not invent a new entitlement
  mechanism; keep tier exactly as the neighbours do.
- Marketplace is EE twice over: inert stubs at
  `packages/ee/src/lib/integrations/marketplace/` (registration throws
  `edition_unavailable`) plus the `marketplace-core` /
  `marketplace-subscriptions` feature flags
  (`docs/features/feature-flags.md` §16–17).

### Emulator conventions (from main)

- `docs/plans/2026-07-26-emulator-suite-design.md` is the governing design:
  core / wire shell / control shell, one host process, one control API, catalog
  driven CLI and console, virtual clock, scenario YAML, transport faults for
  free.
- A package is `packages/emulators/<id>/` with `package.json`
  (`@alga-psa/emulator-<id>`), `project.json`, `tsup.config.ts`,
  `vitest.config.ts`, `tsconfig.json`, `src/{core,wire,register,index}.ts`,
  `tests/rest.test.ts`, `README.md` (credentials, run command, wire table,
  controls table, tests).
- `defaultPort` is allocated sequentially; used: 4010 msgraph, 4020 qbo,
  4030 webhook-sink, 4040 smtp-sink, 4050 stripe, 4060 xero, 4070 threecx,
  4080 levelio, 4090 huntress, 4100 google-calendar, 4110 action1,
  4120 yeastar, 4130 algapay, 4140 zoom-phone, 4150 salesbuildr. **MSP360 takes
  4160.**
- Registration: add to `DEFAULT_EMULATORS` (or `OPT_IN_EMULATORS`) in
  `packages/emulators/suite/src/index.ts`; the comment there warns that the e2e
  workflow pins the catalog exactly, so the workflow pin changes in the same PR.
- `.github/workflows/e2e-fresh-install-tests.yaml` builds the algasim image and
  runs each emulator's workspace tests — a new emulator's test workspace joins
  that list. `.github/workflows/emulator-packages.yml` covers the published
  package consumer test.
- Integration tests instantiate the host in-process:
  `new EmulatorHost({ emulators: [msp360], controlPort: 0, ports: { msp360: 0 } })`
  (pattern: `ee/server/src/__tests__/integration/action1EmulatorApiClient.integration.test.ts`).
- `packages/emulators/PROTOCOL_PARITY.md` gets a `## MSP360` section stating
  what is documented, what is an emulator choice, and what is unverified.
- Env override naming precedent: `ACTION1_API_BASE_URL`,
  `LEVELIO_API_BASE_URL`, `HUNTRESS_API_BASE_URL`.

## Upstream state check (2026-12-28, rebased onto `origin/main` `fc4bfb24c5`)

The plan was first scoped against `dc7b7dbb2d`; 33 commits landed since then.
Nothing invalidates the approach, but three upstream efforts change details, and
this plan now targets them:

- **Settings layout (already on main).** `0cedeb07d9`/`ff5097a010` moved
  integration screens onto the shared layout, `c9f06913e6` restored provider
  marks, `7bf94cd233` added the "Reconnect required" provider state.
  `RmmIntegrationsSetup.tsx` is now `ProviderList`/`ProviderMark`/
  `ProviderState`/`SettingsSection` based. Consequences: the MSP360 settings
  component renders inside a provider row (no bare `h4`–`h6` headings — the
  `ui-settings-group` lint rule in `eslint-plugin-custom-rules/` fails them,
  and open PR #5166 widens the rule), and auth rejections must flow through the
  standard integration-status signal so the row's "Reconnect required" state
  lights up.
- **Open PR #5142 — RMM/docs authz hardening.** Makes `rmm:execute_command`
  mandatory for reboot/script/remote-control for *every* provider (MSP360's
  console links obey it), and requires sessionless strategies and alert
  fetchers to call `assertTenantTierAccess(tenantId, TIER_FEATURES.
  ADVANCED_ASSETS)` directly. On main, five providers already carry the
  `withAdvancedAssetsAccess(...)` wrapper pattern (`uniFiActions.ts`,
  `levelIoActions.ts`, `dattoRmmActions.ts`, `taniumActions.ts`,
  `ninjaoneActions.ts`) — MSP360's `msp360Actions.ts` copies it from day one,
  so the plan does not depend on the PR merging. Denials present as not-found.
- **Open PR #5164 — AMP 2.13 tenant export.** Adds marketplace tables to
  tenant export/import; `packages/jobs/src/lib/migrations/uncarriedRecords.ts`
  lists `marketplace_pricing` as an uncarried record type. `rmm_integrations`
  and `rmm_organization_mappings` are not on the uncarried list, i.e. AMP
  transfer carries them — no plan change, but worth knowing for migration
  testing.
- **Capability keys** (`packages/core/src/lib/capability.ts`,
  `capabilityKeys.ts`) are a durable-entitlement concept distinct from release
  flags; marketplace is not (yet) one. Plan 2's gating discussion references
  it; plan 1 stays with tier + edition as before.
- Rebase onto `fc4bfb24c5` was clean (docs-only diff).

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | Companies come from the Managed Backup API; hosts join companies by normalized `hid` | The RMM Agent API has no company concept; `ownerId` is the provider account. The Backup API is the only source with a stable `Company.Id`, and the join is proven by a live reference implementation. Costs: the RMM integration always needs Backup credentials |
| D2 | Sync every host of every mapped company (no device browser) | Company boundary ≙ MSP customer; matches Datto/Level/Action1; keeps core untouched |
| D3 | One emulator package, two wire shells, one port (4160) | The host assigns one port per emulator id and the e2e workflow pins the suite catalog; two packages would double CI plumbing for no test gain, and the app keeps two env overrides either way |
| D4 | Remote Access = provider deep links, not sessions | No launch API exists. Links reuse `remoteControlTypes`/`remoteControlUrl` and the operator template-link mechanism, so no core UI change |
| D5 | Alerts come from polled `summary/latest` through `reconcileConditionObservations` | No webhooks. Same shape as UniFi/Action1; no provider-emitted alert seam |
| D6 | Unmapped hosts are reported, never guessed | Fail fast over silent fallback; a name heuristic can come later behind a setting |
| D7 | Store the **normalized** `hid` as `externalDeviceId` | The join needs normalization anyway; normalizing once in the mapper keeps core's template renderer honest. Revisit if the console requires raw braces |
| D8 | No new gating mechanism; `ee/` placement + `requiresEnterprise` + `ADVANCED_ASSETS` | Per Ryan; matches every neighbour provider and avoids touching the tier roadmap |
| D9 | Backup visibility out of scope; Backup API used only for company attribution and `isBackupAgent` | Per Ryan; upstream backup-handling fixtures are not ready |
| D10 | Plan 2 builds on the Marketplace provider contract (`'1.0'`), not on a bespoke MSP360 billing model | The core already owns checkpoints, evidence, pools, pricing policies, bindings and workflow triggers; an adapter is the only new code |

## Phase 0 checklist (needs a demo or live MSP360 tenant)

- [ ] Get a demo tenant with both RMM and Managed Backup enabled, plus an RMM
      API token and Backup API credentials.
- [ ] Capture real responses for `stat/host/latest`, `stat/summary/latest`,
      `stat/hdd/latest`, `stat/update/latest`, one per-device stat,
      `GET /api/Companies`, and `GET /api/Computers/{offset}/{count}` into this
      folder as `evidence/live-*.json` (scrub customer names first).
- [ ] Confirm the fleet item envelope: is `hid` in `header`? Is `ownerId`
      constant? Is item `time` UTC?
- [ ] Confirm which auth header each host accepts (`Token` vs `Bearer`).
- [ ] Record observed `computerState` values and their console meaning.
- [ ] Record the alert `type`/`state` vocabulary; watch what happens to an
      alert on recovery (removed from the array, or state change).
- [ ] Confirm whether the Backup computers listing is Windows-only; count the
      Mac/Linux hosts that would go Unmapped.
- [ ] Confirm whether the Backup computer record carries a company **id**.
- [ ] Find the max `pageSize` and where 429 starts, per host.
- [ ] Get the real console URL formats and test them logged-out in a fresh
      browser profile.
- [ ] Check whether a braces-stripped `hid` still works in a console URL
      (informs D7).
- [ ] Ask the vendor: is RMM API v1 versioned/supported long-term, and is v3 of
      the Backup API GA yet?

## Gotchas

- The Backup API's `GET /api/Companies` returns the **whole list** with no
  paging; a 5,000-company provider account returns a fat payload. Read it once
  per discovery run, not per sync.
- Offset paging on the Backup computers route is in the **path**
  (`/api/Computers/0/500`), so a naive query-string paginator silently fetches
  page 1 forever. Stop when a page returns fewer than `count` records **or**
  the accumulated count reaches the reported total.
- `stat/software/latest` and `stat/update/latest` are documented as slow;
  a fleet-wide call can time out on a large tenant. Prefer per-device in the
  rotation, and keep the fleet-wide call behind a setting.
- `totalPhysicalMemory` is a human-size string in some responses and a number
  in others (the ITFlow script has a dedicated `format_ram_gb`). Parse
  defensively; leave the field unset rather than guessing.
- `computerState` enum values are undocumented. Never map an unknown value to
  "online".
- The Backup API `access_token` is a JWT that the vendor rotates on re-login;
  a 401 mid-walk means re-login once and resume from the last good offset, not
  restart from zero.
- Do not log the Backup password or the RMM bearer; both are single-factor
  credentials that grant whole-account read.
- The Remote Access button reserves a popup tab inside the click gesture, so
  `remoteControlUrl` must resolve from **local state only** (it already does
  for Action1) — an HTTP round-trip there risks a browser popup block.
- `PROVIDER_CONNECTION_ORDER` is a hint, not a gate; the adapter decides what
  exists. Do not add a core switch on the provider id in the button.
