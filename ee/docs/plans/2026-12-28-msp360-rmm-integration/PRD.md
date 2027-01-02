# MSP360 RMM Integration (Enterprise)

- **Date:** 2026-12-28
- **Status:** Planned. Vendor facts verified against MSP360's two published API
  specifications (snapshots in [`evidence/`](./evidence/)) and limited
  read-only MCP projections. Direct REST behavior still needs phase 0.
- **Provider id:** `msp360`
- **Depends on:** nothing new. Reuses the shared RMM plumbing that Action1,
  Xcitium, Datto, Level.io and UniFi already sit on, and the remote connection
  type registry from PR #4409.
- **Interacts with (upstream state at plan date):** main already carries the
  shared settings layout (provider list with provider marks and a "Reconnect
  required" state — commits `0cedeb07d9`…`7bf94cd233`); merged PR #5166 widens the
  settings lint guard, open PR #5142 hardens RMM action authorization and
  entitlement, and merged PR #5164 adds selective marketplace tenant export
  (relevant to the follow-up plan). This plan is written against all three —
  see "Edition and gating", the registration checklist, and
  [`SCRATCHPAD.md`](./SCRATCHPAD.md) § "Upstream state check".
- **Follow-up:** MSP360 Marketplace Licensing and Data Usage Sync
  (`2026-12-28-msp360-marketplace-licensing`) uses the Marketplace & Subscription Core.

## Summary

Add MSP360 (admin portal mspbackups.com) as an Enterprise RMM
provider: connect with credentials, discover MSP360 companies and map them to
Alga clients, sync endpoints as assets on the shared schedule, pull installed
software, offer console deep links in the Remote Access dropdown, and open
condition-derived alert tickets from polled alert state.

MSP360 is not one API. It is a **read-only RMM Agent API** on
`api.rmm.mspbackups.com` and a **read/write Managed Backup API** on
`api.mspbackups.com`. The Agent API has **no companies endpoint**. Use the
Managed Backup company directory for client mapping and verify that both
APIs expose the same hardware identifier before enabling asset sync.
One emulator package serves both APIs with separate authentication rules.

Provider-specific runtime code belongs under `ee/`. Limit core changes to
the provider registrations (adapter, alert fetcher, device-sync strategy and
emulator) and remote-connection ordering. Shared lifecycle, scheduler and
settings code is not modified; MSP360 alert defaults and settings mirror the
other RMM providers and live in the adapter.

## Problem

MSPs running MSP360 for backup and RMM have no way to see those endpoints in
Alga, keep asset data current, or jump from an Alga asset to the right MSP360
console screen. MSP360's own PSA connectors target ConnectWise PSA, HaloPSA,
Autotask and SyncroMSP; none of them is Alga. An MSP that adopts Alga today
either re-keys its asset inventory or runs a side script.

## Goals

- An MSP admin connects MSP360 with RMM API credentials plus Backup API
  credentials, tests the connection, and sees the integration go active.
- MSP360 companies are discovered and mapped to Alga clients explicitly,
  including **Add new client** from the picker.
- Discover **Windows, macOS and Linux** RMM endpoints, including RMM-only
  hosts. Endpoints with verified client mappings become assets and stay
  current through the shared scheduled device sync.
- Installed software is ingested into the shared software inventory without
  exhausting MSP360's polling budget.
- A technician opening **Remote Access** on an MSP360 asset gets working links:
  the MSP360 RMM page for that device, and the Managed Backup page when the
  device is also a backup agent.
- Offline, reboot-pending and active-alert conditions open and auto-resolve
  tickets through the shared alert reconciliation pipeline.

## Non-goals

- **Backup visibility.** Backup plans, job history, storage usage and
  failed-backup tickets are out of scope; they are waiting on upstream fixtures
  for backup handling. This plan reads the Backup API only for company
  resolution and for knowing whether a device is a backup agent.
- **Launching MSP360 Connect.** No public session-launch endpoint exists.
  Remote Access is links into the MSP360 console, not an embedded session.
- Writing anything back to MSP360 (renaming hosts, moving a host between
  companies, granting or releasing licenses, starting or stopping plans).
  The follow-up marketplace adapter is also read-only.
- Running scripts, patch deployment, or any device action. The Agent API is
  read-only.
- A licensing or usage data model. See the follow-up plan.
- An MSP360 MCP integration. MSP360 hosts an OAuth MCP server for Managed
  Backup; riding it is a separate card.
- A Community Edition implementation. CE gets stubs only, as for Action1 and
  Xcitium.
- Supporting more than one MSP360 provider account per Alga tenant.

## Users and primary flows

### MSP admin

1. Integrations → RMM → MSP360.
2. Enter the RMM API token, the Backup API username and password; save.
3. **Test connection**. Success marks the integration active.
4. **Discover companies**. Map each to an existing client, or use **Add new
   client** (pre-filled with the company name).
5. Run a device sync, then enable the shared device-sync schedule.

### Technician

1. Open an asset synced from MSP360 (or a ticket linked to it).
2. Remote Access → **MSP360 RMM console** (and **MSP360 Backup console** where
   present). Each opens a new tab on the right MSP360 screen.
3. Refresh the asset on demand to pull the latest inventory and software.

## What MSP360 exposes

Sources: the two machine-readable API documents MSP360 serves publicly
(`https://api.rmm.mspbackups.com/swagger/docs/v1/agent` and
`https://api.mspbackups.com/help/v2/swagger`, both snapshotted in
[`evidence/`](./evidence/)) and the [vendor documentation](https://help.mspbackups.com/).
The [MCP cross-check](./SCRATCHPAD.md#read-only-mcp-cross-check-2026-12-28)
describes a separate projection, not the REST response schema.

| Area | What exists | Caveats |
|---|---|---|
| RMM auth | `GET` anything with `Authorization: Bearer <JWT>`; tokens are minted in the console under Settings → General → RMM API tokens | No OAuth flow, no scopes, no refresh endpoint in the spec. Token lifetime unpublished. Unavailable on MSP360 RMM Community Edition |
| RMM endpoints | 14 fleet `GET /api/v1/computers/stat/<kind>/latest` and 14 per-device `GET /api/v1/computers/{hid}/stat/<kind>/latest`; kinds: `host`, `summary`, `software`, `update`, `hdd`, `hddsmart`, `hardware`, `antivirus`, `eventtotal`, `hyperv`, `memory`, `printer`, `runtime`, `service` | **Read-only.** The additional per-device `eventtotal` route is not an inventory delta feed |
| RMM paging | `pageNumber` / `pageSize` in; `{ items, total, pageNumber, pageSize }` out | Max `pageSize` unpublished. Live: up to 200 is honoured and a larger one is served 50 rows; the default order changes between requests, while `orderBy=hid` is stable |
| Fleet item shape | `HostInfoStatResult.items` is documented as `HostInfo[]` with no `hid` | Live: rows carry `header.hid` with the statistics in `data[]`. Verify the identity field on every required fleet route before use |
| Device fields | `host/latest` → `computerName`, `osName`, `osType`, `osShort`, `productType`, `systemType`, `serialNumber`, `model`, `manufactured`, `userName`, `userDomainName`, `domainName`, `network.{ip4Address,macAddress}`, `lastBoot`, `systemUptime`, `lastLogin`, `totalPhysicalMemory`, `cpuName`, `gpuName`, `vm`, `location`, `wakeOnLanInfos`, `computerState`, `updatesInfo` | `computerState` is an undocumented enum `0..3`. `location` is geo-IP, not a site name. No agent-install-status field |
| Software | `software/latest`, per fleet or per `hid` | Vendor notes it "may take some time to complete" |
| Patch state | `HostInfo.updatesInfo.availableUpdatesCount` for count; `update/latest` returns individual `UpdateInfo` rows | Windows update centric; third-party updates appear as `availableVersion` on software rows |
| Alerts | Polled inside `summary/latest`: `alerts[]` with `alertId`, `type`, `state`, `title`, `message`, `data`, `beginUtcTime`, `endUtcTime`, `isLiveAlert`, `isNewAlert`, `postAction`, plus `pendingReboot`, `cpu`, `ram`, `hdd`, `antivirus`, `smart`, `temperature` | **No webhooks and no push to external URLs.** Vendor guidance: poll alerts every 10 min, other stats every 60 min. `type`/`state` vocabularies unpublished |
| Companies (Backup API) | `GET /api/Companies` → `CompanyModel { Id (uuid), Name, StorageLimit, LicenseSettings, DefaultLicense, AllowedLicenses }` | The only source of a stable company id. Not in the RMM API |
| Computer→company (Backup API) | `GET /api/Computers/{offset}/{count}` → object; path paging, no documented row schema | Live: `{ Computers, Count }` listing every computer on every platform with `ComputerHID`, `CompanyId` and `CompanyName` (both `null` when unassigned). Vendor Help still documents a Windows-only listing |
| Backup auth | `POST /api/Provider/Login` `{UserName, Password}` → object | The [vendor example](https://help.mspbackups.com/mbs-api-specification/managed-backup-api/get-started-api) reads `access_token` and uses `Authorization: Bearer`. Swagger declares `Token`. Live: `Bearer` accepted, `Token` refused. Never send both |
| Rate limits | None published on either host | Treat the vendor's polling guidance as the de-facto budget |
| Regions | Single host pair (`api.rmm.mspbackups.com`, `api.mspbackups.com`) | No regional selection |

## Reuse map

The [Action1 plan](../2026-12-04-action1-rmm-integration/PRD.md#reuse-map)
names Xcitium as a precedent, but Action1 implements its own settings, actions
and HTTP client. Follow that distinction here: **import shared Alga modules,
not another vendor's adapter**. The [Tanium plan](../2026-04-06-tanium-rmm-integration/PRD.md#goals)
explains why transport and authentication stay separate from shared ingestion.

| Piece | Shared Alga code or contract to use directly | Owned by MSP360 |
|---|---|---|
| Settings and actions | Shared settings layout, `withAuth`, tier and permission helpers, tenant DB and secret store | `Msp360IntegrationSettings.tsx` and `msp360Actions.ts`: advisory-locked save, two credential sets, dual probe, disconnect and reconnect |
| HTTP clients | Tenant secret references and deployment configuration conventions | `rmmApiClient.ts` and `backupApiClient.ts`: distinct origins, schemas and auth; share one tenant throttle, redirect policy, limits and error sanitization within MSP360 |
| Company mapping | `rmm_organization_mappings`, `RmmOrganizationClientChangeDialog`, `QuickAddClient`, `moveRmmOrganizationAssets` | `companyResolution.ts` and `service.ts`: discover Backup companies, join normalized HID, reject ambiguous membership |
| Asset ingestion | `NormalizedRmmExternalDeviceSnapshot`, `ingestNormalizedRmmDeviceSnapshot` | `mappers.ts`: combine host, disk and company facts. Pass `extension.currentUser` once; ingestion already calls `applyRmmSignedInUserAssignment` |
| Scheduled refresh | `rmm-device-sync`, `RmmDeviceSyncSettings`, schedule reconciler and worker registry | `deviceSyncStrategy.ts`: establish tenant context, authorize and call the same sync service as manual refresh. No separate scheduler |
| Software inventory | `syncAssetSoftwareList` from `@alga-psa/shared/rmm/softwareInventory` | Validate fleet pages, group by HID and rotate bounded writes; targeted refresh by HID |
| Remote access | `RmmAssetDeviceActions`, `RemoteAccessButton`, operator templates and existing access checks | `assetDeviceActions.ts`: scoped refresh and verified console links. Register display order only |
| Alert tickets | `RmmAlertAutomationSettings`, `rmm-alert-reconciliation`, `reconcileConditionObservations` and existing ticket rules | `alerts/reconciliationFetcher.ts`: poll `summary/latest`, normalize signals and preserve uncertainty. Register as a provider without alert reset |
| Registration | Existing provider, settings, worker and CE entry points | Add `msp360` entries per the registration checklist; no changes to another vendor's modules |

Do not copy provider-specific OAuth, regional configuration, session launch
or webhook code. MSP360 exposes polled alert state, so use the shared
condition lifecycle, not Xcitium's provider-emitted event adapter.
The Marketplace consumer may reuse the **same provider's** Backup transport,
shared connection and company resolver, not the RMM settings actions, RMM
token or device sync.

## Design

### Module layout

```
ee/server/src/lib/integrations/msp360/
  contracts.ts             zod schemas, secret names, host allowlist, Msp360Error
  connectionConsumers.ts   MSP360 integrations sharing the connection: APIs used, tier, on/off check
  credentials.ts           shared connection: tenant secrets, version, save, release
  connection.ts            client builders and the per-tenant throttle
  rmmApiClient.ts          bearer calls, throttle, paging, typed stat calls
  backupApiClient.ts       Provider/Login, Companies, Computers paging, re-login
  rmmSettings.ts           RMM-only settings and the connection version RMM last tested
  companyResolution.ts     hid → company, company list, unmapped bucket
  mappers.ts               host + hdd + company → NormalizedRmmExternalDeviceSnapshot
  service.ts               buildClients, discovery, device sync, software rotation
  deviceSyncStrategy.ts    shared rmm-device-sync entry point
  assetDeviceActions.ts    refresh, remoteControlTypes, remoteControlUrl
  alerts/reconciliationFetcher.ts
ee/server/src/lib/actions/integrations/msp360ConnectionActions.ts   shared connection get/save for any MSP360 page
ee/server/src/lib/actions/integrations/msp360Actions.ts
ee/server/src/components/settings/integrations/msp360/Msp360ConnectionFields.tsx   shared credentials form
ee/server/src/components/settings/integrations/Msp360IntegrationSettings.tsx
packages/ee/src/...        CE stubs for the settings component, strategy, actions, fetcher
docs/integrations/msp360.md
packages/emulators/msp360/ one emulator package, two wire shells (see CI)
```

The emulator, transport, API clients and shared connection (the first five
library files, the shared actions and the shared form) are one base that the
RMM and Marketplace plans both build on.

### Connection and credentials

- `MSP360_RMM_API_BASE_URL` and `MSP360_BACKUP_API_BASE_URL` are
  **deployment-level** overrides read from the server environment only,
  following `ACTION1_API_BASE_URL`, `LEVELIO_API_BASE_URL` and
  `HUNTRESS_API_BASE_URL`. When unset — every production deployment — calls go
  only to the two fixed https origins, redirects off, https-only link checks.
  When set, both hosts accept the override (plain http included) so the
  emulator can answer as MSP360. Never tenant input, never stored, never
  editable in the UI.
- Tenant secrets, one shared MSP360 connection for every MSP360 integration:
  `msp360_rmm_api_token`, `msp360_backup_api_username`,
  `msp360_backup_api_password`, `msp360_backup_api_auth_header`,
  `msp360_requests_per_minute` and `msp360_connection_version`. Settings
  return only whether each credential is present.
- `connectionConsumers.ts` lists the integrations that use the connection
  (RMM and Marketplace licensing), the APIs each calls, the tier that guards
  its page and how to tell it is on (RMM: an active `rmm_integrations` row;
  Marketplace: a `marketplace_connections` row that is not `disabled`). Each
  page shows and may change only the credentials its integration uses, via the
  shared `Msp360ConnectionFields` form and either `msp360ConnectionActions.ts`
  or its own action calling `saveMsp360Connection`. A later MSP360
  integration, such as Backup monitoring, is one more entry; how its page
  looks is decided with that integration.
- Each integration is turned on and off on its own; saving credentials never
  turns one on. RMM may run without Marketplace and Marketplace without RMM.
- Saving makes no request and leaves RMM inactive. A successful
  connection test — one `GET /api/v1/computers/stat/host/latest?pageSize=1`
  **and** one `POST /api/Provider/Login` + `GET /api/Companies` probe —
  marks it active. Both credentials are required for automatic client
  attribution. Company discovery reads only the Backup API, because the RMM
  API has no company names. A device does not need a Backup agent to qualify
  for inventory.
- The RMM bearer is cached per tenant for the life of the process and, on 401,
  dropped and retried once with the stored token (there is no refresh call). A
  persistent 401 marks the connection unhealthy with an actionable message —
  regenerate the token in the MSP360 console.
- The Backup token is exchanged on demand, cached until a 401 forces a re-login
  once, and never persisted.
- A credential or auth-header change, from any MSP360 page, issues a new
  `msp360_connection_version` and invalidates cached clients. It leaves every
  integration's on/off state alone; RMM records the version it last tested and
  fails fast until it is tested again from its own card. Disconnect turns RMM
  off, disables schedules, invalidates cached sessions and blocks queued work;
  re-check before writes. Preserve existing assets and mappings. The shared
  credentials are removed only when every other MSP360 integration is off too,
  under the `<tenant>:msp360:connection` advisory lock; a failed removal
  restores them and keeps RMM on. RMM does not import the Marketplace adapter.

### Rate limiting

One throttle per tenant covers **both** hosts. [MSP360's guidance](https://help.mspbackups.com/mbs-api-specification/rmm-api/rmm-api-best-practices)
is a refresh cadence, not a quota. Use the existing per-integration schedules
with the shared defaults and bounds, as the other RMM providers do: opt-in
inventory defaults to 60 minutes (shared range 15–1440) and alert polling to
15 minutes (shared range 5–60). Do not add provider-specific floors to the
shared scheduler, settings components or API routes. The vendor's
10-minute alert / hourly statistics guidance is operator documentation; the
per-tenant throttle bounds the request rate, and the adapter judges stat
freshness from the sample rather than the timer. Explicit single-device
refresh is separate from scheduled polling.

Default 30 requests/minute, stored with the shared connection
(`msp360_requests_per_minute`, clamped 5–120) because every MSP360
integration for the tenant draws on the same budget, so a manual sync of a
large fleet does not starve the alert poll. On 429 the client waits for
`Retry-After` if present, else exponential
backoff, with a bounded retry count. The client is held per tenant for the life
of the process; the web server and the job worker each hold one, which is why
the default sits low.

A manual sync's inline cost is bounded: the host and hdd walks plus company
resolution run inline; the software rotation is capped at
`MSP360_INLINE_SOFTWARE_LIMIT` devices rather than `softwarePerRun`. The
remainder arrives from the scheduled rotation or from a single asset's refresh.

### Company mapping

**Decision D1: companies come from the Backup API and endpoints join them by
`hid`.** The Agent schema does not identify an Alga client. Use the stable
`Id` from `GET /api/Companies`. Phase 0 must establish how the Backup
computer listing associates a device with that directory. Compare a known
device in each of two companies across both APIs and verify the assignment
against the console. Block inventory writes if the join cannot be established.

- Discovery lists `GET /api/Companies` (`Id`, `Name`) into
  `rmm_organization_mappings` with `external_organization_id = Company.Id`.
  Rediscovery refreshes names and preserves mappings. Discovery never creates
  clients. By default, rows remain blank. Optional branch 5 adds **Automatically
  map companies** (off by default): on discovery and scheduled runs, fill
  unassigned rows only for one exact active client name, ignoring case.
  Preserve manual clears and pauses. Selecting a client manually includes the
  company in the next run. Clearing the client or pausing **Sync assets**
  excludes it. Only the shared schedule switch enables unattended runs.
- Each sync run builds a `normalized hid → company id` map from the Backup
  computer listing. Normalize GUIDs (strip surrounding braces, lowercase)
  before joining and store the normalized value as `externalDeviceId`.
- **Discovery and attribution are separate.** The [RMM agent supports all
  three platforms](https://help.mspbackups.com/remote-management/rmm-service/about-rmm).
  Start with the RMM fleet, never the Backup list. The [v2 computer listing](https://help.mspbackups.com/mbs-api-specification/managed-backup-api/methods/get-apicomputers)
  documents Windows only. That is a limitation of one lookup, not an OS
  filter. Test the [per-HID read](https://api.mspbackups.com/Help/Api/GET-api-Computers-hid)
  on known RMM-only and dual-agent devices during phase 0. It has no
  documented response fields. Do not add unbounded per-host requests.
- If a verified source resolves the same HID to a mapped company, ingest it
  regardless of OS. Otherwise keep it visible in the authorized integration
  sync report under **Unmapped** with name, OS, available status, last-seen
  time and reason. Respect client scope; suppress unattributed details for
  operators without account-wide access. No client asset, contact assignment,
  ticket, console link or billing side effect until attribution succeeds.
- Changing a mapping's client goes through the existing
  `moveRmmOrganizationAssets` confirmation dialog.
- Resolve `CompanyName` only to a single current company; reject ambiguous or
  stale names and conflicting computer memberships. No hostname, email, domain
  or `ownerId` fallback. A verified company id is preferable when present;
  inconsistent id/name evidence stays unresolved. Discovery is read-only
  toward clients; only an explicit, authorized Add new client may create one.

### Device sync

**Decision D2: sync every host of every mapped company.** MSP360's company
boundary maps one-to-one to an MSP customer, so the Datto/Level/Action1 model
fits; there is no device browser.

- One `host/latest` walk per run, one `hdd/latest` walk for disk facts, one
  Backup computer walk for company attribution. Keep a discovery count by
  platform separate from mapped, written, disabled and unresolved counts.
  Missing optional platform fields never disqualify an otherwise valid host.
- Validate before writing: stable totals where supplied, progressing pages,
  unique host ids after normalization, every required page parsed. Group
  multiple drives and software rows by host; these are not duplicate hosts.
  A partial required walk writes no assets, mappings or rotation timestamps;
  retain the failed run diagnostic.
- "Incremental" skips ingest only when the inventory hash, report timestamp,
  detected agents and published HID are unchanged. Inconclusive Backup evidence
  retains the last confirmed installation state. There is no server-side delta.
- A host missing from a listing is left alone. Absence is never deletion in
  phase 1. If the Backup listing explicitly confirms an uninstall without
  an RMM report, turn off Backup Console only for the existing device in
  the mapped client. Keep its identity, inventory and RMM ownership intact.
- Each company ingests in its own transaction, re-checking under lock that the
  mapping's client has not changed.
- A computer with no identity mapping goes through the shared strong-key
  matcher (`shared/rmm/strongKeyAssetMatcher.ts`, from #5365) inside that
  transaction. The mapping's client is the only scope searched. MSP360 sends a
  serial number and no asset tag, so only the serial can match. MSP360 is not
  added to the matcher's `KNOWN_RMM_PROVIDERS`: every asset MSP360 syncs carries
  `rmm_provider`/`rmm_device_id`, which already makes it ineligible. Identity
  reads skip unlinked (tombstoned) mappings, as the shared pipeline does, so an
  unlinked computer is re-ingested rather than skipped as unchanged.

#### Endpoint mapping

| Alga field | MSP360 source | Notes |
|---|---|---|
| `externalDeviceId` | Verified fleet HID, normalized (`header.hid` in the seed) | Join key across both APIs |
| `externalScopeId` | resolved company id | Empty when unmapped |
| `displayName` | `HostInfo.computerName` | Never a device identity |
| `serialNumber` | `serialNumber` | Preserve the existing value when absent |
| `assetType` | `osType`, `productType`, `systemType`, `vm` | Use verified server or workstation evidence on any OS. Linux alone does not imply server. Otherwise preserve the existing type or use `unknown` |
| `agentStatus` / `lifecycleState` | `HostInfo.computerState` | Only verified states drive transitions. Unknown: no agent assertion; retain lifecycle or initialize as managed `active` (not proof of online). Freshness alone cannot trigger a ticket |
| `lastSeenAt` | Verified stat-collection time (`time` in the seed) | Omit if meaning or zone is unknown; `lastLogin` is a user fact, not an agent fact |
| `extension.manufacturer` | `manufactured` | |
| `extension.model` | `model` | |
| `extension.osType` / `osVersion` | `osType`, `osName`, `osShort`, `version` | Verify platform vocabulary and version semantics. Do not use the agent build as the OS version |
| `extension.agentVersion` | Verified RMM agent version if exposed | Distinguish RMM and Backup builds; MCP's `apps[]` is not a REST field contract |
| `extension.lanIp` / `extension.systemInfo.macAddress` | `network.ip4Address`, `network.macAddress` | No top-level extension MAC field |
| `extension.currentUser` | `userName`, `userDomainName` | Drives contact auto-assignment when the mapping's mode is `auto` |
| `extension.lastRebootAt` | `lastBoot` | |
| `extension.uptimeSeconds` | `systemUptime` | Only after validating duration format and unit |
| `extension.cpuModel` / `ramGb` | `cpuName`, `totalPhysicalMemory` | Parse the size string; leave unset when unparseable |
| `extension.pendingPatches` | `updatesInfo.availableUpdatesCount` | Only when patch state is requested (see below) |
| `extension.diskUsage` | `hdd/latest` → `driveLetters[]` | Convert verified units to `RmmStorageInfo`; distinguish `freeSpace` from `availableFreeSpace` |
| `metadata.isBackupAgent` | explicit verified Backup installation evidence | Persist on the tenant device mapping for local link lookup; not a field of `NormalizedRmmDeviceExtensionSnapshot` |
| `extension.systemInfo` | `domainName`, `timeZone`, `gpuName`, `vm`, `temperatureInfos` | Allow-list selected facts only, never the raw payload |

Use the host count for pending OS patches. If additional update detail is
enabled, page the fleet `update/latest` endpoint on the inventory cadence.
Never add a per-host call to the scheduled walk. Keep Winget/Homebrew
`availableVersion` in software evidence, not the OS patch count.

**Directory presence is not installation evidence.** Read-only MCP samples
included both RMM-only and dual-app computers in the same directory. When the
chosen REST source exposes equivalent installation evidence, distinguish an
installed app from its online state. Without it, record unknown and suppress
the Backup link. Do not suppress valid company attribution or the RMM link.
Do not add an MCP runtime dependency or assume its object shape on v2.

### Software inventory

Follow the [vendor inventory scenario](https://help.mspbackups.com/mbs-api-specification/rmm-api/scenarios/asset-inventory-sync):
use paged fleet calls for scheduled inventory and per-device calls for drill-down.
`hardware/latest` is separate from disk capacity and not required unless a
mapped field needs it.

- **On demand:** refreshing a single asset always pulls its software by `hid`.
- **Rotation:** select at most `settings.msp360.softwarePerRun` eligible
  devices (default 50), oldest `softwareSyncedAt` first, from
  `tenant_external_entity_mappings.metadata`. This limits writes, not vendor
  pages. Read `software/latest` once per scheduled walk, retaining only
  selected HIDs. Require complete coverage before replacing any list.
- **First sync:** new assets enter the rotation with no timestamp, so they are
  picked first.

A missing HID is not a confirmed empty list. A failed or over-budget software
walk records a partial result, preserves previous lists and rotation timestamps
and retries on a later run. Do not fall back to a fleet of individual calls
or roll back an otherwise successful host inventory.

### Remote access

MSP360 exposes no session-launch API, so Remote Access for an MSP360 asset is
**links**, not a session. Two mechanisms already exist in core and both are
used; neither needs a core change:

1. **Provider-owned links** through `RmmAssetDeviceActions`:
   - `remoteControlTypes` requires an active integration and a mapping on the
     asset's client with **Sync assets** on. It advertises `console` when the
     last sync or refresh recorded `metadata.isRmmAgent` (the Agent API
     reported the host) and `backup_console` when it recorded
     `metadata.isBackupAgent` (the Backup listing shows Backup installed).
     Read local state only.
   - `remoteControlUrl('console')` returns
     `https://mspbackups.com/AP/RMM/Computers/{hid}?sidepanel=rmm&tab=general`
     and `remoteControlUrl('backup_console')` returns
     `https://mspbackups.com/AP/Backup/Computers/{hid}?sidepanel=backup&tab=backup-plans`,
     where `{hid}` is the published `metadata.vendorHid`, URL-encoded, and
     must normalize to the asset's device id. Both are built from local
     state; no request is made; each must pass `isSafeRemoteSessionUrl`. API
     emulator overrides never authorize browser targets. Confirmed against
     the live console on Windows, macOS and Linux on 2026-12-30; macOS opens
     **Backup storage** because MSP360 disables plans there, and the panel
     size cannot be set from the URL.
   - Launch requires asset update plus `rmm:execute_command`, the same gate as
     Action1 and Datto.
   - `reboot` throws "not supported", as Action1's does.
   - `console` and `backup_console` are entries in
     `RMM_KNOWN_CONNECTION_TYPES` with `remoteAccess.connectionTypes.console`
     and `.backupConsole` labels in every shipped locale, plus the display-order
     hint `msp360: ['console', 'backup_console']` in
     `PROVIDER_CONNECTION_ORDER`. The OpenAPI and MCP registry descriptions
     list the known ids and are regenerated with them.
2. **Operator template links** (`asset_remote_access_links`) keep working
   unchanged: an MSP can author their own console URLs with
   `{asset.rmm_device_id}` / `{client.name}` placeholders, and those appear in
   the same dropdown.

Phase 2 requires a verified template per link. Keep unverified entries hidden
in production; placeholder links are for tests only. Re-check current asset
scope and permissions at launch even if the dropdown was already open.

#### Backup agent link (branch `feature/msp360-backup-asset-link`)

Without this branch, a Backup-only computer is an `rmm_provider = msp360`
asset. That works without core changes but marks a computer no RMM agent
manages as RMM-managed, and the computer becomes a second asset when another
RMM already manages it. The branch sits on top of the RMM branch so the RMM
branch still ships alone if this change is declined.

- **Columns.** `assets.backup_provider`, `backup_device_id` and
  `backup_organization_id`, with a partial index on
  `(tenant, backup_provider, backup_device_id)`.
- **Sync.** The shared pipeline still maps the snapshot, matches the asset
  and records the device mapping. Its `writeRmmLink` input (default true)
  switches the fallback lookup to the Backup provider and device ID when
  false, preserving any other RMM's inventory. MSP360 sets it true only for
  computers the RMM API reported, then writes `backup_*` itself when the
  Backup listing shows Backup installed. A confirmed Backup uninstall clears
  only the link for that asset, provider, HID and company, even without an
  RMM report. It never deletes the asset or its identity. On an RMM+Backup
  computer both links hold the same HID and company.
- **Remote access.** `assetBackupRemoteAccessActions.ts` takes the place of
  the two remote-control callbacks in the MSP composition provider. The RMM
  actions continue to serve the primary device. An independent `backup_*`
  link adds only Backup Console through its own adapter, with or without an RMM,
  behind the same gates:
  - asset read and update;
  - the `remote_access` seat closure;
  - the record-level read and update decision, with refusal reported as not
    found;
  - `rmm:execute_command`;
  - type parsing and `isSafeRemoteSessionUrl`.

  The Remote Access button also shows when only the backup link is set.
- **Backup-only fallback.** Without a device mapping or Backup ID,
  `shared/rmm/backupAssetMatcher.ts` tries serial, asset tag, then host
  name (asset name, `attributes.hostname`, or the reported
  `system_info.hostname`) against assets in the mapped client only; the
  client is a SQL predicate. Retired, archived, already backup-linked and
  MSP360-mapped assets are ineligible; an asset another RMM manages stays
  eligible. An ambiguous key stops the search and creates a new asset. A
  match is a link-only attach: the mapping records `backupMatch: <key>` and
  no asset field, extension, contact or `rmm_*` column is written. The
  pipeline releases the attach (`deleted_at`, `unlinked`) when the RMM API
  reports the computer or its lifecycle is deleted, and MSP360 moves the
  `backup_*` link to the asset that then holds the HID. Unattended sync
  never imports `@alga-psa/assets` (PR #5365). `msp360` stays out of
  `KNOWN_RMM_PROVIDERS`, so a Backup attach does not stop another RMM's
  strong-key match on the same asset. Never use this fallback for RMM
  reports.
- **Unchanged.** The following stay RMM-only:
  - refresh, reboot and scripts;
  - the RMM vitals panel;
  - the "managed by RMM" list filter;
  - the REST remote-control route;
  - operator template placeholders.

  A Backup-only asset refreshes on the scheduled sync.

### Alert tickets

An `msp360AlertFetcher` registered with the shared reconciliation job. It pages
`GET /api/v1/computers/stat/summary/latest`, builds one
`ConditionObservation` per host per enabled signal, and hands them to
`reconcileConditionObservations`, which owns trigger and recovery transitions
durably. No outbound reset adapter is registered — these conditions clear
themselves — so the shared rule editor lists `msp360` in
`PROVIDERS_WITHOUT_ALERT_RESET`, the treatment UniFi and Action1 get.

The [summary feed](https://help.mspbackups.com/mbs-api-specification/rmm-api/scenarios/auto-ticket-creation)
mixes alert data with hourly statistics. A new poll is not a new observation
of every field. As in the Action1 fetcher, each signal is observed at poll
time, but a non-alert sample counts as evidence only while its verified
collection time is within two hours (alert data within 20 minutes); an older
or unverified sample is `uncertain` and cannot close an outage. The permitted
evidence gap per signal follows the Action1 rule: the larger of five minutes,
twice the signal's grace, or two polling intervals.

| Condition key | Failing when | Default |
|---|---|---|
| `HOST_OFFLINE` | Verified offline `computerState` | Off; grace 24 h |
| `PENDING_REBOOT` | `pendingReboot` true | Off; grace 72 h |
| `ACTIVE_ALERT` | any `alerts[]` entry with `isLiveAlert` true | Off |
| `CRITICAL_SMART` | verified critical `SummaryInfo.smart.state` | Off |

Submit failure from the first qualifying poll. The reconciler applies grace
once, triggering at or beyond the threshold, not after a second wait.
`scopeKey` is the company id, `subjectKey` the normalized `hid`. Only
mapped companies produce observations. A failed or partial page yields
`uncertain` evidence, never `healthy`. Signals are opt-in per integration
because workstation-offline tickets are noise for most MSPs.

The durable key is tenant + integration + company + normalized host + signal.
`alertId` is supporting evidence, not the outage key. Two live alerts produce
one `ACTIVE_ALERT`; clearing only one does not recover it. A verified live
flag is positive evidence. Without positive evidence, require a complete,
current, understood negative (including an empty array only once its meaning
is confirmed). Null, omitted, conflicting or unknown evidence is `uncertain`.
Do not infer recovery from a missing host. A continuing outage does not
re-open a manually closed ticket. Recovery follows the configured rule.

**Lifecycle seam:** `shared/rmm/alerts/conditionLifecycle.ts` takes one
`graceMs` and `maxEvidenceGapMs` per call and is not modified for this
provider. Follow the Action1 fetcher: reconcile each enabled signal in its own
call with that signal's grace and the same successful and failed scopes, using
per-signal observation times one millisecond apart. A later pass marks the
earlier signals' conditions in that scope missing, which changes neither state
nor trusted-evidence time, so outages stay held and the next poll is never
older than the marker. Collapse the transitions each pass re-drains from the
shared outbox. Pass removed mappings as unmanaged scopes once per poll.
An incomplete fleet goes to `failedScopes`, not a successful empty company.
An explicitly removed mapping is unmanaged, not healthy.

The signals are also the only switch: `updateMsp360AlertSettings` derives
`settings.alertPolling.enabled` from whether any signal is on and asks
`reconcileRmmPollingSchedules` to converge, so enabling a signal is all an admin
does and clearing the last one retires the schedule.

## CI: the MSP360 emulator

Follows the emulator-suite design (`docs/plans/2026-07-26-emulator-suite-design.md`)
and the Action1 emulator exactly:

- One package `packages/emulators/msp360/` — `src/core.ts` (pure state
  machine, injected clock and rng), `src/wire.ts` (vendor routes),
  `src/register.ts` (controls), `src/index.ts` (`id: 'msp360'`,
  `defaultPort: 4170`).
- **Decision D3: one emulator package, two wire shells.** Production has two
  hosts; the emulator serves both path prefixes (`/api/v1/…` for the Agent API,
  `/api/…` for the Backup API) on one port, because the host assigns one port
  per emulator id and the e2e workflow pins the suite catalog exactly. Both
  app-side env overrides point at the same origin, which is exactly how the
  app's own redirection is exercised.
- Deterministic seed data with no control call: four companies, 25 hosts
  spanning Windows, Windows Server, macOS and Linux, some offline with an aged
  stat timestamp, some `pendingReboot`, some with live alerts and failing SMART
  disks, some present in the Backup listing and some not. Ids are stable so a
  restarted emulator still matches previously synced assets.
- Controls: `configure` (credentials, page size, RMM token lifetime, the
  `Token` vs `Bearer` header mode, the Windows-only Backup listing switch),
  `revoke-tokens`, seeders (`company`, `computer`, `software`, `alert`),
  actions (`host-offline`, `host-online`, `set-pending-reboot`,
  `set-smart-state`, `set-patch-state`, `rename-company`, `remove-company`,
  `update-host`, `remove-host`), faults (`rate-limit`, `operation-fault`,
  `slow-stat`, `total-drift`, `duplicate-ids`, `malformed-page`,
  `backup-listing-windows-only`, `hid-shape-mismatch`).
- Registration: `msp360` joins `DEFAULT_EMULATORS` in
  `packages/emulators/suite/src/index.ts` in the same change that pins it in
  the e2e workflow, and gets a `## MSP360` section in
  `packages/emulators/PROTOCOL_PARITY.md` stating what is documented, what is
  an emulator choice, and what is unverified.
- A lifecycle scenario at
  `packages/emulators/suite/scenarios/msp360-host-lifecycle.yaml`.
- Alga-side suites drive the real client, service, device sync, software
  rotation and alert fetcher over HTTP against the emulator, mirroring
  `action1EmulatorApiClient.integration.test.ts` and
  `action1EmulatorDeviceSync.integration.test.ts` in `ee/server/src/__tests__/integration/`.
  No automated test requires a live MSP360 tenant.

### Seed acceptance

The [seed ledger](./SCRATCHPAD.md#seed-ledger) names the data, variants,
test owners and expected writes. Treat these as required implementation inputs,
not as captured responses. A run starts from a fixed clock, fresh host and
isolated tenant data. Run the lifecycle twice from reset; compare normalized
counts, identities and calls, not generated database UUIDs.

- **S1:** RF01–RF08 and RF11–RF12. Prove both clients, company resolution,
  inventory, budgets, software, scheduled and interactive refresh, access
  controls and disconnect before declaring the shared base ready. Hand off
  stable company ids, mapping lookup, Backup transport, throttle, clock and
  reset semantics to marketplace. No licensing endpoints are needed here.
- **S2:** RF09. Verify each connection type separately, including a local
  negative installation result after an earlier positive. A mapped RMM-only
  host is valid; an unattributed host cannot create an asset.
- **S3:** RF10. Run the rule engine, outbox and ticket processing as well as
  the fetcher; compare condition rows and ticket transitions after every tick.
  Keep backup-job alerts, session launch and device commands outside the seed.
- **Live sign-off:** RF00 is manual, not a CI prerequisite. Block the affected
  production behavior until demonstrated; a passing emulator does not resolve
  an unknown enum, wire unit, redirect target or identity source.

## Requirements

### Functional

- FR1. Connect, test and disconnect MSP360 with an RMM token and Backup
  username/password, held in the shared MSP360 connection that other MSP360
  integrations may also use.
- FR2. Discover companies and map them to clients, including Add new client.
- FR3. Sync hosts of mapped companies into assets, manually and on the shared
  schedule, with the company join applied.
- FR4. Ingest installed software on demand and by rotation.
- FR5. Offer permission-gated, verified console links. Require positive
  installation evidence for the Backup console.
- FR6. Refresh a single asset from the asset page.
- FR7. Derive condition alerts and route them through alert rules.
- FR8. Ship an emulator that answers as both MSP360 hosts, with controls,
  faults, a scenario and CI registration.

### Provider registration checklist

Each of these is edited by hand for a new provider (the Action1 diff is the
reference). Everything on this list is a **registration**, not a behaviour
change; per-provider map entries in core are acceptable where there is no
provider-owned alternative.

- `RmmProvider` union in `packages/types/src/interfaces/asset.interfaces.ts`,
  `server/src/interfaces/asset.interfaces.tsx`,
  `ee/server/src/interfaces/rmm.interfaces.ts`, plus the typecheck test
- `packages/integrations/src/lib/rmm/providerRegistry.ts` (metadata,
  `requiresEnterprise: true`, icon union)
- `RmmIntegrationsSetup.tsx` (entry in `PROVIDER_MARKS` for the tile badge,
  dynamic `@enterprise` import, component map). The screen is on the shared
  settings layout on main (`ProviderList`/`ProviderMark`/`SettingsSection`
  components): the settings component renders inside the provider list row, so
  it must not open its own `h4`–`h6` headings outside dialogs/drawers (the
  `ui-settings-group` lint rule, widened by merged PR #5166, fails them) and any
  `SettingsSection` it introduces needs a description. The row above it already
  renders the "Reconnect required" state when auth is rejected — the MSP360
  actions must surface rejections through the standard integration-status
  signal so that state lights up.
- `packages/integrations/src/lib/rmm/assetDeviceActions.ts` (resolver case)
- `assetRmmActions.ts` (`canExecuteCommands`)
- `RemoteAccessButton.tsx` (`providerTypes`)
- `packages/types/src/lib/connectionTypes.ts` (`PROVIDER_CONNECTION_ORDER`
  entry for `console` / `backup_console`); `packages/integrations/src/lib/rmm/
  connectionTypes.ts` is a shim re-export off it, so import from
  `@alga-psa/types`
- `rmmProviderDisplay.ts`, `inboundActions.ts` (`KNOWN_RMM_PROVIDERS`),
  `reservedIntegrationTypes.ts`, `ticketCreator.ts` (`PROVIDER_LABELS`)
- `rmmAlertPollingHandlers.ts` (`RMM_DEVICE_SYNC_PROVIDERS`, strategy
  registration, `RMM_ALERT_POLLING_PROVIDERS` and the fetcher)
- `RmmDeviceSyncSettings.tsx` (`DEVICE_SYNC_SUPPORTED_PROVIDERS`)
- `PROVIDERS_WITHOUT_ALERT_RESET` (alert rule editor)
- CE stubs under `packages/ee/src`
- `msp/integrations` locale keys for `en`, the translated locales and the two
  pseudo-locales; glossary entries
- Emulator: `packages/emulators/msp360/**`, `suite/src/index.ts`,
  `suite/scenarios/msp360-host-lifecycle.yaml`, `PROTOCOL_PARITY.md`, and the
  e2e workflow's emulator test list

No database migration is expected — `rmm_integrations` and
`rmm_organization_mappings` already carry what is needed, as they did for
Action1 and Xcitium.

### Non-functional

- All queries carry the tenant in WHERE and JOIN clauses (via `tenantDb`).
- Secrets, tokens and console URLs never reach logs, error messages or asset
  metadata.
- For 1,000 hosts and supported 100-row pages the three inventory walks
  take under 40 calls including attribution lookup (RF07). Report auth,
  retries and optional enrichment separately. Revisit the target if phase 0
  establishes a smaller maximum; never truncate to meet the budget.
- No automated test requires a live MSP360 tenant. The mocked unit suites need no
  database; the emulator suites drive real code over HTTP, and the device-sync
  one uses the standard disposable migrated database.

## Edition and gating

- **Edition comes from file placement.** All provider code lives under `ee/`
  and is reached through `@enterprise` imports; `packages/ee/src` holds inert
  CE stubs. A CE build therefore contains no MSP360 code and no MSP360 tile,
  which is what the CI counterpart guard enforces. No new gating mechanism is
  introduced.
- **Tier follows the existing RMM convention.** Settings actions call
  `assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS)` and require
  `system_settings` read/update, exactly as Action1 and Xcitium do. PR #5142
  (open at plan date) pins two rules this plan adopts from the start:
  sessionless paths — the `deviceSyncStrategy` and the alert fetcher run with no
  user session, so they must call `assertTenantTierAccess(tenantId,
  TIER_FEATURES.ADVANCED_ASSETS)` themselves (pattern: `withAdvancedAssetsAccess`
  in the hardened providers), and denials should present as not-found to
  non-entitled tenants. Remote launch requires asset update plus
  `rmm:execute_command`, and #5142 makes that permission mandatory for every
  provider's remote-control action — MSP360's console links obey it.
- The provider registry entry sets `requiresEnterprise: true`, so the provider
  chooser hides MSP360 in CE.
- No per-integration license entitlement is invented here. The follow-up
  marketplace plan is where an MSP360 subscription becomes a first-class
  Alga record.

## Security and permissions

- Recommended MSP360 credential scope: an RMM API token for a licensed
  administrator with read access to the fleet, and a Backup API account limited
  to reading companies and computers. Document this in
  `docs/integrations/msp360.md`; do not ask for a full-console administrator
  password for the Backup half.
- The Backup API password is a tenant secret that the vendor's own model treats
  as an API credential, but MSP360 may rotate it with the portal password. The
  settings card warns about this and surfaces an authentication failure as
  "regenerate the Backup API credentials", not as a stack trace.
- Console URLs are returned to the browser but never stored and never
  constructed from vendor response text; only from an allow-listed origin plus
  an encoded `hid`.
- MSP360 logs API calls under the credential, not the technician. Alga records
  who opened a link.
- Changing a company's mapped client needs both the current and the next
  client in the operator's client scope, coarse `asset` read and update, and
  record-level `update` on every asset the move touches (locked first). Any
  refusal reads as "mapping not found", matching open PR #5142's
  `authorizeRmmMappingUpdate`.

## Risks

1. **The fleet `hid` is missing from the published schema.** The Agent API's
   `HostInfoStatResult.items` references `HostInfo`, which has no `hid`.
   Test the proposed envelope and the documented flat shape independently.
   Accept only verified field paths. Missing or conflicting identities must
   stop the walk before writes; exercise the `hid-shape-mismatch` fault.
2. **A company lookup may miss valid RMM devices.** Verify discovery and
   company linkage independently per platform. Never advertise automatic
   macOS or Linux attribution on the strength of MCP samples alone.
3. **Backup auth header ambiguity.** Spec says an apiKey header named `Token`;
   vendor docs and their PowerShell module say `Authorization: Bearer`.
   Mitigation: test each scheme independently; phase 0 records which one
   production accepts. Never forward one host's credential to the other.
4. **No webhooks.** Alert latency is bounded by the shared alert polling
   interval (15 minutes by default), and the cadence is shared with the
   customer's own MSP360 integrations.
   Mitigation: one throttle, opt-in signals, `uncertain` evidence on partial
   pages.
5. **Undocumented enums.** `computerState` (0..3), alert `type`/`state`, and the
   company license codes have unpublished meanings. Mitigation: phase 0 records
   observed values; unknown values map to "unknown", never to a confident
   state; the license enum belongs to plan 2.
6. **Console link formats are guesses.** The links may require a console login
   or a different path. Mitigation: phase 0; operator template links give the
   MSP a self-service escape hatch that already works.
7. **RMM Community Edition tenants.** The Agent API is unavailable there, so a
   CE tenant gets an explicit, actionable connection error rather than a silent
   empty sync.

## Phasing

| Phase | Scope | Exit |
|---|---|---|
| 0 | A demo or live MSP360 tenant. Answer every question below marked "live test" | Findings recorded in `SCRATCHPAD.md`; the emulator's documented/assumed split updated in `PROTOCOL_PARITY.md` |
| 1 | Connect, company discovery and mapping, device sync, scheduled refresh, software inventory, single-asset refresh, docs, locales, emulator + CI | An MSP can keep MSP360 assets current in Alga |
| 2 | Remote Access links (RMM console, Backup console) | A technician can reach the right MSP360 screen from an asset or ticket |
| 3 | Condition-derived alert tickets | Registry flag `events: true` |
| 4 | Not planned. Device actions and backup visibility (the latter waiting on upstream backup-handling fixtures) | — |

Phase 0 remains an operator action: the "assumed" list in
`docs/integrations/msp360.md` names what a live tenant still has to confirm and
which behaviour is emulator-verified only.

## Open questions

Live test (phase 0). Read-only checks on 2026-12-29 answered parts of 1, 2, 5
and 6; the answers are noted inline and detailed in
[PROTOCOL_PARITY.md](../../../../packages/emulators/PROTOCOL_PARITY.md#msp360).

1. Does `HostInfoStatResult.items[]` carry `hid` (and `ownerId`) in `header` in
   current production, and is the brace/case normalization sufficient?
   *Live: `header.hid` yes, published exactly as the Backup `ComputerHID`;
   `ownerId` unchecked.*
2. Is the Backup API called with the `Token` header, `Authorization: Bearer`,
   or both? What are the RMM and Backup token lifetimes and refresh rules?
   *Live: Backup accepts `Bearer` and refuses `Token`; lifetimes unchecked.*
3. What do `computerState` values 0..3 mean, and which correspond to online,
   offline, and agent-not-installed?
4. What are the alert `type` and `state` vocabularies, and does an alert that
   recovers disappear from `alerts[]` or arrive with a resolved state?
5. Does the Windows listing carry a `CompanyId` instead of only `CompanyName`?
   Is there a supported alternative for macOS and Linux attribution?
   *Live: it carries `CompanyId`, and the listing covers macOS and Linux too.*
6. What page sizes and rate limits does the vendor support on each host?
   Use documentation or ordinary response headers; simulate throttling in CI.
   *Live: Agent `pageSize` up to 200; rate limits unchecked.*
7. Is the stat item `time` UTC, and is `beginUtcTime` reliable?
8. What are the exact MSP360 console URLs for "this computer" in RMM and in
   Managed Backup, and do they open without a console login?
9. Is there any field that says "this host has an RMM agent installed" more
   directly than freshness?

Product:

10. D1 accepted (Backup-API company join) — confirm, since it means the RMM
    integration always requires Backup credentials.
11. Resolved: `console` / `backup_console` are entries in
    `RMM_KNOWN_CONNECTION_TYPES` with translated labels.
12. Should unmapped hosts be visible anywhere in the UI beyond the sync report?
13. Where do the Marketplace and any later Backup integration show the shared
    MSP360 credentials? Upstream documents no layout for provider setup in the
    Marketplace tab, so the shared form and actions are ready to place on
    whichever page is chosen; RMM uses them today.

## Acceptance criteria

Phase 1:

- Saving credentials sends no request; a passing connection test on **both**
  hosts activates the integration; settings never return a secret.
- Saving the shared credentials from any MSP360 page never turns an
  integration on. A credential change stops an active RMM integration until it
  is tested again. Disconnecting RMM keeps the credentials while another
  MSP360 integration is on and removes them once all are off.
- Discovery lists companies with their MSP360 ids; mapping one to a client and
  syncing creates assets under that client with the fields in the mapping table.
- A mixed fleet shows all three OS families even when the Backup list
  contains only Windows. Verify mapped Mac and Linux asset detail, refresh
  and replay with confirmed membership; verify report-only behavior without it.
- A second sync creates no duplicates and updates changed fields.
- Enabling the device-sync schedule refreshes assets without manual action.
- Software appears on a refreshed asset; a scheduled run updates software for
  no more than the configured number of devices using a paged fleet read.
- A 429 response is retried after `Retry-After` and does not fail the sync.
- A failed Backup login reports which probe passed but blocks activation and
  inventory writes. A subsequent successful test of both hosts is required.
- The tile is absent in Community Edition.

Phase 2:

- A mapped asset shows each verified console link for which it is eligible.
  The Backup link also requires confirmed installation, not directory presence.
- Both links are https on an allow-listed origin and open in a new tab; a
  non-allow-listed origin is refused rather than opened.
- Operator template links still appear in the same dropdown alongside them.
- A tenant with no links configured and no provider links available shows the
  existing "none available" state, not a broken button.

Phase 3:

- Enabling a signal creates the polling schedule; clearing the last signal
  retires it.
- A host going offline past the grace period opens exactly one ticket across
  repeated polls; recovery closes it.
- A partial or failed stat page produces `uncertain` evidence and opens
  nothing.
- The rule editor hides the reset-alert-when-ticket-closes switch for `msp360`.
