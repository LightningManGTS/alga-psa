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

The [starter MSP360 emulator](../../../../packages/emulators/msp360/src/index.ts)
implements the initial RF01 fleet/company seed and wire probes for part of
RF02–RF04. Run from the repo root:
`npm run build -w @alga-psa/emulator-host`, then
`npm test -w @alga-psa/emulator-msp360`. This does not complete the RF
seeds, suite registration, or any of the phase 0 live checks.

The Enterprise client slice now covers the one-row Agent probe, the Backup
login and company directory through that emulator. Supply the Backup auth
mode explicitly: the emulator covers both modes, but neither establishes which
mode to use in production. The shared throttle covers both hosts when the
clients are built together. Connection activation, tenant client lifecycle,
inventory walks and persistence are not wired yet.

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

- `/AP/Help` serves the console application shell. The connected Managed
  Backup MCP exposes operational tools, not a Help reader (`resources/read`
  unavailable). Use the [public Help index](https://help.mspbackups.com/mbs-api-specification)
  for vendor guidance, the schemas for route names and RF00 for wire checks.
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
| Auth | `Authorization: Bearer <JWT>` (spec's only security scheme: `{"type":"http","scheme":"Bearer","bearerFormat":"JWT"}`, named "Access token") | `POST /api/Provider/Login` `{UserName, Password}` → object; [vendor example](https://help.mspbackups.com/mbs-api-specification/managed-backup-api/get-started-api) reads `access_token` |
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

### Fleet identity: unverified seed envelope

`HostInfoStatResult.items` is `HostInfo[]`, and `HostInfo` has **no `hid`**.
Use this synthetic envelope for the positive seed, not as API evidence:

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
- [Method m0703](https://help.mspbackups.com/mbs-api-specification/managed-backup-api/methods/get-apicomputers)
  excludes Linux and macOS. The [route reference](https://api.mspbackups.com/Help/Api/GET-api-Computers-offset-count)
  does not supply an example response. Simulate a Windows-only **list**;
  never use it to filter the RMM host walk.
- Compare [all computers vs RMM vs Backup](https://help.mspbackups.com/remote-management/manage-computers)
  separately. For each OS, match a known RMM HID to the company shown in
  the console. Check direct `host/latest`, the paged Backup list and a
  controlled `GET /api/Computers/{hid}`. Record identity, company key,
  agent/version, OS, hardware, disk, software and summary availability
  independently. A successful single-device read is not a scalable fleet
  strategy; confirm coverage and request budget before enabling it.
- [User computers](https://api.mspbackups.com/Help/Api/GET-api-Users-UserID-Computers)
  documents `DestinationId` and `ComputerName`, not the HID. `MonitoringModels`
  includes `ComputerHid` and `CompanyName` but describes plan runs, not
  current membership; it misses RMM-only devices. Neither is a safe fallback.

### Read-only MCP cross-check (2026-12-28)

Small samples, `limit: 1` per query. Only the field shapes below are retained.
The tools return a projection of Managed Backup, not the REST v2 wire contract.

| Query | Observed shape | Consequence |
|---|---|---|
| `get_companies`, `get_users` | `total` plus `companies[]` or `users[]`; `id`, user `company.id` | Test immutable attribution independently of the v2 name-only variant. Do not paginate the v2 list as if it were MCP |
| `get_computers` with `appIds: ["rmm"]` | `total`, `computers[]`, `id`, braced upper-case `hid`, `company.id`, `userAccount.id`, `apps[]` with RMM only | Distinct computer id vs HID. Company resolution can succeed without a Backup installation |
| Same with `appIds: ["backup"]` | Lower-case unbraced HID, `rmm` and `backup` app entries, optional `backupLicense` | An app is not a paid seat; license facts belong to marketplace. Verify a REST signal before enabling the Backup link |
| `get_computers` with `appIds: ["rmm"]`, `os: ["apple"]` | macOS, `hid`, `company.id`, RMM version; host and RMM online, Backup app offline | Verify per-app status, not just device state |
| Same with `os: ["linux"]` | Linux, `hid`, `company.id`, RMM version, RMM-only app list | Verify discovery without a Backup agent. Neither sample establishes the v2 REST company join |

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

No numerical quota published on either host. [Best practices m0810](https://help.mspbackups.com/mbs-api-specification/rmm-api/rmm-api-best-practices)
recommend fleet queries, alerts every **10 minutes** and other statistics
every **60 minutes**, even in the same summary. Use the shared scheduler,
not a new timer. `parseRmmPollState` defaults to 15 minutes and accepts 5–60;
`parseRmmDeviceSyncState` defaults to disabled, 60 minutes, range 15–1440.
MSP360 uses those shared defaults and bounds unchanged, like the other
providers; the vendor's 10/60-minute guidance is operator documentation, not
an enforced floor (RF07).

### Webhooks

None for RMM. "Push notifications" in the product docs means the MSP360 mobile
app, not an external URL. Group polled alerts by company, device and
condition. Individual `alertId` values are evidence, not ticket identities.

### Console URLs (confirmed 2026-12-30)

Opened against the live console on Windows, macOS and Linux computers:

- RMM: `https://mspbackups.com/AP/RMM/Computers/{hid}?sidepanel=rmm&tab=general`
- Backup: `https://mspbackups.com/AP/Backup/Computers/{hid}?sidepanel=backup&tab=backup-plans`

`{hid}` is the HID exactly as MSP360 published it (braces and case kept,
URL-encoded); Linux HIDs are bare lower-case GUIDs and work as published. On
macOS the console's tab selector falls back to **Backup storage** because
backup and restore plans are disabled there. The side panel opens at the
console's default size; no URL parameter sets it. A branded or white-label
console origin is not supported. Operator template links
(`asset_remote_access_links`) remain the self-service escape hatch.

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

### Upstream adapter boundaries

Compare the sibling plans with the shipped modules at `8beba6372b`:

| Precedent | Decision for MSP360 |
|---|---|
| [Action1 reuse map](../2026-12-04-action1-rmm-integration/PRD.md#reuse-map) and [module layout](../2026-12-04-action1-rmm-integration/PRD.md#module-layout) | Xcitium is the example, not an import. Each has its own settings component, actions, contracts, client, mapper, service, strategy, asset actions and alert fetcher. Use the same ownership boundary |
| [Tanium goals](../2026-04-06-tanium-rmm-integration/PRD.md#goals) | Share provider-neutral contracts and ingestion, not authentication. Level.io, Tanium and UniFi also use `integrations/rmm/sync/syncOrchestration.ts` for transport selection; the Action1-style strategy only needs tenant context and its own service |
| [Scheduled sync](../2026-08-13-rmm-scheduled-device-sync/PRD.md#goals) | Register the EE strategy in `rmmAlertPollingHandlers.ts`, keep the job and reconciler shared. Wrap execution in `runWithTenant` and check entitlement before vendor access |
| [NinjaOne inventory design](../2026-11-16-ninjaone-inventory-sync/design.md) | Keep long fleet work out of interactive requests and report partial inventory without blanking previous results |

`action1/service.ts` and `xcitium/service.ts` import shared asset ingestion
and software inventory. Datto's `softwareInventory.ts` re-exports the shared
module; use the shared path directly, not Datto's compatibility file.
`sharedAssetIngestionService.ts` handles signed-in users on create and update.
Do not copy Xcitium's separate owner-email fallback. Review imports across
settings, actions, workers, tests and CE stubs; reuse fixtures only through
shared test utilities or the MSP360 emulator.

Provider differences that matter:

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
(label = humanized id, monitor icon, order 1000). `console` and
`backup_console` were first planned that way; once the URLs were confirmed they
became known types (orders 70 and 80) with translated labels, plus the ordering
hint `msp360: ['console', 'backup_console']` in `PROVIDER_CONNECTION_ORDER`.

`packages/assets/src/lib/remoteAccessTemplate.ts` restricts template
placeholders to `{asset.name|asset_tag|serial_number|rmm_device_id|rmm_provider|rmm_organization_id}`,
`{client.name}` and `{field.<attr>}`, requires a literal https authority, and
rejects templates that render with a missing value. `rmm_device_id` is the
normalized `hid`, but the live console (2026-12-30) finds a computer only by the
HID as MSP360 published it, braces and case included. Provider links therefore
use the published HID recorded at sync. An operator template built on
`{asset.rmm_device_id}` opens Linux computers, whose HIDs are already bare
lower-case GUIDs, but not computers whose published HID has braces (F017).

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
  4120 yeastar, 4130 algapay, 4140 zoom-phone, 4150 salesbuildr, 4160 avalara.
  **MSP360 takes 4170.**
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
- **Recheck of #5142 at head `8fba72b7fa` (still open).** It now removes
  `canExecuteCommands` and gates every provider through
  `resolveDevice(…, true)`; adds `authorizeRmmMappingUpdate` (both clients,
  every moving asset, refusals as not-found) and makes
  `moveRmmOrganizationAssets` require `authorizedAssetIds`; and adds an
  `execution` actor to `RmmDeviceSyncInput`. `updateMsp360Mapping` already
  enforces the same checks with main's primitives. When #5142 merges: drop
  MSP360's line from `canExecuteCommands` (textual conflict; the PR's universal
  gate replaces it), swap the inline checks for `authorizeRmmMappingUpdate` and
  pass its ids to the move (tsc forces this), and keep the strategy's narrower
  input type (it never provisions clients, so it needs no actor). The locale
  files only collide textually.
- **Backup agent link vs #5142 (branch `feature/msp360-backup-asset-link`).**
  #5142 rewrites `resolveDevice` into `loadRmmDeviceAsset` +
  `resolveDevice(user, tenant, assetId, requireExecution)`, changes
  `isRmmAssetAccessible` / `loadAuthorizedManagedAsset` to take `knex` first, and
  rewrites the remote-control bodies in `assetRmmActions.ts`. The backup path
  therefore lives in a new file (`assetBackupRemoteAccessActions.ts`) that
  delegates RMM-linked assets to those actions, so it inherits #5142's gates. It
  uses only primitives #5142 leaves alone (`createAssetReadContext`,
  `isAssetActionAllowed`, `getApiKeyUserOverride`, `requireAssetPermission`,
  `isOperationClosed`, `resolveRmmAssetDeviceActions`). It mirrors #5142's
  semantics: one transaction for the record and `rmm:execute_command` checks,
  and update narrowing answered as not found. #5142's asset page closes only
  `rmm_command` / `rmm_refresh` per asset, never `remote_access`. The other
  touched files are not in #5142: `RemoteAccessButton.tsx`,
  `MspAssetCrossFeatureProvider.tsx`, `asset.interfaces.ts` and
  `shared/rmm/sharedAssetIngestionService.ts`.
- **Recheck at `47d9d106b8`:** #5164 merged. Marketplace transfer is selective
  (`packages/jobs/src/lib/migrations/marketplaceRecords.ts`). Absence from an
  exclusions list does not establish portability. Verify integration and
  company references separately after transfer; never assume the destination
  has credentials, enabled schedules or alert rules.
- **Capability keys** (`packages/core/src/lib/capability.ts`,
  `capabilityKeys.ts`) are a durable-entitlement concept distinct from release
  flags. Neither integration introduces a new entitlement key.
- **Main merge, 2027-01-02.** Main was merged into
  `feature/msp360-emulator-connector` and forward into this branch,
  `feature/msp360-backup-asset-link` and `feature/msp360-auto-mapping`. Main's
  settings lint now requires a `kind` on every DataTable column and named
  spacing steps (`toolbar`, `field`, `label`, `fact`, `help`) inside
  `SettingsSection` trees. `Msp360IntegrationSettings.tsx` therefore gives
  each column a kind (`name`, `control`, `status`, `date`, `text`,
  `longText`) and a `keep` priority, as the Action1 card does, instead of
  hand-written `minWidth`, and uses `mr-toolbar`/`gap-toolbar` for icon gaps.
  No RMM locale string failed the new sentence-case check, and the helper
  reuse audit after the merge found nothing else on the RMM branches to
  replace with a main helper.
- **PR #5365 — strong-key asset matching (head `e7360cda2c`).** Merged
  into this branch ahead of main; it landed on main unchanged as
  `e3fa8fd4ab`, and the branch now merges main through the connector branch.
  Its plan keeps unattended RMM sync off `@alga-psa/assets` and its MAC and
  hostname resolvers. A device with no identity mapping attaches only to one
  eligible asset in the mapped client with the same serial or physical tag.
  MSP360 needs no call-site change: it already passes `resolvedClientId` and
  `integrationId`, and the mapper sends the serial and never an asset tag.
  The pipeline now takes `rmm_integrations FOR UPDATE` after MSP360's
  company-mapping row lock. No MSP360 or generic RMM action takes those locks
  in the reverse order. MSP360 identity reads now skip tombstoned mappings
  (`deleted_at`), matching the pipeline, so the incremental skip and the
  console links never act on an unlinked computer.
- **Backup branch on #5365.** The Backup-only fallback no longer uses
  `assetMatchResolver` (MAC and tenant-wide keys, outside the client
  boundary). `shared/rmm/backupAssetMatcher.ts` keeps the host-name fallback
  Backup-only computers need, because the Backup listing has no serial, but
  filters by the mapped client in SQL. An attach is link-only and recorded
  as `backupMatch` on the mapping; the pipeline releases it on an RMM report
  or a deleted lifecycle, and `linkMsp360Backup` keeps one `backup_*` holder
  per HID. Existing `resolverMatch: true` mappings need
  `(metadata - 'resolverMatch') || '{"backupMatch":"hostname"}'` on any
  environment that ran the earlier branch.

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | Resolve companies through Managed Backup; verify the normalized HID join before enabling inventory | The Agent API has no company directory. Backup credentials are required to resolve `CompanyModel.Id` |
| D2 | Sync every host of every mapped company (no device browser) | Company boundary ≙ MSP customer; matches Datto/Level/Action1; keeps core untouched |
| D3 | One emulator package, two wire shells, one port (4170) | The host assigns one port per emulator id and the e2e workflow pins the suite catalog; two packages would double CI plumbing for no test gain, and the app keeps two env overrides either way |
| D4 | Remote Access = provider deep links, not sessions | No launch API exists. Links reuse `remoteControlTypes`/`remoteControlUrl` and the operator template-link mechanism, so no core UI change |
| D5 | Alerts come from polled `summary/latest` through `reconcileConditionObservations` | No webhooks. Same shape as UniFi/Action1; no provider-emitted alert seam |
| D6 | Unmapped hosts are reported, never guessed | Ambiguous attribution risks writing an asset to the wrong client |
| D7 | Store the **normalized** `hid` as `externalDeviceId` | The join needs normalization anyway; normalizing once in the mapper keeps core's template renderer honest. Revisit if the console requires raw braces |
| D8 | Reuse `ee/` placement, `requiresEnterprise` and `ADVANCED_ASSETS` | Match existing RMM providers and enforce permissions separately |
| D9 | Limit Backup reads to company attribution and installation evidence | Backup monitoring and ticketing require separate fixtures and lifecycle rules |
| D10 | Plan 2 builds on the Marketplace provider contract (`'1.0'`), not on a bespoke MSP360 billing model | The core already owns checkpoints, evidence, pools, pricing policies, bindings and workflow triggers; an adapter is the only new code |
| D11 | One shared MSP360 connection for every MSP360 integration, listed in `connectionConsumers.ts`; each integration is turned on separately and sees only the credentials it uses | One MSP360 account serves RMM, Marketplace and any later Backup integration. A registry entry (APIs used, tier, on/off check) lets the next one join without changing the connection code or the existing pages |
| D12 | A credential change keeps every integration's on/off state and makes RMM fail fast until re-tested; Disconnect removes the shared credentials only when every other MSP360 integration is off | Rotating from one page must not silently re-enable or break another; removing credentials in use elsewhere would stop that integration without its admin knowing |
| D13 | The shared form and actions take the integration as input and do not fix a page layout | Upstream documents no Marketplace provider setup layout. The pieces are ready for whichever page is chosen, and the same applies to a later Backup page |
| D14 | The RMM branch ships F004–F016, F018–F029. Open: F001–F003 (live tenant; the 2026-12-29 read-only checks answered only part of F001 and F002, and the 2026-12-30 console checks answered F003's URL formats but not the state vocabulary), F017 (operator template links: `{asset.rmm_device_id}` is the normalized HID, while the console needs the HID as published, so HIDs published with braces do not open from a template) | Status is measured against the code and the passing unit and emulator tests, not the plan. Each open item is blocked on live-tenant evidence or a template placeholder for the published HID |
| D15 | The Backup agent link (F030) lives on its own branch on top of the RMM branch: `backup_*` columns, written by the Backup leg after the shared pipeline matches, and a Remote Access wrapper for backup-only assets | It needs the only core changes in the MSP360 work (a migration, an opt-out of the `rmm_*` writes, the Remote Access gate and wrapper). If it is declined, the RMM branch still links Backup-only computers as `rmm_provider = msp360` assets |

## Phase 0 checklist (needs a demo or live MSP360 tenant)

Read-only checks on 2026-12-29 against one live account answered the ticked
items; [PROTOCOL_PARITY.md](../../../../packages/emulators/PROTOCOL_PARITY.md#msp360)
records the shapes. No tenant response was stored.

- [ ] Get a demo tenant with both RMM and Managed Backup enabled, plus an RMM
      API token and Backup API credentials.
- [ ] Capture real responses for `stat/host/latest`, `stat/summary/latest`,
      `stat/hdd/latest`, `stat/update/latest`, per-device host and software,
      `GET /api/Companies`, and `GET /api/Computers/{offset}/{count}`. Follow
      RF00 below; do not commit tenant responses.
- [ ] Confirm the fleet item envelope: is `hid` in `header`? Is `ownerId`
      constant? Is item `time` UTC? (`header.hid` confirmed; the rest open.)
- [x] Confirm which auth header each host accepts (`Token` vs `Bearer`).
      Backup accepts `Bearer` and refuses `Token`; the Agent API takes `Bearer`.
- [ ] Record observed `computerState` values and their console meaning.
- [ ] Record the alert `type`/`state` vocabulary; watch what happens to an
      alert on recovery (removed from the array, or state change).
- [ ] Verify Windows, macOS and Linux discovery and fields separately from
      company membership. Include RMM-only and offline endpoints. (The Backup
      listing covers every platform; per-platform fields are open.)
- [x] Confirm whether the Backup computer record carries a company **id**.
      It carries `CompanyId`, `null` for an unassigned computer.
- [ ] Check documented page limits and available rate-limit headers per host.
      (Agent `pageSize` up to 200 is honoured, and only `orderBy=hid` gives a
      stable fleet order; rate-limit headers are open.)
- [ ] Get the real console URL formats and test them logged-out in a fresh
      browser profile.
- [ ] Check whether a braces-stripped `hid` still works in a console URL
      (informs D7).
- [ ] Ask the vendor: is RMM API v1 versioned/supported long-term, and is v3 of
      the Backup API GA yet?

## Seed ledger

These are inputs to build, not existing files. RF00 is a manual review.
RF01–RF12 are synthetic. The emulator's vendor data lives in
`packages/emulators/msp360/src/seed.ts`, matching how the other emulators
seed their cores, and this plan calls it the **seed**.
Use `packages/emulators/msp360/tests/` for wire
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
| H11–H16 (Windows) | B | mapped, enabled | 6 assets |
| H17 macOS dual-app, H18 Linux RMM-only | B via verified identity fixture only | mapped, enabled | 2 with evidence, 0 with list alone |
| H19–H21 (Windows) | C | discovered, not mapped | 0, report 3 |
| H22–H23 (Windows) | D | mapped, sync disabled | 0, skip 2 |
| H24–H25 (Mac, Linux) | no Backup row | none | 0, report 2 |

Both cases discover 25 hosts (21 Windows, 2 macOS, 2 Linux). With the
Windows-only list alone, 21 join and 16 become assets. Report four unresolved
HIDs and three unmapped company members; skip two disabled. The list's fifth
page has one row at page size five. In the positive resolver seed supply
separate verified membership for H17 and H18 without changing the list:
23 join, 18 become assets, 7 excluded. H24 and H25 remain report-only.
Refresh H17 and H18; compare OS, model, CPU, RAM, disks, available software
and agent status, including absent Windows-specific fields. Repeat with
an unauthorized viewer, missing identity and conflicting company evidence.
The synthetic join is a required test, not proof of REST coverage.

A second tenant reuses the external ids with different internal clients. Reset clears
control overrides, call journal, clock, throttle, sessions and faults, not
another test's tenant. Respawning the host regenerates identical external ids.
Marketplace imports this factory without changing the default RMM seed.

### Required variants and oracles

| ID / tests | Setup and operation | Expected observation |
|---|---|---|
| RF02 / T001, T002, T014, T021 | Valid and invalid RMM bearer; Backup login success, malformed token, rejected password, Token and Bearer modes separately. Revoke on computer page two; then reject the replay. Rotate credentials while an older successful test is pending. | No login on save. Only both current probes activate. One re-login, same offset, then stop. No stale activation, fallback to a different tenant, secret or raw response in diagnostics. |
| RF03 / T001, T005, T020 | Five-host fleet pages, Backup pages of five; exact multiple without total needs an empty terminal page. Also empty first page, repeated page, changed total, malformed final row, timeout, oversize body, redirect and duplicate normalized host across pages. | Check actual query vs path offsets. Complete empty inventory does not delete. Other invalid walks terminate boundedly before asset writes, including failure of the final required walk. |
| RF04 / T003–T005, T020 | H01 `header.hid` upper-case/braced, Backup lower-case; separate `data[0]` and flat variants. Missing or conflicting ids, two companies sharing a name, same host in two companies, vendor rename then removal, mixed-platform membership variant. | Join once or refuse ambiguity. Preserve mapping on rename. Lock-time remap of A skips A only; B commits 6 with list alone and 8 with verified H17/H18 membership. |
| RF05 / T004, T005, T022 | H01 synthetic serial, model, LAN, user, two drives, known 16 GiB RAM and 3 patches. H02 missing serial over existing manual value; invalid units/dates, unknown OS/state, empty disk detail. Keep host time fixed but alter one disk. | Assert typed snapshot and persisted fields, no raw payload, missing values do not erase manual data. Disk-only change invalidates hash. Auto-contact enabled with unique match vs disabled or ambiguous match. |
| RF06 / T007, T022 | New H01/H02, tied older H03/H04, write budget 2, inline cap 1. Split one HID across fleet pages. Include duplicate, upgrade, deleted marker, explicit empty vs omitted, failed final page and Winget/Homebrew `availableVersion`. Refresh H03 explicitly. | One paged software walk, no scheduled per-device calls. Null timestamps first, stable id tie-break. Failure preserves lists and timestamps. No duplicate links, no OS patch inflation. Only explicit refresh targets H03. |
| RF07 / T006, T023 | Generate 1,000 mapped hosts, one disk each, pages of 100. Prime auth, disable optional enrichment; record calls by route. Test 429 with seconds, missing header, persistent 5xx, timeout; overlap refresh, sync and alerts on fake time. | 10 host + 10 disk + 10 computer pages (+1 terminal when needed) + 1 company list = 31–32 calls, no per-device enrichment. Verify clamps 5/120, bounded retries, shared budget per process and independent tenant counters. |
| RF08 / T008, T013–T015, T018, T021 | CE, unentitled EE, settings viewer/editor, asset-scoped technician, unrelated client, no execute permission, entitlement lost after enqueue. Render setup, denied actions and reconnect state; enable, repeat and disable schedule. | One schedule then none, no vendor calls for denied work. Deny cross-client refresh/launch. Localized presence-only fields, no token echo. Explicit Add new client uses existing create permission and cancel leaves mapping unchanged. |
| RF09 / T009, T010, T024 | Mapped asset with both verified templates, same asset without Backup installed, unknown template, missing device id, inactive integration, template-only link, encoded braces, unauthorized launch after menu opens. | Assert ordered types, labels, destination origin and encoded id; invalid entries omitted, zero API calls, no URL in logs; template-only and no-links states still work. |
| RF10 / T011, T012, T025 | See outage timeline below. Also unmap company mid-outage, disable last signal, manual ticket close during continuing failure, rule absent then enabled. | Assert transitions and held outage ids as well as ticket counts; nothing posts to MSP360. |
| RF11 / T016, T017, T026 | Register package, run `msp360-host-lifecycle.yaml` on isolated host, repeat after reset; run with the suite. Compare documented routes, pinned catalog, CI workspace and parity entry. | Same deterministic final state; no port collision, required controls discoverable, no dependency on marketplace fixtures. |
| RF12 / T021, T026 | Disconnect while a sync is queued, re-enable with a different provider account, rerun discovery. Repeat from a transferred tenant without local credentials. | Retained assets are not reassigned by name; stale jobs and old credentials are inert. Require explicit re-test and mapping review. |

RF07 cadence variant: request five-minute alerts and 15-minute inventory.
Over `[00:00, 01:00)` expect the shared scheduler to honor both exactly as it
does for other providers (twelve summary walks, four scheduled inventory walks
when enabled), with the per-tenant throttle bounding the request rate. Keep
non-alert values and source timestamps fixed across those summaries, inject
one new alert at 00:10 and confirm one transition rather than one per poll,
and that non-alert evidence turns `uncertain` once the sample is older than
its freshness window. Verify another provider's schedule is unchanged.

### RF10 — outage timeline

Use one mapped host, a matching rule with auto-resolution enabled, 15-minute
alert ticks (the shared default) and hourly non-alert samples. At t0 one poll
reports offline and pending reboot; each signal is reconciled in its own pass.
Inspect pending state at 23:45, one offline trigger at 24:00, still one at
24:15, reboot pending at 71:45 and its own trigger at 72:00. Interleave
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
- Fleet software and update walks can time out. Bound each walk and retain
  the last complete result. Do not silently substitute N per-device queries.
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
