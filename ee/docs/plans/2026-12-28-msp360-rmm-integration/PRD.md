# MSP360 RMM Integration (Enterprise)

- **Date:** 2026-12-28
- **Status:** Planned. Vendor facts verified against MSP360's two published API
  specifications (snapshots in [`evidence/`](./evidence/)); nothing verified
  against a live MSP360 tenant.
- **Provider id:** `msp360`
- **Depends on:** nothing new. Reuses the shared RMM plumbing that Action1,
  Xcitium, Datto, Level.io and UniFi already sit on, and the remote connection
  type registry from PR #4409.
- **Interacts with (upstream state at plan date):** main already carries the
  shared settings layout (provider list with provider marks and a "Reconnect
  required" state — commits `0cedeb07d9`…`7bf94cd233`); open PR #5166 widens the
  settings lint guard, open PR #5142 hardens RMM action authorization and
  entitlement, and open PR #5164 adds marketplace tables to tenant export
  (relevant to the follow-up plan). This plan is written against all three —
  see "Edition and gating", the registration checklist, and
  [`SCRATCHPAD.md`](./SCRATCHPAD.md) § "Upstream state check".
- **Follow-up plan:** [`../2026-12-28-msp360-marketplace-licensing/PRD.md`](../2026-12-28-msp360-marketplace-licensing/PRD.md)
  (licensing and data-usage sync through the Marketplace & Subscription Core).

## Summary

Add MSP360 (Axcient MSP360, admin portal mspbackups.com) as an Enterprise RMM
provider: connect with credentials, discover MSP360 companies and map them to
Alga clients, sync endpoints as assets on the shared schedule, pull installed
software, offer console deep links in the Remote Access dropdown, and open
condition-derived alert tickets from polled alert state.

MSP360 is not one API. It is a **read-only RMM Agent API** on
`api.rmm.mspbackups.com` and a **read/write Managed Backup API** on
`api.mspbackups.com`, joined by a shared computer id (`hid`). The RMM API has
**no companies endpoint**, so client mapping comes from the Backup API, which is
the same join an in-house MSP360→ITFlow sync already uses in production. Both
hosts are wrapped by one client module and emulated by one emulator package.

The plan is written so that **almost nothing in core changes**. Everything
provider-specific lives under `ee/`; the only core edits are the mechanical
per-provider registrations every RMM vendor needs, plus one entry in the
per-provider remote-connection display map.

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
- Endpoints of mapped companies become assets and stay current through the
  shared scheduled device sync.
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
  License writes belong to the follow-up plan's provider contract, not here.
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
[`evidence/`](./evidence/)), the public docs at help.mspbackups.com, and a
working in-house MSP360→ITFlow sync that has run against a live tenant.
Detail and caveats are in [`SCRATCHPAD.md`](./SCRATCHPAD.md).

| Area | What exists | Caveats |
|---|---|---|
| RMM auth | `GET` anything with `Authorization: Bearer <JWT>`; tokens are minted in the console under Settings → General → RMM API tokens | No OAuth flow, no scopes, no refresh endpoint in the spec. Token lifetime unpublished. Unavailable on MSP360 RMM Community Edition |
| RMM endpoints | 15 fleet-paged routes `GET /api/v1/computers/stat/<kind>/latest` and 15 per-device `GET /api/v1/computers/{hid}/stat/<kind>/latest`; kinds: `host`, `summary`, `software`, `update`, `hdd`, `hddsmart`, `hdd`, `antivirus`, `eventtotal`, `hyperv`, `memory`, `printer`, `runtime`, `service` | **Read-only.** Everything is "latest", so there is no history and no changed-since filter |
| RMM paging | `pageNumber` / `pageSize` in; `{ items, total, pageNumber, pageSize }` out | Max `pageSize` unpublished |
| Fleet item shape | Each item carries identity in `item.header` (`hid`, `ownerId`, `computerName`) and detail in `item.data[0]` | **The OpenAPI omits `hid` from the fleet item schema**; the live shape carries it. Phase 0 must confirm |
| Device fields | `host/latest` → `computerName`, `osName`, `osType`, `osShort`, `productType`, `systemType`, `serialNumber`, `model`, `manufactured`, `userName`, `userDomainName`, `domainName`, `network.{ip4Address,macAddress}`, `lastBoot`, `systemUptime`, `lastLogin`, `totalPhysicalMemory`, `cpuName`, `gpuName`, `vm`, `location`, `wakeOnLanInfos`, `computerState`, `updatesInfo` | `computerState` is an undocumented enum `0..3`. `location` is geo-IP, not a site name. No agent-install-status field |
| Software | `software/latest`, per fleet or per `hid` | Vendor notes it "may take some time to complete" |
| Patch state | `update/latest` → `UpdatesInfo.availableUpdatesCount`, `status`, `state`, `startMode`; per-update rows | Windows update centric; third-party updates appear as `availableVersion` on software rows |
| Alerts | Polled inside `summary/latest`: `alerts[]` with `alertId`, `type`, `state`, `title`, `message`, `data`, `beginUtcTime`, `endUtcTime`, `isLiveAlert`, `isNewAlert`, `postAction`, plus `pendingReboot`, `cpu`, `ram`, `hdd`, `antivirus`, `smart`, `temperature` | **No webhooks and no push to external URLs.** Vendor guidance: poll alerts every 10 min, other stats every 60 min. `type`/`state` vocabularies unpublished |
| Companies (Backup API) | `GET /api/Companies` → `CompanyModel { Id (uuid), Name, StorageLimit, LicenseSettings, DefaultLicense, AllowedLicenses }` | The only source of a stable company id. Not in the RMM API |
| Computer→company (Backup API) | `GET /api/Computers/{offset}/{count}` → paged computers carrying `ComputerHID` and `CompanyName` | Offset paging in the **path**. Vendor docs state this listing is Windows-only — phase 0 must bound the damage for Mac/Linux hosts |
| Backup auth | `POST /api/Provider/Login` `{UserName, Password}` → `access_token` | The Backup spec declares an apiKey security definition named `Token` (header); vendor docs and the vendor PowerShell module send `Authorization: Bearer`. Live behaviour must be confirmed |
| Rate limits | None published on either host | Treat the vendor's polling guidance as the de-facto budget |
| Regions | Single host pair (`api.rmm.mspbackups.com`, `api.mspbackups.com`) | No regional selection |

## Reuse map

| Piece | Reuse | New for MSP360 |
|---|---|---|
| Settings tile and server actions | `Action1IntegrationSettings.tsx`, `action1Actions.ts` (edition gate, tier gate, permission gate, advisory-locked credential save, test-connection activation) | Two credential sets (RMM bearer + Backup user/password) and two base URLs |
| HTTP client hardening | `action1ApiClient.ts` (HTTPS only, redirects off, size and time limits, sanitized errors, per-tenant cached client, throttle, 429 handling) | Two-host client; no token refresh for RMM, re-login for Backup on 401 |
| Organization discovery and mapping | `discoverAction1Companies`, `rmm_organization_mappings`, `RmmOrganizationClientChangeDialog`, `QuickAddClient.initialClientName` | Discovery reads the Backup API; membership is derived by the `hid` join, not by a per-organization listing |
| Asset ingestion | `ingestNormalizedRmmDeviceSnapshot`, `applyRmmSignedInUserAssignment` | `mapMsp360Host` merging `host/latest` + `hdd/latest` + Backup company |
| Scheduled refresh | `rmm-device-sync` job, `RmmDeviceSyncSettings`, schedule reconciler | One `deviceSyncStrategy.ts`, two list entries |
| Software inventory | `shared/rmm/softwareSoftwareInventory.ts` (`syncAssetSoftwareList`) | Budgeted rotation, oldest first |
| Remote access | `RmmAssetDeviceActions.remoteControlTypes` / `remoteControlUrl`, `RemoteAccessButton`, operator template links in `asset_remote_access_links`, `rmm:execute_command` gate | Provider-owned deep links, derived locally; one entry in `PROVIDER_CONNECTION_ORDER` |
| Alert tickets | `reconcileConditionObservations`, the `rmm-alert-reconciliation` job, `PROVIDERS_WITHOUT_ALERT_RESET` (UniFi's treatment) | Observation builder from `summary/latest` |
| Provider registration | The hand-maintained lists Action1's plan lists | Mechanical; listed under Requirements |

Not reusable: the provider-emitted alert seam (`alertAdapter.ts`,
`alertIngestion.ts`). MSP360 emits nothing, so the observation-derived path is
the right one, exactly as for Action1 and UniFi.

## Design

### Module layout

```
ee/server/src/lib/integrations/msp360/
  contracts.ts             zod schemas, secret names, host allowlist, Msp360Error
  rmmApiClient.ts          bearer calls, throttle, paging, typed stat calls
  backupApiClient.ts       Provider/Login, Companies, Computers paging, re-login
  companyResolution.ts     hid → company, company list, unmapped bucket
  mappers.ts               host + hdd + company → NormalizedRmmExternalDeviceSnapshot
  service.ts               buildClients, discovery, device sync, software rotation
  deviceSyncStrategy.ts    shared rmm-device-sync entry point
  assetDeviceActions.ts    refresh, remoteControlTypes, remoteControlUrl
  alerts/reconciliationFetcher.ts
ee/server/src/lib/actions/integrations/msp360Actions.ts
ee/server/src/components/settings/integrations/Msp360IntegrationSettings.tsx
packages/ee/src/...        CE stubs for the settings component, strategy, actions, fetcher
docs/integrations/msp360.md
packages/emulators/msp360/ one emulator package, two wire shells (see CI)
```

### Connection and credentials

- `MSP360_RMM_API_BASE_URL` and `MSP360_BACKUP_API_BASE_URL` are
  **deployment-level** overrides read from the server environment only,
  following `ACTION1_API_BASE_URL`, `LEVELIO_API_BASE_URL` and
  `HUNTRESS_API_BASE_URL`. When unset — every production deployment — calls go
  only to the two fixed https origins, redirects off, https-only link checks.
  When set, both hosts accept the override (plain http included) so the
  emulator can answer as MSP360. Never tenant input, never stored, never
  editable in the UI.
- Tenant secrets: `msp360_rmm_api_token`, `msp360_backup_api_username`,
  `msp360_backup_api_password`. Settings return only whether each is present.
- Saving makes no request and leaves the integration inactive. A successful
  connection test — one `GET /api/v1/computers/stat/host/latest?pageSize=1`
  **and** one `POST /api/Provider/Login` + `GET /api/Companies?`-style probe —
  marks it active. Both halves must pass: an RMM-only tenant can sync nothing
  useful because no host can be attributed to a client.
- The RMM bearer is cached per tenant for the life of the process and, on 401,
  dropped and retried once with the stored token (there is no refresh call). A
  persistent 401 marks the connection unhealthy with an actionable message —
  regenerate the token in the MSP360 console.
- The Backup token is exchanged on demand, cached until a 401 forces a re-login
  once, and never persisted.

### Rate limiting

One throttle per tenant covers **both** hosts, because the vendor's guidance is
a cadence, not a quota: alerts every 10 minutes, other statistics every 60.
Default 30 requests/minute, configurable in `settings.msp360.requestsPerMinute`
(clamped 5–120), so a manual sync of a large fleet does not starve the alert
poll. On 429 the client waits for `Retry-After` if present, else exponential
backoff, with a bounded retry count. The client is held per tenant for the life
of the process; the web server and the job worker each hold one, which is why
the default sits low.

A manual sync's inline cost is bounded: the host and hdd walks plus company
resolution run inline; the software rotation is capped at
`MSP360_INLINE_SOFTWARE_LIMIT` devices rather than `softwarePerRun`. The
remainder arrives from the scheduled rotation or from a single asset's refresh.

### Company mapping

**Decision D1: companies come from the Backup API and endpoints join them by
`hid`.** The RMM Agent API exposes no company at all — every host shares one
`ownerId`, the provider account — so an MSP360 device cannot be attributed to a
client from the RMM API alone. The Backup API's `GET /api/Computers/{offset}/{count}`
carries `ComputerHID` + `CompanyName`, and `GET /api/Companies` gives the stable
`Id`. This is exactly the join a live in-house MSP360 sync uses.

- Discovery lists `GET /api/Companies` (`Id`, `Name`) into
  `rmm_organization_mappings` with `external_organization_id = Company.Id`.
  Rediscovery refreshes names and preserves mappings. Discovery never creates
  clients and never enables sync.
- Each sync run builds a `normalized hid → company id` map from the Backup
  computer listing. `hid` is brace- and case-insensitive across the two APIs,
  so it is normalized (strip braces, lowercase) before joining, and the
  normalized form is what is stored as `externalDeviceId`.
- A host whose `hid` matches no backup computer lands in an **Unmapped** bucket
  in the sync report; it is never written under a guessed client. Mac and Linux
  hosts are the expected population there if the Backup listing really is
  Windows-only (phase 0 measures it).
- Changing a mapping's client goes through the existing
  `moveRmmOrganizationAssets` confirmation dialog.

### Device sync

**Decision D2: sync every host of every mapped company.** MSP360's company
boundary maps one-to-one to an MSP customer, so the Datto/Level/Action1 model
fits; there is no device browser.

- One `host/latest` walk per run, one `hdd/latest` walk for disk facts, one
  Backup computer walk for company attribution. Hosts of unmapped companies are
  discarded before any write.
- Validate before writing: stable `total`, no duplicate `hid`, every page
  parsed. A partial walk writes nothing.
- "Incremental" means the same walk with ingest skipped for hosts whose
  `computerState` and stat-collection timestamp are unchanged since the last
  run and whose stored sync hash is unchanged. There is no server-side delta.
- A host missing from a listing is left alone. Absence is never deletion in
  phase 1.
- Each company ingests in its own transaction, re-checking under lock that the
  mapping's client has not changed.

Endpoint mapping:

| Alga field | MSP360 source | Notes |
|---|---|---|
| `externalDeviceId` | `header.hid`, normalized | Join key across both APIs |
| `externalScopeId` | resolved company id | Empty when unmapped |
| `displayName` | `header.computerName`, falling back to `computerName` | |
| `serialNumber` | `serialNumber` | Preserve the existing value when absent |
| `assetType` | `osType`, `productType`, `systemType`, `vm` | Server products → server; Windows/macOS workstation → workstation; Linux → unknown, preserving any existing type |
| `agentStatus` / `lifecycleState` | `computerState` | Mapped from the enum once phase 0 fixes its meaning; until then `host` freshness drives online/offline |
| `lastSeenAt` | stat-collection `time` on the item | The best available last-seen proxy; `lastLogin` is a user fact, not an agent fact |
| `extension.manufacturer` | `manufactured` | |
| `extension.model` | `model` | |
| `extension.osType` / `osVersion` | `osType`, `osName`, `osShort`, `version` | |
| `extension.lanIp` / `macAddress` | `network.ip4Address`, `network.macAddress` | |
| `extension.currentUser` | `userName`, `userDomainName` | Drives contact auto-assignment when the mapping's mode is `auto` |
| `extension.lastRebootAt` | `lastBoot` | |
| `extension.uptime` | `systemUptime` | |
| `extension.cpuModel` / `ramGb` | `cpuName`, `totalPhysicalMemory` | Parse the size string; leave unset when unparseable |
| `extension.pendingPatches` | `updatesInfo.availableUpdatesCount` | Only when patch state is requested (see below) |
| `extension.disks` | `hdd/latest` per drive | Capacity + free space per letter |
| `extension.isBackupAgent` | presence in the Backup computer listing | Drives the Backup console link |
| `extension.systemInfo` | `domainName`, `timeZone`, `gpuName`, `vm`, `wakeOnLanInfos`, `smart`, `temperature` | Selected fields only, never the raw payload |

Whether the walk also requests `update/latest` and `summary/latest` per host is
a setting (`settings.msp360.includePatchAndAlertState`, default on for the
scheduled alert cadence, off for the 60-minute inventory cadence), because
those two stats are the expensive ones.

### Software inventory

A fleet-wide `software/latest` is one call but is documented as slow; the
per-device call is cheap but N calls. Alga does:

- **On demand:** refreshing a single asset always pulls its software by `hid`.
- **Rotation:** each scheduled run pulls software for at most N devices
  (`settings.msp360.softwarePerRun`, default 50), oldest `softwareSyncedAt`
  first, stored in `tenant_external_entity_mappings.metadata`.
- **First sync:** new assets enter the rotation with no timestamp, so they are
  picked first.

A failed software call is counted and retried on a later run; it never fails
the device sync.

### Remote access

MSP360 exposes no session-launch API, so Remote Access for an MSP360 asset is
**links**, not a session. Two mechanisms already exist in core and both are
used; neither needs a core change:

1. **Provider-owned links** through `RmmAssetDeviceActions`:
   - `remoteControlTypes` returns `['console']` when the asset has an MSP360
     device id and the integration is usable, and additionally
     `['console', 'backup_console']` when `extension.isBackupAgent` is true. It
     reads local state only.
   - `remoteControlUrl('console')` returns
     `https://<msp360 console origin>/…computer={hid}` and
     `remoteControlUrl('backup_console')` returns the Managed Backup computer
     screen for the same host. Both are built from local state; no request is
     made; each is returned only if it is `https:` on an allow-listed
     msp360/mspbackups host (or the deployment override origin).
   - Launch requires asset update plus `rmm:execute_command`, the same gate as
     Action1 and Datto.
   - `reboot` throws "not supported", as Action1's does.
   - `console` and `backup_console` are **not** in
     `RMM_KNOWN_CONNECTION_TYPES`; the registry already renders unknown types
     with a generic label and an external-link affordance, so the only core
     edit is the display-order hint entry
     `msp360: ['console', 'backup_console']` in `PROVIDER_CONNECTION_ORDER`.
     Adding proper label keys to the known-type tuple is a follow-up decision,
     not a phase-1 requirement.
2. **Operator template links** (`asset_remote_access_links`) keep working
   unchanged: an MSP can author their own console URLs with
   `{asset.rmm_device_id}` / `{client.name}` placeholders, and those appear in
   the same dropdown.

The exact console URL formats are an open question (phase 0) — the emulated
links are placeholders until then, and `docs/integrations/msp360.md` says which
are verified.

### Alert tickets

An `msp360AlertFetcher` registered with the shared reconciliation job. It pages
`GET /api/v1/computers/stat/summary/latest`, builds one
`ConditionObservation` per host per enabled signal, and hands them to
`reconcileConditionObservations`, which owns trigger and recovery transitions
durably. No outbound reset adapter is registered — these conditions clear
themselves — so the shared rule editor lists `msp360` in
`PROVIDERS_WITHOUT_ALERT_RESET`, the treatment UniFi and Action1 get.

| Condition key | Failing when | Default |
|---|---|---|
| `HOST_OFFLINE` | `computerState` = offline for longer than the grace period | Off; grace 24 h |
| `PENDING_REBOOT` | `pendingReboot` true for longer than the grace period | Off; grace 72 h |
| `ACTIVE_ALERT` | any `alerts[]` entry with `isLiveAlert` true | Off |
| `CRITICAL_SMART` | any `smart` health attribute in a failing state | Off |

Rules: `scopeKey` is the company id, `subjectKey` the normalized `hid`. Only
mapped companies produce observations. A failed or partial page yields
`uncertain` evidence, never `healthy`. Signals are opt-in per integration
because workstation-offline tickets are noise for most MSPs.

Alert de-duplication relies on `alertId` + host; a signal that stays failing
across polls must not re-open a closed ticket, and an alert that disappears
from `alerts[]` is evidence of recovery. The `state` vocabulary is an open
question; the fetcher treats an unknown `state` as failing, never as recovered.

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
  `defaultPort: 4160`).
- **Decision D3: one emulator package, two wire shells.** Production has two
  hosts; the emulator serves both path prefixes (`/api/v1/…` for the Agent API,
  `/api/…` for the Backup API) on one port, because the host assigns one port
  per emulator id and the e2e workflow pins the suite catalog exactly. Both
  app-side env overrides point at the same origin, which is exactly how the
  app's own redirection is exercised.
- Deterministic seed data with no control call: four companies, ~25 hosts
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
  No test requires a live MSP360 tenant.

## Requirements

### Functional

- FR1. Connect, test and disconnect MSP360 with an RMM token and Backup
  username/password.
- FR2. Discover companies and map them to clients, including Add new client.
- FR3. Sync hosts of mapped companies into assets, manually and on the shared
  schedule, with the company join applied.
- FR4. Ingest installed software on demand and by rotation.
- FR5. Offer Remote Access links (RMM console always, Backup console when the
  device is a backup agent), permission-gated.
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
  `ui-settings-group` lint rule, widened by open PR #5166, fails them) and any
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
- A sync of 1,000 hosts completes its three walks in under 40 API calls.
- No test requires a live MSP360 tenant. The mocked unit suites need no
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

## Risks

1. **The fleet `hid` is missing from the published schema.** The Agent API's
   `HostInfoStatResult.items` is typed as `HostInfo`, which has no `hid`, while
   live responses carry `hid` in `item.header`. If a future release honours the
   published schema strictly, the company join breaks. Mitigation: the client
   reads `hid` from `header`, then `data[0]`, then the item; a total absence is
   a hard, described failure; the emulator has a `hid-shape-mismatch` fault.
2. **The Backup computer listing may be Windows-only.** If so, Mac and Linux
   hosts can never be attributed to a client and land in Unmapped. Mitigation:
   phase 0 measures it; the Unmapped report names every affected host; a
   follow-up can add a name/domain heuristic behind a setting.
3. **Backup auth header ambiguity.** Spec says an apiKey header named `Token`;
   vendor docs and their PowerShell module say `Authorization: Bearer`.
   Mitigation: the client sends both on the emulated path and phase 0 records
   which one production accepts; the emulator can enforce either.
4. **No webhooks.** Alert latency is bounded by the 10-minute polling cadence,
   and the cadence is shared with the customer's own MSP360 integrations.
   Mitigation: one throttle, opt-in signals, `uncertain` evidence on partial
   pages.
5. **Undocumented enums.** `computerState` (0..3), alert `type`/`state`, and the
   34-value license enum are all unpublished. Mitigation: phase 0 records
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

Live test (phase 0):

1. Does `HostInfoStatResult.items[]` carry `hid` (and `ownerId`) in `header` in
   current production, and is the brace/case normalization sufficient?
2. Is the Backup API called with the `Token` header, `Authorization: Bearer`,
   or both? What are the RMM and Backup token lifetimes and refresh rules?
3. What do `computerState` values 0..3 mean, and which correspond to online,
   offline, and agent-not-installed?
4. What are the alert `type` and `state` vocabularies, and does an alert that
   recovers disappear from `alerts[]` or arrive with a resolved state?
5. Is `GET /api/Computers/{offset}/{count}` really Windows-only, and does the
   record carry a `CompanyId` we could join on instead of `CompanyName`?
6. What is the maximum `pageSize`, and where does 429 actually start on each
   host?
7. Is the stat item `time` UTC, and is `beginUtcTime` reliable?
8. What are the exact MSP360 console URLs for "this computer" in RMM and in
   Managed Backup, and do they open without a console login?
9. Is there any field that says "this host has an RMM agent installed" more
   directly than freshness?

Product:

10. D1 accepted (Backup-API company join) — confirm, since it means the RMM
    integration always requires Backup credentials.
11. Should `console` / `backup_console` become proper entries in
    `RMM_KNOWN_CONNECTION_TYPES` with their own labels, or stay generic?
12. Should unmapped hosts be visible anywhere in the UI beyond the sync report?

## Acceptance criteria

Phase 1:

- Saving credentials sends no request; a passing connection test on **both**
  hosts activates the integration; settings never return a secret.
- Discovery lists companies with their MSP360 ids; mapping one to a client and
  syncing creates assets under that client with the fields in the mapping table.
- Hosts whose `hid` resolves to an unmapped company are never written; hosts
  with no backup company at all appear in the Unmapped report.
- A second sync creates no duplicates and updates changed fields.
- Enabling the device-sync schedule refreshes assets without manual action.
- Software appears on a refreshed asset; a scheduled run pulls software for no
  more than the configured number of devices.
- A 429 response is retried after `Retry-After` and does not fail the sync.
- A failed Backup login leaves the RMM half usable for inventory but blocks
  attribution, and says so.
- The tile is absent in Community Edition.

Phase 2:

- An MSP360 asset shows Remote Access with an RMM console link; an asset whose
  host is also a backup agent additionally shows the Backup console link.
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
