# Scratchpad — MSP360 RMM integration

Working context for [`PRD.md`](./PRD.md). Not a spec. Facts with sources,
codebase findings, decisions and the phase-0 punch list.

## Scope and dependencies

The integration has two delivery milestones:

1. make MSP360 RMM work as an RMM integration in Alga PSA with minimal-to-no
   changes to core RMM files;
2. a follow-up integrating MSP360 into the Marketplace flow for licensing and
   data usage, again minimal-to-no core changes.

Both plans must include an API emulator for CI, following main's emulator
conventions rather than inventing a new one.

Vendor documentation:
`https://mspbackups.com/AP/Help/ai-integration-mcp`,
`https://mspbackups.com/AP/Help/integrations` and
`https://mspbackups.com/AP/Help/mbs-api-specification`.

Design constraints:

- Backup **visibility** (plans, jobs, storage, failed-backup tickets) is out of
  scope; it is waiting on upstream fixtures for backup handling.
- Ignore MSP360 Connect session launching. Remote Access should be **links** in
  the dropdown: the RMM page, and the Backup page where a backup agent is
  installed.
- Keep provider code in `ee/` and enforce the existing tenant tier and
  permission checks at execution time.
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
- Treat undocumented response fields as synthetic examples until a direct
  API check establishes their shape and meaning. RF00 describes how to
  record reproducible findings without retaining tenant data.

## MSP360 API notes

### Two hosts, two auth models

| | RMM Agent API | Managed Backup API |
|---|---|---|
| Origin | `https://api.rmm.mspbackups.com` | `https://api.mspbackups.com` |
| Base path | `/api/v1` | `/api` |
| Auth | `Authorization: Bearer <JWT>` (spec's only security scheme: `{"type":"http","scheme":"Bearer","bearerFormat":"JWT"}`, named "Access token") | `POST /api/Provider/Login` `{UserName, Password}` → object; `access_token` is a fixture assumption |
| Credential source | console → Settings → General → RMM API tokens, for a licensed administrator | console → Settings → General → API, an API username/password distinct from the portal login |
| Writes | none | vendor supports writes; these plans only read (filtered Billing PUT returns a report) |
| Availability | not on MSP360 RMM Community Edition | provider accounts |

Use the documented bearer scheme for RMM. For Backup, test the Swagger
`Token` header and `Authorization: Bearer` independently. Record which
scheme the vendor supports. Never send both or share credentials across hosts.

### RMM Agent API surface

Fleet-paged (query `pageNumber`, `pageSize`; response
`{ items, total, pageNumber, pageSize }`):

```
GET /api/v1/computers/stat/{host|summary|software|update|hdd|hddsmart|antivirus|
                             eventtotal|hardware|hyperv|memory|printer|runtime|service}/latest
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

`HostInfo.computerState` references the `int32` enum `[0,1,2,3]`;
`SummaryInfo.computerState` is a nullable string. Do not coerce one into the
other. Record both alongside the console state. `smart` is `SummaryStateInfo`,
not the separate array of SMART attributes from `hddsmart/latest`.

### Fleet identity: unverified fixture envelope

`HostInfoStatResult.items` is `HostInfo[]`, and `HostInfo` has **no `hid`**.
Use this synthetic envelope for the positive fixture, not as API evidence:

```jsonc
{
  "items": [
    {
      "id": 123,
      "time": "2026-12-01T00:00:00Z",
      "header": { "hid": "{GUID}", "ownerId": "{GUID}", "computerName": "WS-01" },
      "data":   [ { /* the HostInfo fields */ } ]
    }
  ],
  "total": 1000, "pageNumber": 1, "pageSize": 100
}
```

Check identity paths for host, disk, summary and software separately. Confirm
what `time` measures before using it for freshness. Never infer company from
`ownerId` or search arbitrary nested objects for an id. In the emulator,
`hid-shape-mismatch` returns the documented flat item without identity;
assert a diagnostic and no writes.

### Company resolution (the join)

- `GET /api/Companies` → `CompanyModel[]`:
  `{ Id: uuid, Name, StorageLimit: int64, LicenseSettings: 0|1|2,
  DefaultLicense: int32(-1..33), AllowedLicenses: int32[] }`.
  Unpaged, full list, no pagination parameters at all.
- `GET /api/Computers/{offset}/{count}` specifies **path** paging but only
  an object response. Verify the row container, identifiers, total and end
  condition directly. Use `ComputerHID` and `CompanyName` in RF04.
- Compare the RMM HID and Backup `ComputerHID` after removing surrounding
  braces and lowercasing GUIDs. Report unmatched devices as Unmapped.
- `CompanyName` is a name, not an id, so mapping rows key on `Company.Id` from
  `/api/Companies` and the computer listing is used to attribute hosts.
  If phase 0 finds a `CompanyId` on the computer record, prefer it.
- Vendor method docs state the computers listing is **Windows only**
  (help.mspbackups.com → mbs-api-specification → managed-backup-api → methods →
  `GET /api/Computers`). Mac/Linux attribution is therefore at risk; measure in
  phase 0.

### Read-only MCP cross-check (2026-12-28)

Small samples, `limit: 1` per query. Only the field shapes below are retained.
The tools return a projection of Managed Backup, not the REST v2 wire contract.

| Query | Observed shape | Consequence |
|---|---|---|
| `get_companies`, `get_users` | `total` plus `companies[]` or `users[]`; `id`, user `company.id` | Test immutable attribution independently of the v2 name-only variant. Do not paginate the v2 list as if it were MCP |
| `get_computers` with `appIds: ["rmm"]` | `total`, `computers[]`, `id`, braced upper-case `hid`, `company.id`, `userAccount.id`, `apps[]` with RMM only | Distinct computer id vs HID. Company resolution can succeed without a Backup installation |
| Same with `appIds: ["backup"]` | Lower-case unbraced HID, `rmm` and `backup` app entries, optional `backupLicense` | An app is not a paid seat; license facts belong to marketplace. Verify a REST signal before enabling the Backup link |
| Same with Apple/Linux filter | Apple row; host and RMM online, Backup app offline | Test per-app status, not just device state. This is not proof of v2 non-Windows coverage or Linux support |

Add an RF09 projection-only input (`apps[].applicationId`, `apps[].online`)
alongside the documented wire cases. Use H01 RMM-only, H02 dual-app and H17
dual-app with Backup offline. Missing installation evidence, empty apps and a
failed fetch are separate inputs. Confirm presence separately from reachability;
the local link is to a console, not an attempted session. Never infer a live
RMM Agent API envelope, auth scheme or alert vocabulary from these results.

### Backup API surface we deliberately do not use (phase 1)

`GET /api/Licenses`, `POST /api/Licenses/{Grant|Release|Revoke}`,
`GET /api/Billing` + `PUT /api/Billing[/Details]`, `GET /api/Monitoring[/{userId}]`,
`/api/Computers/{hid}/Plans*`, `/api/Packages`, `/api/Users`, `/api/Administrators`,
`/api/Destinations`, `/api/Accounts`, `/api/Builds`.
The Marketplace plan evaluates license, package, user and billing reads.
License mutations and backup operations are outside both plans.

### Rate limits and cadence

No numerical quota published on either host. Vendor best-practice docs say poll
RMM alerts every **10 minutes** and other statistics every **60 minutes**. The
customer's own ConnectWise/HaloPSA/Autotask integrations and their scripts share
the same account budget.

### Webhooks

None for RMM. "Push notifications" in the product docs means the MSP360 mobile
app, not an external URL. Group polled alerts by company, device and
condition. Individual `alertId` values are evidence, not ticket identities.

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

- `GET /api/Licenses` returns per-license rows (`ID`, `LicenseType`, `IsTaken`,
  `IsTrial`, `ComputerName`, `UserID`, expiration, transaction) — a *list*, not
  a balance. Aggregating it gives counts but not a period consumption curve.
- `GET /api/Billing` gives `CurrentSpaceUsed` (updated daily), `AverageSpaceUsed`
  for the month, `TotalRestore`, and per-user `StatisticBilling` rows with
  `CompanyName`, `AverageSpace`, plan/storage/restore/total cost.
- Confirm entitlement type, currency, period and cost authority separately.
  No minimum or price follows from these API fields.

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

Existing edition and authorization boundaries:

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
  An EE build does not establish tenant entitlement.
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

## Upstream state check

Reviewed through `47d9d106b8`. Recheck these dependencies before implementation:

- **Settings layout (already on main).** `0cedeb07d9`/`ff5097a010` moved
  integration screens onto the shared layout, `c9f06913e6` restored provider
  marks, `7bf94cd233` added the "Reconnect required" provider state.
  `RmmIntegrationsSetup.tsx` is now `ProviderList`/`ProviderMark`/
  `ProviderState`/`SettingsSection` based. Consequences: the MSP360 settings
  component renders inside a provider row (no bare `h4`–`h6` headings — the
  `ui-settings-group` lint rule in `eslint-plugin-custom-rules/` fails them,
  and PR #5166 has since merged), and auth rejections must flow through the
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
- **Recheck at `47d9d106b8`:** #5164 merged. Marketplace transfer is selective
  (`packages/jobs/src/lib/migrations/marketplaceRecords.ts`). Absence from an
  exclusions list does not establish portability. Verify integration and
  company references separately after transfer; never assume the destination
  has credentials, enabled schedules or alert rules.
- **Capability keys** (`packages/core/src/lib/capability.ts`,
  `capabilityKeys.ts`) are a durable-entitlement concept distinct from release
  flags. Neither integration introduces a new entitlement key.

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | Resolve companies through Managed Backup; verify the normalized HID join before enabling inventory | The Agent API has no company directory. Backup credentials are required to resolve `CompanyModel.Id` |
| D2 | Sync every host of every mapped company (no device browser) | Company boundary ≙ MSP customer; matches Datto/Level/Action1; keeps core untouched |
| D3 | One emulator package, two wire shells, one port (4160) | The host assigns one port per emulator id and the e2e workflow pins the suite catalog; two packages would double CI plumbing for no test gain, and the app keeps two env overrides either way |
| D4 | Remote Access = provider deep links, not sessions | No launch API exists. Links reuse `remoteControlTypes`/`remoteControlUrl` and the operator template-link mechanism, so no core UI change |
| D5 | Alerts come from polled `summary/latest` through `reconcileConditionObservations` | No webhooks. Same shape as UniFi/Action1; no provider-emitted alert seam |
| D6 | Unmapped hosts are reported, never guessed | Ambiguous attribution risks writing an asset to the wrong client |
| D7 | Store the **normalized** `hid` as `externalDeviceId` | The join needs normalization anyway; normalizing once in the mapper keeps core's template renderer honest. Revisit if the console requires raw braces |
| D8 | Reuse `ee/` placement, `requiresEnterprise` and `ADVANCED_ASSETS` | Match existing RMM providers and enforce permissions separately |
| D9 | Limit Backup reads to company attribution and installation evidence | Backup monitoring and ticketing require separate fixtures and lifecycle rules |
| D10 | Plan 2 builds on the Marketplace provider contract (`'1.0'`), not on a bespoke MSP360 billing model | The core already owns checkpoints, evidence, pools, pricing policies, bindings and workflow triggers; an adapter is the only new code |

## Phase 0 checklist (needs a demo or live MSP360 tenant)

- [ ] Get a demo tenant with both RMM and Managed Backup enabled, plus an RMM
      API token and Backup API credentials.
- [ ] Capture real responses for `stat/host/latest`, `stat/summary/latest`,
      `stat/hdd/latest`, `stat/update/latest`, per-device host and software,
      `GET /api/Companies`, and `GET /api/Computers/{offset}/{count}`. Follow
      RF00 below; do not commit tenant responses.
- [ ] Confirm the fleet item envelope: is `hid` in `header`? Is `ownerId`
      constant? Is item `time` UTC?
- [ ] Confirm which auth header each host accepts (`Token` vs `Bearer`).
- [ ] Record observed `computerState` values and their console meaning.
- [ ] Record the alert `type`/`state` vocabulary; watch what happens to an
      alert on recovery (removed from the array, or state change).
- [ ] Confirm whether the Backup computers listing is Windows-only; count the
      Mac/Linux hosts that would go Unmapped.
- [ ] Confirm whether the Backup computer record carries a company **id**.
- [ ] Check documented page limits and available rate-limit headers per host.
- [ ] Get the real console URL formats and test them logged-out in a fresh
      browser profile.
- [ ] Check whether a braces-stripped `hid` still works in a console URL
      (informs D7).
- [ ] Ask the vendor: is RMM API v1 versioned/supported long-term, and is v3 of
      the Backup API GA yet?

## Fixture ledger

These are inputs to build, not existing files. RF00 is a manual review.
RF01–RF12 are synthetic. Use `packages/emulators/msp360/tests/` for wire
assertions and `ee/server/src/__tests__/integration/msp360Emulator*.integration.test.ts`
for client and migrated-DB tests. Keep provider mapping unit tests alongside
the mapper; use the existing settings/asset component suites for UI variants.

### RF00 — evidence intake (T019)

For each phase-0 question record source (spec path, direct API or MCP tool),
version/date, request shape, field path, type/nullability, units, observed
result, reviewer and remaining unknown. A transformed MCP result can establish
an example but not raw HTTP headers, pagination or scale. If no read access,
mark blocked rather than guessed. Never request production mutations or force
rate limits. Reproduce limits and failures with the emulator.

Replace identifiers consistently across files. Generate synthetic names,
addresses, IP/MAC, serials, software, timestamps, alert text and paths. Drop
credentials, URLs, headers, user data and opaque blobs. Review a schema-only
diff before promoting synthetic examples; retain no raw response in git, CI
artifacts, logs or the scratchpad. Mark each assumption in protocol parity.

### RF01 — shared factory and reset (T001, T004, T016, T020)

Fix `now=2026-12-01T00:00:00Z` and a deterministic id generator. A/B/C/D
denote company UUIDs `00000000-0000-4000-8000-00000000000{1,2,3,4}` respectively
(substitute one final digit), with unique names `Fixture A` through `Fixture D`.
Use distinct UUID series for users, clients, devices, connections and tenants.
The emulator seeds vendor rows only; the DB harness creates the mappings.

| Cohort | Backup join | Alga seed | Expected initial writes |
|---|---|---|---|
| H01–H10 (8 Windows desktops, 2 servers) | A | mapped, enabled | 10 assets |
| H11–H18 (6 Windows, 2 Mac) | B | mapped, enabled | 8 assets |
| H19–H21 (Windows) | C | discovered, not mapped | 0, report 3 |
| H22–H23 (Windows) | D | mapped, sync disabled | 0, skip 2 |
| H24–H25 (Mac, Linux) | no Backup row | none | 0, report 2 |

Oracle: 25 unique hosts, 23 joined, 18 ingested, 7 excluded. A second
tenant reuses the external ids with different internal clients. Reset clears
control overrides, call journal, clock, throttle, sessions and faults, not
another test's tenant. Respawning the host regenerates identical external ids.
Marketplace imports this factory without changing the default RMM seed.

### Required variants and oracles

| ID / tests | Setup and operation | Expected observation |
|---|---|---|
| RF02 / T001, T002, T014, T021 | Valid and invalid RMM bearer; Backup login success, malformed token, rejected password, Token and Bearer modes separately. Revoke on computer page two; then reject the replay. Rotate credentials while an older successful test is pending. | No login on save. Only both current probes activate. One re-login, same offset, then stop. No stale activation, fallback to a different tenant, secret or raw response in diagnostics. |
| RF03 / T001, T005, T020 | Five-host fleet pages, Backup pages of five (last three); exact multiple without total needs an empty terminal page. Also empty first page, repeated page, changed total, malformed final row, timeout, oversize body, redirect and duplicate normalized host across pages. | Check actual query vs path offsets. Complete empty inventory does not delete. Other invalid walks terminate boundedly before asset writes, including failure of the final required walk. |
| RF04 / T003–T005, T020 | H01 `header.hid` upper-case/braced, Backup lower-case; separate `data[0]` and flat variants. Missing or conflicting ids, two companies sharing a name, same host in two companies, vendor rename then removal, Windows-only mode. | Join once or refuse ambiguity. Preserve mapping on rename. Windows-only on fresh seed removes H17–18 from attribution: 16 writes. Lock-time remap of A skips A only; B still commits 8. |
| RF05 / T004, T005, T022 | H01 synthetic serial, model, LAN, user, two drives, known 16 GiB RAM and 3 patches. H02 missing serial over existing manual value; invalid units/dates, unknown OS/state, empty disk detail. Keep host time fixed but alter one disk. | Assert typed snapshot and persisted fields, no raw payload, missing values do not erase manual data. Disk-only change invalidates hash. Auto-contact enabled with unique match vs disabled or ambiguous match. |
| RF06 / T007, T022 | New H01/H02, tied older H03/H04, budget 2, inline cap 1. Installed package, duplicate, upgraded version, deleted marker, valid empty list vs failed/partial fetch. Refresh H03 explicitly. | Null timestamps first, stable id tie-break. Advance only successful sync timestamps. Failure preserves known list and is retried; never treat transport failure as uninstall. Verify catalog/link counts and no duplicate software on replay. |
| RF07 / T006, T023 | Generate 1,000 mapped hosts, one disk each, pages of 100. Prime auth, disable optional enrichment; record calls by route. Test 429 with seconds, missing header, persistent 5xx, timeout; overlap refresh, sync and alerts on fake time. | 10 host + 10 disk + 10 computer pages (+1 terminal when needed) + 1 company list = 31–32 calls, no per-device enrichment. Verify clamps 5/120, bounded retries, shared budget per process and independent tenant counters. |
| RF08 / T008, T013–T015, T018, T021 | CE, unentitled EE, settings viewer/editor, asset-scoped technician, unrelated client, no execute permission, entitlement lost after enqueue. Render setup, denied actions and reconnect state; enable, repeat and disable schedule. | One schedule then none, no vendor calls for denied work. Deny cross-client refresh/launch. Localized presence-only fields, no token echo. Explicit Add new client uses existing create permission and cancel leaves mapping unchanged. |
| RF09 / T009, T010, T024 | Mapped asset with both verified templates, same asset without Backup installed, unknown template, missing device id, inactive integration, template-only link, encoded braces, unauthorized launch after menu opens. | Assert ordered types, labels, destination origin and encoded id; invalid entries omitted, zero API calls, no URL in logs; template-only and no-links states still work. |
| RF10 / T011, T012, T025 | See outage timeline below. Also unmap company mid-outage, disable last signal, manual ticket close during continuing failure, rule absent then enabled. | Assert transitions and held outage ids as well as ticket counts; nothing posts to MSP360. |
| RF11 / T016, T017, T026 | Register package, run `msp360-host-lifecycle.yaml` on isolated host, repeat after reset; run with the suite. Compare documented routes, pinned catalog, CI workspace and parity entry. | Same deterministic final state; no port collision, required controls discoverable, no dependency on marketplace fixtures. |
| RF12 / T021, T026 | Disconnect while a sync is queued, re-enable with a different provider account, rerun discovery. Repeat from a transferred tenant without local credentials. | Retained assets are not reassigned by name; stale jobs and old credentials are inert. Require explicit re-test and mapping review. |

### RF10 — outage timeline

Use one mapped host, a matching rule with auto-resolution enabled and
10-minute ticks within `maxEvidenceGapMs`. At t0 submit offline and pending
reboot together. Assert pending at 23:50, one offline trigger at 24:00, still
one at 24:10, reboot pending at 71:50 and its own trigger at 72:00. Interleave
two live alerts then one then none; assert one active-alert outage, not two.
Test critical, unknown and healthy SMART summaries separately. Resolve only on
fresh confirmed recovery; a new failure after recovery has a new outage id.

Repeat with a gap beyond the evidence limit, stale timestamp, equal-time
conflict, omitted host, nullable summary fields and failed final page. Check
`rmm_condition_states`, transition events, held ids and actual tickets. A gap
resets pending time; missing/failed scope must not close an open ticket.
Repeat with auto-resolution off to distinguish condition recovery from
ticket policy. Keep the mock and expected outcome independent of the mapper.

## Gotchas

- The Backup API's `GET /api/Companies` returns the **whole list** with no
  paging; a 5,000-company provider account returns a fat payload. Read it once
  per discovery or sync run, not per host.
- Offset paging on the Backup computers route is in the **path**
  (`/api/Computers/0/500`), so a naive query-string paginator silently fetches
  page 1 forever. Stop when a page returns fewer than `count` records **or**
  the accumulated count reaches the reported total.
- `stat/software/latest` and `stat/update/latest` are documented as slow;
  a fleet-wide call can time out on a large tenant. Prefer per-device in the
  rotation, and keep the fleet-wide call behind a setting.
- `HostInfo.totalPhysicalMemory` is a nullable string in the Agent schema.
  Confirm its units. Test missing, ambiguous and numeric variants without
  guessing a scale.
- `computerState` enum values are undocumented. Never map an unknown value to
  "online".
- Treat the Backup token as opaque. On a 401 mid-walk, re-login once and
  retry the failed offset, not the whole walk.
- Do not log the Backup password or the RMM bearer; both are single-factor
  credentials that grant whole-account read.
- The Remote Access button reserves a popup tab inside the click gesture, so
  `remoteControlUrl` must resolve from **local state only** (it already does
  for Action1) — an HTTP round-trip there risks a browser popup block.
- `PROVIDER_CONNECTION_ORDER` is a hint, not a gate; the adapter decides what
  exists. Do not add a core switch on the provider id in the button.
