# dsh-lan-access

A DeepSeek Harness Web plugin that adds an explicit local IP selection and **LAN access** toggle to Settings → General. Requires Node.js 22.19+ or 24+.

> **Tested with [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `v0.4.0-rc.1`** — `engines.dsh: ^0.4.0-alpha.1` (DSH peers `^0.4.0-alpha.1`), whose prerelease-aware matching admits `v0.4.0-alpha.1` through `v0.4.0-rc.1`, the `0.4.0` release and later `0.4.x` patches.

- **On** — binds one selected IPv4 or IPv6 address assigned to this machine. Other devices can use that address; the loopback listener is replaced.
- **Off** — binds `127.0.0.1` (loopback only).
- Wildcard addresses such as `0.0.0.0` and `::` are never used. Loopback, scoped IPv6, link-local IPv4/IPv6 (`169.254.x`, `fe80::/10`), and OS-reported temporary/deprecated IPv6 privacy addresses are excluded from the selector, so it lists only usable LAN endpoints; IPv4 addresses come first.

## Migrating saved LAN settings

An older `$DSH_HOME/lan-access.json` containing only `{"enabled": true}` starts on loopback and reports that an address must be selected. The file remains unchanged until you apply a setting. Open the local GUI, select a local IP in Settings → General, and enable LAN access again.

The saved format is `{"enabled": true, "bindHost": "192.168.1.7"}`. If that address is no longer assigned to the machine (DHCP moved it, an adapter was removed, or you changed networks), the plugin still enables on loopback and reports that the saved address needs a new choice. The file and the saved address stay unchanged until you select an available address and apply; the listener never silently exposes a different interface. This recovery needs no manual file edit.

## Screenshots

The DSH web GUI opened from another machine on the same network
(`http://192.168.0.101:3080`):

![DSH web GUI opened over LAN](assets/lan-access-gui.png)

The **LAN access** toggle in Settings → General, showing the address other
devices can open:

![Settings → General LAN access toggle](assets/lan-access-settings.png)

## How it works

| Half | File | Role |
| --- | --- | --- |
| Host | `src/index.ts` | Owns a plugin-local persisted flag (`$DSH_HOME/lan-access.json`), the fenced `/lan-access` JSON route (GET state / POST set), a `/lan-access/handoff` route (loopback or the currently bound origin only) that mints the tokenized target URL before the rebind (the launch token comes from the Token provider's `webserver/entry-url` advertisement), the bind controller, and the `lanAccess` bind-host snapshot. The plugin restarts the webserver fiber itself only when the bind differs, using `fiber.update(config, noSave)`: the no-save path keeps the composed tree out of `cordis.yml`, which would otherwise trigger an HMR subtree reload. The bundle patch does not override the webserver row, and the restart runs outside any HMR transaction's async context — see [HMR-safe bind changes](#hmr-safe-bind-changes). |
| Client | `src/client/` | Registers the General-settings row (`settings.general.item`, order 15) with a native-styled switch, the concrete IPv4/IPv6 selector, the bound listener URL and copy button, and zh/en copy. A same-origin restart is polled; when the bind moves away from the current origin (which can never reconnect) the row navigates to the tokenized new address automatically, replacing the stuck DSH reconnect loop. |

The route fence accepts loopback, the listener's concrete bind IP, or the deployment's trusted authorities read live from the connection row's resolved config. Cross-site requests are refused.

### HMR-safe bind changes

Enabling or disabling this bundle runs inside an `hmr.runExclusive` transaction
that recomposes the profile. A webserver started (or restarted) in that
transaction inherits the transaction's `AsyncLocalStorage` context, so every
later request handled by that listener carries it too. The next settings write
or Plugin Manager toggle would then call `hmr.runExclusive` from inside the
captured transaction and fail with **“HMR transactions cannot be nested”** —
leaving the plugin impossible to enable or disable from the GUI.

The plugin avoids that in two ways:

- The bundle patch inserts only its own row. It deliberately does **not**
  override the webserver row's `host`: such an override would make the Loader
  restart the listener inside the enable/disable transaction before the plugin
  could intervene.
- The plugin performs its own bind restart with `fiber.update(config, noSave)`
  wrapped in `hmr.executing.exit(...)`, which runs the update with the HMR
  transaction context cleared. The listener is therefore created with a clean
  async context. Removing the plugin schedules a loopback restore after the
  disposing Loader update finishes, unless a newer mount (HMR replacement) has
  taken over.

`executing` is a runtime member of the HMR service (TypeScript-private in
`@deepseek-ai/dsh-hmr`). The plugin feature-detects it and falls back to a plain
update when a harness build does not expose it; on those builds a
profile-recomposition still uses the Loader's own restart path.

## Install from GitHub

The built artifacts (`lib/`) are committed, so installation needs no build
step and no modification of the DeepSeek Harness checkout:

```sh
# From GitHub
dsh plugin --profile web add git+https://github.com/nonmean/dsh-lan-access.git

# ...or clone and install the local checkout (link: keeps your rebuilds live)
git clone https://github.com/nonmean/dsh-lan-access.git
dsh plugin --profile web add link:/path/to/dsh-lan-access

# Restart the GUI
dsh web
```

The install appends `dsh-lan-access` to `dsh.profile.bundles`; its
`dsh.bundle.patch` inserts the host row and nothing else. The plugin binds the
webserver from its own apply/controller instead of patching the webserver row,
so enabling and disabling the bundle never restarts the listener inside an HMR
transaction (see [HMR-safe bind changes](#hmr-safe-bind-changes)). The client
half is picked up by the client-modules scanner automatically. **No harness change is required
for the core feature** — the toggle, the LAN bind, and the live /api trust
fence all ship inside the plugin.

> **Local development** — rebuild with `pnpm build` (or `npm run build`)
> after changing `src/`, then reinstall/restart. The repo's `node_modules`
> mirrors the DSH profile's package farm (TypeScript/tsdown come from the
> harness checkout).

> **Migrating from a manual patch** — remove any `webserver` `host: 0.0.0.0`
> override from the profile's `cordis.patch.yml` (and the bundle patch layers)
> so the plugin is the single owner of the bind host.

## Use

1. Open the local GUI and go to **Settings → General**.
2. Select one available local IPv4 or IPv6 address and enable **LAN access**. To change the address while it is on, pick another address in **Bind address**: the listener rebinds and the page follows the handoff automatically.
3. The listener restarts on the selected address. The page on the old origin loses it, so the row first asks the handoff route for a tokenized target URL, then navigates there automatically: the launch token is exchanged for the new authority's session cookie and the app reconnects for real (no "Reconnecting…" loop). If the handoff is unavailable, the row falls back to showing the new address as a link. A fresh browser still needs the launch token printed by DSH; the displayed URL does not include it. HTTPS listeners retain TLS and use HTTPS URLs; IPv6 literals use brackets.

   The handoff token is the process launch token that the harness's Token
   provider (`@deepseek-ai/dsh-host-authentication-token`, part of the
   standard Web composition) advertises through `webserver/entry-url` when
   the app becomes ready; the plugin keeps it and appends it to the LAN URL.
   A composition without that row, or a plugin first mounted later by an HMR
   toggle, has no token until the next `dsh web` — the row then falls back
   to the link.

4. To return to loopback, disable LAN access and open the local address. Disabling from another machine disconnects it.

The selected address is retained when LAN access is disabled. If the saved address is no longer on this machine (DHCP moved it, an adapter was removed), the plugin still enables on loopback and the row asks for a current address; the saved setting is kept until you choose one. The plugin also supplies a `crypto.randomUUID` polyfill for plain-HTTP LAN pages. The bind controller preserves the resolved listener's port, TLS and compression settings during a toggle: it copies the live fiber config and changes only `host`, so custom listener settings from later patch layers stay intact.

## Limitations

- **Disabling from a remote machine cannot reconnect that page.** The listener
  returns to `127.0.0.1`, which only exists on the server machine, so the
  remote tab keeps retrying a dead origin. Re-enable from the server machine
  (or the loopback page); the row states this when it applies.
- **The automatic handoff needs the served origin.** The process launch token
  is minted into the target URL only for the loopback page or a page served
  from the address currently bound, so it never leaks to another LAN authority.
  A bind change started from a trusted hostname alias falls back to the plain
  address link, and you must supply the launch token printed by `dsh web`.
- **The handoff needs the Token provider's advertisement.** The token is
  captured once per process, when the app becomes ready; a profile that does
  not mount `@deepseek-ai/dsh-host-authentication-token` (or a plugin mounted
  after that point) cannot mint a URL for the new authority, and the row
  shows the plain address link instead.
- **A fresh browser on the new origin needs the launch token.** The URL shown
  in the row omits `?token=`, by design. The automatic handoff carries it only
  for the page that performed the switch.
- **One concrete address, never a wildcard.** The listener binds exactly one
  selected IPv4/IPv6 address; `0.0.0.0`, `::`, link-local, and OS-temporary
  IPv6 addresses are never offered. Selecting a new address rebinds to that
  single interface.
- **Other tabs on the old origin do not follow.** Only the page that toggles
  navigates to the new origin. Any other tab still open on the old address
  keeps retrying until it is refreshed at the new address or closed.
- **A saved address that disappears fails visibly.** If the machine loses the
  selected interface (network change, VPN drop, IPv6 privacy rotation), startup
  refuses the bind instead of falling back to another interface. Set
  `"enabled": false` in `$DSH_HOME/lan-access.json`, restart locally, and
  reselect an available address.

## Upgrading from 0.1.x

Version 0.6.0 runs on DeepSeek Harness `v0.4.0-rc.1` (`engines.dsh`
`^0.4.0-alpha.1`, DSH peers `^0.4.0-alpha.1`, admitted on the `0.4.0` line).
The harness gates each bundle by `engines.dsh` when present, else by its DSH
peer ranges, so this release is skipped on older harnesses — install the
plugin version that matches the harness you run (0.5.0 was the `0.3.0`
line, 0.4.1 was the `0.2.1`–`0.2.3` line, 0.3.0 was `0.2.1`, 0.2.0 was
`v0.1.7-rc.2`). On the `0.4.0` line, upgrade in place:

A full upgrade needs both halves (host + client) and a `dsh web` restart. The
host half now owns its persistence, so the harness settings namespace is no
longer used:

- The toggle value moved to `$DSH_HOME/lan-access.json`. The old
  `lan-access:` section in `~/.dsh/settings.yaml.imported` is not read; flip
  the switch once after upgrading.
- Reinstall (or rebuild `lib/`) so the host and client halves match; the
  client bundle is cached until the next `dsh web`.

## Remote Settings pages and workspace — no harness change needed

Everything the plugin serves works from a LAN browser with **zero
modification of the DSH checkout**:

- **The current `/api` gateway trusts the served LAN authority**, so the
  configuration plane (`settings.*`, `credentials.*`) reaches the host
  directly — the Host/Origin fence admits the LAN host and the ordinary
  browser-session auth authenticates it. The Models page provider directory,
  the Plugins configuration cards, and the Language/Appearance rows therefore
  work remotely with no extra hop.
- **On non-loopback origins the client settings persistence degrades to
  memory mode** (surfaces render empty). The browser bundle widens
  `connection.isLoopback` to "loopback OR served LAN authority" at runtime.
  The client entry injects `connection` and is marked
  `dsh.client.immediately`, so its bundle is prefetched and its `apply`
  runs right after the connection row provides the handle — before any
  settings surface (which waits on `remote`) reads
  `remote.$host.isLoopback`. That `inject`-ordered widening is what keeps
  the scope in host mode on a LAN page: without it, a surface that binds early
  sees the unpatched `isLoopback` and its persistence stays memory-mode — the
  plugin configuration cards render nothing.
- **`crypto.randomUUID` does not exist on plain-HTTP LAN origins.** The
  bundle installs a `getRandomValues`-based polyfill (same CSPRNG).

### Harness compatibility (v0.4.0-rc.1)

The `0.2.1` line added a plugin admission gate: before a profile imports a
bundle, DSH checks the bundle's declared DSH requirements against the single
runtime version and skips the bundle when any declared range does not match
(prereleases participate in range matching); with an `engines.dsh` range
present, that range alone decides and DSH peers are ignored. A plugin that
declares only an older harness line is therefore silently dropped at startup
with a `skipping profile bundle` line, and the Plugin Manager reports it as
`incompatible-version`. This release declares `engines.dsh: ^0.4.0-alpha.1`
and every DSH peer `^0.4.0-alpha.1`, which admits `v0.4.0-alpha.1` through
`v0.4.0-rc.1`, the `0.4.0` release and later `0.4.x` patches, and excludes
the `0.3.x` line that 0.5.0 served. The concrete-IP bind also calls
`webServer.getOrigin()` (0.2.1-alpha.3+), so the range stays above it.
The host and client contracts it consumes (`webServer`, `settings`,
`credentials`, `loader`, `connection`, `slots`, `locale`, and the
`settings.general.item` slot) are current for `v0.4.0-rc.1`, so neither
bundle changes for this release and `lib/` needs no rebuild.

### 0.4.0-rc.1 upgrade notes

No upgrade guide from `v0.4.0-alpha.1` to `v0.4.0-rc.1` reaches a surface
this plugin serves:

- `v0.4.0-alpha.1` guides (the step to `v0.4.0-alpha.2`) cover the agent
  carrier removal, auxiliary models, compaction pressure trigger, Cordis
  associated service keys and event options, JobRegistry detach, file-preview
  removal, the pi-ai 1.11 model catalog, subagent parent options, and
  Workspace client environments/environment storage/identity by id. This
  plugin uses no associated service keys or removed exports, and its sole
  `ctx.on` call already passes `{ global: true }` as its options object.
- `v0.4.0-alpha.2` guides (the step to `v0.4.0-alpha.3`) cover
  `ctx.agents.create()` replacing `ctx.agentLoop.create()`, client commands,
  conversation scroll marks, the `std:timer` service rename, Computer Use
  helper builds, Workspace Files `WorkspaceLocation`, Forge service domains,
  the input trigger, PTC execution mode removal, session search endpoint and
  service changes, subagent forks, the team menu default, transcript width
  variables, and workspace stop session ids. None touches the plugin's
  services, routes, client slot, or stored state; it injects neither `timer`,
  `agentLoop`, `sessionSearch`, `ptc`, Workspace Files, nor Forge.
- `v0.4.0-alpha.3` has one guide (the step to `v0.4.0-rc.1`):
  `llm-type-map-declarations` moves TypeScript module augmentations to
  `@deepseek-ai/dsh-llm/types`. This plugin imports no `dsh-llm` package and
  declares no LLM map entries, so runtime and type checking are unaffected.

The consumed package APIs themselves are unchanged across the release delta:
`dsh-host-webserver`, `dsh-settings`, `dsh-credentials`, `dsh-client-locale`,
`dsh-client-ui-slots`, and `dsh-client-connection` only received version
bumps, apart from a type-only `Context.connection` merge declaration added in
`dsh-client-connection`; `dsh-hmr` internally switches its injected timer key
to `std:timer` without changing its transaction API. Type checking, the test
suite, and a rebuild against `v0.4.0-rc.1` all pass, and `lib/index.js`,
`lib/client.js`, and `lib/client.js.map` stay byte-identical, so `lib/` needs
no rebuild.

### 0.4.0-alpha.1 upgrade notes

No upgrade guide from `v0.3.0-rc.4` or `v0.4.0-alpha.1` reaches a surface
this plugin serves:

- `v0.3.0-rc.4` guides cover the credentials entry being required at startup,
  Agent factory start/resume, the `agent/request-finish` event, compaction
  policy fields, Computer Use options, the worktree panel split, Session
  directories, persistence deletion members, SSH connect timeouts, subagent
  results, and the native/PTC tool registry. The credential store is already
  part of the standard Web composition; this plugin only reads
  `ctx.credentials` through its fenced RPC helper.
- `v0.4.0-alpha.1` guides cover associated Cordis service keys moving to
  `:` (`remote:<namespace>`, `connection:authentication`,
  `uiSession:sessionStatus`), `ctx.on()`/`ctx.once()` taking an
  `EventOptions` object, auxiliary models, Workspace environments/id-based
  schedules, and several package-specific removals. This plugin uses no
  associated service keys, and its sole `ctx.on` call already passes
  `{ global: true }` as the options object.

The consumed package APIs themselves are unchanged across the release delta:
the webserver, settings, credentials, client locale, ui-slots, and client
connection interfaces this plugin reads only received version bumps (the
connection change is the internal `connection:authentication` rename). The
Cordis listener-options and associated-key changes are compatible with the
current code, so `lib/index.js` and `lib/client.js` stay byte-identical.

### 0.3.0 upgrade notes

DSH `v0.3.0-rc.1` collects the breaks of the `v0.2.3-alpha.3`,
`v0.2.3-alpha.4`, and `v0.3.0-alpha.1` upgrade guides. None of them reaches a
surface this plugin serves: chat node presentation, `ctx.emit` error
aggregation, Session data/state APIs, Forge viewer queries, the
`sessionPanelActivities` rename, and the removed `client-ui-rewind` bundle
are outside it, and the services consumed here — `webServer` (`register`,
`getOrigin`, `host`/`port`/`protocol`), `loader` entries and `fiber.update`,
`settings`, `credentials`, the client `connection.isLoopback` handle,
`slots`, and `locale` — kept the same shape. `WebRoute` gained an optional
`auth` rule that defaults to required, which this plugin's routes already
satisfy (they run behind the authenticated browser session and their own
Host/Origin fence). The client shell's platform-module table is also
unchanged (`react`, `react/jsx-runtime`, `react-dom`, `@deepseek-ai/cordis`,
the client store, and the ui-slots/primitives/dockkit packages), so
`lib/client.js` rebuilds byte-identically.

One break does land in this dependency line and is fixed in 0.5.0: the 0.2.2
connection auth rework removed `connection.authenticatedUrl`, so the loopback
handoff had been minting no URL at all (the route answered 500 and the row
fell back to the plain link). The Token provider now publishes its signed
entry URL through `webserver/entry-url`; the host captures that process
launch token at the advertisement and appends it to the LAN target, so the
row navigates across the rebind again. `lib/index.js` changes;
`lib/client.js` does not.

DSH `v0.3.0-rc.2` adds upgrade guides for test Agent registration, Computer
use native-build cleanup, the pi-ai 1.10.0 model catalog, and default image
dimensions. None of them reaches this plugin's surfaces; the host and client
contracts it consumes, and `lib/`, are unchanged.

DSH `v0.3.0-rc.3` adds upgrade guides for per-Session allowed execution hosts
and the `exec-host-policy` rename, workspace folders on execution hosts,
reading Session history through `session/events`, and the workflow/Ralph tool
removal. None of them reaches this plugin's surfaces; the host and client
contracts it consumes, and `lib/`, are unchanged.

DSH `v0.3.0-rc.4` changes no API used by this plugin: the packages behind
`webServer`, `settings`, `credentials`, `loader`, `connection`, `slots`,
`locale`, and `settings.general.item` only received version bumps, so `lib/`
needs no rebuild for it.

### Harness API changes this plugin tracks

The harness replaced its standalone, file-backed settings provider with
profile-backed Config forms in `v0.1.7-alpha.1`, and moved browser-login URL
minting from Connection to the Token provider in `v0.2.2-rc.2`:

- `@deepseek-ai/dsh-settings` dropped `settings.register(ns, schema)` /
  `SettingsScope` (and the `dsh-settings-file` package) in favour of
  `SettingsForms`, which projects each plugin entry's volatile `Config`. A
  settings write runs inside an HMR transaction (`configEditor.edit` →
  `hmr.runExclusive`) that reconciles the whole profile. Because this plugin
  must restart the web server to change the bind, routing the toggle through
  that plane would restart the server inside the transaction and taint its
  async context. The plugin therefore persists its own flag
  (`$DSH_HOME/lan-access.json`) and restarts the web server fiber directly
  (`fiber.update(config, true)`), outside the transaction context, staying off
  the harness settings plane.
- `@deepseek-ai/dsh-hmr` keeps its transaction context private. The plugin
  reads the runtime `executing` member and calls its `AsyncLocalStorage.exit`
  around the bind restart; the HMR README's contract (configuration watchers
  start outside the active transaction so later notifications can enter the
  queue) is the same requirement applied to a listener restart.
- Connection stopped minting browser-login URLs in the `v0.2.2-rc.2`
  connection-auth rework: `authenticatedUrl` (and `authorizeIndex`) moved to
  `@deepseek-ai/dsh-host-authentication-token`, which publishes its signed
  URL as a `webserver/entry-url` entry instead of through a service method.
  The host half listens for that advertisement, keeps the process launch
  token, and builds the handoff URL for the selected LAN authority itself.
  The advertisement fires once per process (when WebApp becomes ready), so a
  plugin mounted later by an HMR toggle has no token until the next
  `dsh web`; the row then falls back to the tokenized link when the page
  still has one. The capture lives on `globalThis`, so an HMR replacement of
  the module keeps the token it saw.

Earlier, the harness evolved the settings/connection APIs between
`0.1.0-rc.5` and `0.1.5-alpha.1`; the plugin was updated accordingly:

- `@deepseek-ai/dsh-settings` dropped the `settingsNamespace(ns)` helper —
  `settings.register` / `.update` / `.replace` / `.mutate` now take the raw
  namespace string (validated at runtime and by a compile-time guard).
- The client `ConnectionHandle` no longer carries an `api` member — remote
  methods go through `connection.rpc.call('/api', '<ns>/<method>', …)` — so
  the plugin no longer patches `connection.api.settings.*` /
  `connection.api.credentials.*`.
- The `/api` gateway stopped pinning the configuration plane to loopback: it
  now trusts the served LAN authority, so the settings/credentials RPCs reach
  the host directly. The plugin therefore widens `connection.isLoopback` early
  (via `inject: ['connection']` plus a synchronous patch) to keep the client
  settings persistence in host mode on a LAN page; the fenced `/lan-access/rpc`
  proxy is no longer required for the remote Settings surfaces.

Remaining loopback-only (hardcoded in the harness, not patchable from a
plugin): `host.pickDirectory` / `host.openPath` (native dialogs and host
file opens) and `llm.discoverModels` (the Models page "discover" button).
The workspace's own add/browse flow does not need them, and chat file
opens route into the sidebar editor.

## Debug aids

The host exposes `GET /lan-access/diag` (fenced like the other routes) with
the latest browser boot reports: slot-registration counts, whether the
connection patch is active, and the plugin-item slot ledger. During the first
minute after boot the browser also posts a
2-second poll of the Plugins cards' own injected snapshots (`available`
flags), the slot ledger view, and the declared spec — the exact data that
separates "cards gone", "cards abdicated", and "cards present but rendering
null" when a Settings page misbehaves on a remote machine.

## Optional: dsh-better-sidebar compatibility patch

dsh-better-sidebar's trust fence matched the connection row by the wrong
name and read the raw `!!js` config, so its panels (explorer / editor /
terminal / git) only ever accepted loopback. The repo ships the fix as a
profile-level pnpm patch (no harness change):

```sh
./scripts/install-patches.sh web
```

This copies `patches/dsh-better-sidebar.patch` into the profile's
`patches/` directory, registers it under `patchedDependencies` in
`pnpm-workspace.yaml`, and runs `pnpm install`.

## Security notes

- Default is **off** (loopback). The DSH launcher itself refuses
  `--host 0.0.0.0` for the same reason: the listener exposes the agent's tools to the selected network. Only enable it on a trusted network.
- The toggle is only reachable through the fenced route, and disabling from a
  remote machine cuts that machine off (expected — re-enable locally).
- `/lan-access/handoff` returns the process launch token, so it accepts only
  the loopback Host or the address currently bound by the listener: any other
  LAN authority is refused and cannot mint a cookie for another authority.
- The bind survives plugin reloads and patch re-applies; a full process
  restart re-applies the persisted value at boot.

## Development

```sh
pnpm build        # tsdown: lib/index.js (host) + lib/client.js (browser bundle)
pnpm typecheck    # tsc --noEmit
pnpm test         # after build: address validation and controller regressions
```

The client bundle is a `__ModuleLoader__.load` closure-factory artifact (same
format as the DSH monorepo's tsdown client preset); only the frozen
platform-module table words stay external. After changing client code, rebuild
and restart `dsh web` (the client-modules package metadata cache expires only
on restart).
