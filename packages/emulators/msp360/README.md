# MSP360 emulator (`@alga-psa/emulator-msp360`)

The two MSP360 APIs that Alga's MSP360 integration reads, served on one origin
on port **4170**:

- the RMM **Agent API** under `/api/v1`, for fleet and per-computer statistics;
- the **Managed Backup API** under `/api`, for login, companies, the company
  attribution of computers, licenses, users and their storage, storage
  accounts, packages and the billing reports.

Modeled from the published Agent and Managed Backup API specs stored with the
[RMM plan](../../../ee/docs/plans/2026-12-28-msp360-rmm-integration/PRD.md),
from vendor Help, and from read-only checks against a live MSP360 account. The
checks set the wire shapes only: fleet ordering and page sizes, the per-HID
envelope, HID formats, Backup authentication and the Backup computer listing.
Every company, computer, version and state served here is synthetic.
[../PROTOCOL_PARITY.md](../PROTOCOL_PARITY.md#msp360) lists what was observed
live, what is documented and what is an emulator choice.

## Credentials and default data

| | |
| --- | --- |
| RMM API token | `algasim-msp360-rmm-token`, sent as `Authorization: Bearer …` |
| Backup API login | `algasim-msp360-backup` / `algasim-msp360-backup-password` |
| Base URL | `http://localhost:4170` for both APIs |

The emulator starts with a usable dataset and needs **no control call**:

- **Companies.** Four Backup companies, *Fixture A* to *Fixture D*.
- **Computers.** 25 in the RMM fleet: 21 Windows, 2 macOS, 2 Linux.
  - The Windows computers belong to a company: ten to A, six to B, three to C
    and two to D. B also has H17 (macOS) and H18 (Linux).
  - H24 (macOS) and H25 (Linux) have no company. The Backup listing shows them
    with a `null` company id and name.
  - The Backup listing serves all 25, as MSP360 does. `configure
    backupPlatforms=windows` narrows it to the 21 Windows computers that have
    a company, as the vendor method documents.
- **Agents.** Every computer runs the RMM agent. H01, H02, H11, H19 and H22
  also run the Backup agent, one or more per company.
- **States.** Every state the integration reads appears at least once:
  - two computers offline with an aged sample;
  - two pending a reboot;
  - one with two live alerts, and one with a live and an ended alert;
  - one with a critical SMART state;
  - one whose states are unknown (`null`).
- **Software.** Every computer has software rows, except one with an empty
  list and one left out of the software walk.
- **Licenses.** 45 `FixtureSeat` rows: L01–L20 taken by user UA (Fixture A),
  L21–L36 by UB (Fixture B), L37–L40 available, and trials L41–L45 taken by
  UA.
- **Users and storage.** UA and UA2 belong to A, UB to B and UC to C, by
  company name as `UsersModels.Company` carries it. Their `DestinationList`
  volumes are bytes on the storage accounts `ACC-B2` (`BackblazeB2`),
  `ACC-S3` (`AmazonS3`), `ACC-AZ` (`Azure`, no volume) and `ACC-L`
  (`LocalFS`). Billing/Details has December 2026 rows for UA, UB and UC,
  including a UA row on the unlisted account `ACC-X` and a UB `AmazonS3` row
  without `SizeBackup`. UA2 has no December rows. The figures are the
  Marketplace plan's MF16 table.

Every id is deterministic, so a restarted emulator serves the same HIDs and
company ids. The data is in [`src/seed.ts`](src/seed.ts).

## Run it on a slot

```bash
# Build the host and this package once per checkout.
npx nx run-many -t build -p @alga-psa/emulator-host @alga-psa/emulator-msp360

# Serve MSP360 alone on 4170 with the control API on 9500.
node packages/emulators/host/dist/cli.js serve -m @alga-psa/emulator-msp360

# …or the whole suite: cd packages/emulators/suite && npm run build && npm start
```

Then point the app at it. `server/.env.local`:

```
MSP360_RMM_API_BASE_URL=http://127.0.0.1:4170
MSP360_BACKUP_API_BASE_URL=http://127.0.0.1:4170
```

Both variables are **deployment-level** overrides read from the server
environment only. They are never tenant input and never stored with the
integration.

- Each must be a bare HTTP(S) origin, with no path, query or credentials.
  Any other value fails closed with a configuration error and never falls
  back to the live service.
- With them unset, Alga talks only to `https://api.rmm.mspbackups.com` and
  `https://api.mspbackups.com`.

## Wire surface

| Route | Behaviour |
| --- | --- |
| `GET /api/v1/computers/stat/{host,hdd,software,summary}/latest` | The fleet walk. `pageNumber` (from 1), `pageSize` (default 100) and an optional `orderBy` in; `{ items, total, pageNumber, pageSize }` out. A `pageSize` up to 200 is honoured and a larger one is served 50 rows; `maxPageSize` lowers the cap, and `pageSize` echoes the size served. `orderBy=hid` (or `header.hid`, any case) sorts by the HID string as published; any other field answers 500. Without `orderBy` rows come in seed order, which the `unstable-order` fault moves between requests. Each row is `{ id, time, header: { hid, computerName }, data: [...] }`. Computers with `null` software are left out of the software walk |
| `GET /api/v1/computers/:hid/stat/{host,hdd,software,summary}/latest` | One computer as `{ aggregations: [], data: [row], total }`. The HID must be sent exactly as published; any other casing or bracing answers 404, as does an unknown HID. A known computer with nothing of that kind answers with an empty `data` |
| `POST /api/Provider/Login` | JSON `{ UserName, Password }` in, `{ access_token }` out, valid for 3600 s. Wrong credentials answer 401 and a malformed body answers 400 |
| `GET /api/Companies` | Every company, unpaged |
| `GET /api/Computers/:offset/:count` | Paged in the path; `{ Computers, Count }`, where `Count` is the full listing size. Each row is `{ ComputerHID, ComputerName, ComputerDisplayName, CompanyId, CompanyName, OSTypeString, HasBackupApp, Apps: [{ ApplicationId, Version, Online }] }`, with the host name in both name fields. Lists every computer; a computer without a company has `null` `CompanyId` and `CompanyName`. `OSTypeString` is `windows`, `apple` or `linux`, and `ApplicationId` is `rmm`, `backup` or `ra`. `configure backupPlatforms=windows` lists only Windows computers that have a company |
| `GET /api/Licenses` | Synthetic license rows. `isAvailable=true` returns only the untaken ones |
| `GET /api/Users` | Every user with `Company` (the company name) and `DestinationList` rows; `CurrentVolume` and `SpaceUsed` are bytes, as live, and `SpaceUsed` is the sum of the user's `CurrentVolume` |
| `GET /api/Accounts` | Storage accounts with their `StorageType` string |
| `GET /api/Packages` | Two synthetic packages, one disabled |
| `PUT /api/Billing/Details` | `{ UserID, Date }` in; `{ TotalBackupBytes, TotalRestoreBytes, UserID, UserDetailList }` out for that user's rows in `Date`'s month, which may name accounts `GET /api/Accounts` does not list. A month without rows answers an empty list. `Date` is `yyyy-MM-ddTHH:mm:ss` with an optional offset; an empty or missing `Date` selects the current UTC month, as the vendor documents. A missing `UserID` or a malformed `Date` answers 400, an unknown user 404 |
| `PUT /api/Billing` | `{ CompanyName, Date }` in; `BillingModels` out for that company's users (every user when the name is empty). A user with no rows that month has no `StatisticBilling` row, as live. `AverageSpace` sums the user's rows on listed accounts; costs are synthetic zeros |

Both `PUT` reports are filtered reads and change no state.

HID formats follow MSP360 on both APIs: Windows computers are published
upper-cased and braced, other platforms bare and lower-cased. The Backup
`ComputerHID` is the same string as the RMM `header.hid`.

Authentication:

- **Agent API:** needs `Authorization: Bearer <RMM token>`. A request that
  carries a `Token` header is refused.
- **Backup API:** needs the login token in exactly one header,
  `Authorization: Bearer <token>` (the default, as MSP360 accepts) or
  `Token: <token>`. `configure backupAuthHeader` chooses which one, and the
  other is refused.
- A missing, unknown, revoked or expired token answers 401.

Error bodies:

- **Agent API:** ProblemDetails, `{ type, title, status, detail }`.
- **Backup API:** `{ message }`.

## Controls

```bash
alias algasim='node packages/emulators/host/dist/cli.js'

algasim state  msp360 hosts
algasim seed   msp360 company -p '{"name":"Acme Rockets"}'
algasim seed   msp360 computer -p '{"companyId":"<company id>","info":{"computerName":"WS-900","osName":"Windows"}}'
algasim action msp360 host-offline -p '{"hid":"00000000-0000-4000-800a-000000000001"}'
algasim action msp360 configure -p '{"backupPlatforms":"windows","maxPageSize":5}'
algasim clock  advance 1h
algasim action msp360 update-host -p '{"hid":"00000000-0000-4000-800a-000000000001","patch":{}}'
```

| Kind | Name | What it does |
| --- | --- | --- |
| action | `configure` | Sets the RMM token and its lifetime in seconds from this call (`null` never expires), the Backup username and password, and the Backup header mode (`Bearer`, the default, or `Token`). Also sets `backupPlatforms` (`all`, the default, or `windows`) and `maxPageSize` (default 200) |
| action | `revoke-tokens` | Every Backup login token answers 401 from now on. The RMM token is configured, not exchanged, so rotate or expire it with `configure` |
| seeder | `company` | Adds a company, with an optional `id`; `count` adds many. Names may repeat, which is the ambiguous-name case |
| action | `rename-company` | Renames a company: the rename a rediscovery must survive without losing its client mapping |
| action | `remove-company` | The "customer left" path. The company's computers stay in the RMM fleet and in the Backup listing, without a company |
| seeder | `computer` | Adds a computer. `info` needs `computerName` and `osName`. Optional: `hid`, `companyId`, `backupListing` (`windows`; `extended`, left out of a Windows-only listing; or `none`, never listed), `apps` (default `["rmm"]`), `statTime`, `disks`, `software` and `summary`; `count` adds many |
| action | `host-offline` / `host-online` | Flips host and summary state, stamping a new sample. `sampleMinutesAgo` backdates the offline sample |
| action | `set-pending-reboot` | Sets summary `pendingReboot` to `true`, `false` or `null` |
| action | `set-smart-state` | Sets the summary SMART state string, such as `Ok` or `Critical`, or `null` for unknown |
| action | `set-patch-state` | Sets `updatesInfo.availableUpdatesCount`, and optionally its status |
| action | `update-host` | Patches any part of a computer. `summary.alerts: []` clears its alerts, and an empty patch only stamps a new sample |
| action | `remove-host` | Drops a computer from every listing |
| seeder | `software` | Replaces one computer's software rows. `null` leaves it out of the software walk |
| seeder | `alert` | Adds a summary alert, live by default |
| seeder | `user` | Adds a Backup user to a company by name, with optional `destinations` |
| action | `set-license-rows` | Replaces every license row. Ids must be unique |
| action | `set-storage-accounts` | Replaces the storage accounts and their `StorageType` strings |
| action | `set-user-destinations` | Replaces one user's `DestinationList` |
| action | `set-billing-details` | Replaces one user's Billing/Details rows for one month (`YYYY-MM`). `SizeBackup` may be omitted; `rows: null` leaves the user with no rows that month |
| fault | `rate-limit` | The next N requests on either API answer 429 with `Retry-After` |
| fault | `operation-fault` | Fails one operation N times, with any status and that API's error body. Takes an operation (e.g. `GET /api/Computers/:offset/:count`), a trailing-`*` prefix or `*` |
| fault | `slow-stat` | Delays fleet and per-HID stat responses by N ms, for every kind or only the listed ones |
| fault | `total-drift` | Fleet `total` and Backup `Count` grow from the second page onwards |
| fault | `duplicate-ids` | Every page after the first repeats the first row |
| fault | `unstable-order` | The default fleet order moves by one row on every request, as MSP360's does, so offset paging repeats some HIDs and skips others. `orderBy=hid` is unaffected |
| fault | `malformed-page` | Fleet `items` and Backup `Computers` come back as a string |
| fault | `backup-listing-windows-only` | Narrows the Backup listing to Windows computers with a company even with `backupPlatforms=all` |
| fault | `hid-shape-mismatch` | Serves the published flat stat rows, without the HID envelope |

**How samples move.** A row's `time` is that computer's latest hourly sample.

- Every state action and `update-host` stamps a new sample at the virtual
  clock's current time. `update-host` can set `statTime` instead.
- The `software` and `alert` seeders do not stamp a sample, because they are
  not hourly statistics.
- `algasim clock advance` moves the clock that stamps samples and expires
  tokens. It does not age the samples that already exist.

**Grace periods.** Alga measures condition grace on these sample times, and
restarts it when two samples are further apart than its evidence gap. A single
`clock advance 25h` therefore never crosses the 24-hour offline grace. To walk
a grace period, repeat `clock advance 1h` followed by an empty `update-host`.

State views:

- `config`: secrets masked, plus the RMM token expiry and live Backup sessions.
- `companies`
- `hosts`: one row per computer, with its company, Backup listing, apps, sample
  time, states and alert counts.
- `faults`
- `storage`: users with their company name and destination bytes, storage
  accounts, the months that have Billing/Details rows and the license count.
  Contact fields are left out.

## Tests

- Wire contract: [`tests/rest.test.ts`](tests/rest.test.ts). Covers both
  authentication schemes, ordered and unordered fleet walks, per-HID reads,
  the Backup listing and its paging, licenses, users, storage accounts, the
  month-keyed billing reports,
  sample stamping and every fault.
- Scenario: [`tests/scenario.test.ts`](tests/scenario.test.ts). Runs the
  lifecycle scenario on an isolated host, repeats it after a reset, and checks
  that every control it needs is discoverable.
- Full lifecycle scenario:
  [`../suite/scenarios/msp360-host-lifecycle.yaml`](../suite/scenarios/msp360-host-lifecycle.yaml).
- Run emulator tests with `npm test --workspace=@alga-psa/emulator-msp360`.
- Alga's MSP360 API-client test:
  [`msp360EmulatorApiClient.integration.test.ts`](../../../ee/server/src/__tests__/integration/msp360EmulatorApiClient.integration.test.ts).
  Run it with
  `npm test --workspace=sebastian-ee -- --run src/__tests__/integration/msp360EmulatorApiClient.integration.test.ts`.
- Alga's focused unit tests:
  [`ee/server/src/__tests__/unit/integrations/msp360/`](../../../ee/server/src/__tests__/unit/integrations/msp360/).
  Run them with
  `npm test --workspace=sebastian-ee -- --run src/__tests__/unit/integrations/msp360`.
