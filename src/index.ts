/** LAN-access controller with a persisted, explicitly selected local bind address. */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SettingsConflictError } from '@deepseek-ai/dsh-settings'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import { availableAddresses, selectAddress, listenerUrl, temporaryAddresses } from './bind-address.ts'

/** Bind host values the webserver schema accepts. */
export type LanAccessHost = string

/** File name of the plugin-owned persisted state under the harness home. */
export const LAN_ACCESS_STATE_FILE = 'lan-access.json'

/** The plugin's persisted state (owned by the plugin, not the settings plane). */
export interface LanAccessPersistedState {
  /** Whether the selected local interface should be exposed. */
  enabled: boolean
  /** Selected concrete local interface address. */
  bindHost?: string
}

/**
 * Absolute path of the plugin's state file. Prefers the harness-provided
 * `dshHomePath` helper (present under the web boot) and falls back to
 * `$DSH_HOME` / `~/.dsh` for bare compositions and tests.
 */
function lanAccessStatePath(ctx: Context): string {
  const dshHomePath = ctx.get('dshHomePath') as ((...segments: string[]) => string) | undefined
  if (typeof dshHomePath === 'function') return dshHomePath(LAN_ACCESS_STATE_FILE)
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, LAN_ACCESS_STATE_FILE)
}

/** Read plugin-owned settings. Only a missing file uses the disabled default. */
function readPersistedState(ctx: Context): LanAccessPersistedState {
  let text: string
  try {
    text = readFileSync(lanAccessStatePath(ctx), 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { enabled: false }
    throw error
  }
  const raw: unknown = JSON.parse(text)
  if (raw === null || typeof raw !== 'object' || !('enabled' in raw) || typeof raw.enabled !== 'boolean'
    || ('bindHost' in raw && typeof raw.bindHost !== 'string')) {
    throw new Error(`LAN access: invalid state in ${lanAccessStatePath(ctx)}; expected { enabled: boolean, bindHost?: string }`)
  }
  return { enabled: raw.enabled, ...('bindHost' in raw && typeof raw.bindHost === 'string' ? { bindHost: raw.bindHost } : {}) }
}

/** Persist the selected address and enabled flag in the plugin-owned file. */
function persistState(ctx: Context, state: LanAccessPersistedState): void {
  const path = lanAccessStatePath(ctx)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n', 'utf8')
}

/** One webserver service slice this plugin reads. */
export interface LanAccessWebServer {
  readonly host: LanAccessHost
  readonly port: number | undefined
  readonly protocol: 'http:' | 'https:'
  getOrigin(): string
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** One loader entry slice this plugin reads (the connection row's config). */
export interface LanAccessLoaderEntry {
  /** Fully-qualified entry id (group-prefixed; the address for loader.update). */
  id: string
  options: { name: string; config?: unknown }
  /** The entry's live fiber; its config is the post-interpolation resolved value. */
  fiber?: {
    /** Lifecycle state (Cordis FiberState); ACTIVE is 2 at runtime. */
    state?: number
    config?: unknown
    /** Restart this fiber with new config; `noSave` suppresses a tree write-back. */
    update?(config: unknown, noSave?: boolean): void | Promise<void>
  }
}

/** The loader service face (structural subset of the cordis-plugin-loader tree). */
export interface LanAccessLoader {
  entries(): Iterable<LanAccessLoaderEntry>
  update(id: string, options: { config?: unknown }): Promise<void>
}

/**
 * The Cordis event face used to observe the token provider's advertisement.
 * `webserver/entry-url` is declared by `@deepseek-ai/dsh-host-webserver`, which
 * this package consumes structurally rather than by import.
 */
export interface LanAccessEventContext {
  on(
    name: 'webserver/entry-url',
    listener: (baseUrl: string, entries: readonly unknown[]) => void,
    options: { global: boolean },
  ): () => unknown
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    loader: LanAccessLoader
    webServer: LanAccessWebServer
    /** The live bind-host source the webserver row's `host` expression reads. */
    lanAccess: LanAccessBindService
  }
}

/**
 * The bind-host source service: a read-only snapshot of the setting the bind
 * controller converges to. It no longer appears in the webserver row's config;
 * it remains available to diagnostics and to profile patches that want to
 * mirror the current target.
 */
export interface LanAccessBindService {
  /** The host the webserver should bind, from the persisted setting. */
  readonly host: LanAccessHost
}

/** Stable Cordis plugin name (the loader row mounts this package). */
export const name = 'dsh-lan-access'

/** Services required before mounting: the loader tree (for the webserver row and the connection row's trusted hosts). */
export const inject = ['loader']

/** The webserver row's plugin name (matched by name — its entry id is group-prefixed). */
const WEBSERVER_PLUGIN = '@deepseek-ai/dsh-host-webserver'

/** The connection row whose resolved `trustedHosts` the /api fence uses. */
const CONNECTION_ROW = '@deepseek-ai/dsh-client-connection'

/** Request-body size bound of the POST write (defense against unbounded reads). */
const MAX_BODY_BYTES = 64 * 1024

/** An HTTP failure with a wire code and status. */
class LanAccessHttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

/* ── browser-trust fence (behaviorally identical to the /api gateway's fence
   in @deepseek-ai/dsh-client-connection; helpers restated because the package
   does not export them and this plugin must not depend on its internals).
   Host-header loopback or a configured trusted authority passes; cross-site
   browser markers refuse. This is a DNS-rebinding / cross-site defense, not
   authentication. */

function header(headers: IncomingMessage['headers'], name: string): string | undefined {
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

/** Normalized URL of a Host-header authority, or undefined when unparsable. */
function parseAuthority(authority: string): URL | undefined {
  try {
    return new URL(`http://${authority}`)
  } catch {
    return undefined
  }
}

/** Whether a normalized URL hostname names the local loopback authority. */
function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** Canonical authority form: hostname, or hostname:port when a port was written. */
function canonicalAuthority(entry: string, entryUrl: URL): string {
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`https://${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

/** Whether the request authority matches a trustedHosts entry (exact or port-less). */
function isTrustedAuthority(hostUrl: URL, trustedHosts: readonly string[]): boolean {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/** Decide whether one request may reach the plugin route. */
function isTrustedApiRequest(req: IncomingMessage, trustedHosts: readonly string[], bindHost?: string): boolean {
  const host = header(req.headers, 'host')
  if (host === undefined) return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === undefined) return false
  const bindHostname = bindHost === undefined ? undefined : new URL(listenerUrl(bindHost, 80, false)).hostname
  if (!isLoopbackHostname(hostUrl.hostname) && hostUrl.hostname !== bindHostname && !isTrustedAuthority(hostUrl, trustedHosts)) return false
  if (header(req.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = header(req.headers, 'origin')
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/* ── /lan-access route ──────────────────────────────────────────────────── */

/** Wire state of the LAN-access feature. */
export interface LanAccessState {
  /** Whether the webserver is up (false while booting). */
  ready: boolean
  /** The persisted enabled flag. */
  enabled: boolean
  /** The current webserver bind host. */
  host: LanAccessHost | null
  /** The current webserver port. */
  port: number | null
  /** Whether a bind change is currently being applied. */
  pending: boolean
  /** Selectable concrete local interface addresses. */
  addresses: string[]
  /** Saved interface selection, including while disabled. */
  bindHost: string | null
  /** Existing enabled settings need an explicit address before exposure. */
  migrationRequired: boolean
  /** The LAN URL to open from other devices, when one is served. */
  url: string | null
}

/** Read the connection row's resolved trusted authorities, live. */
function trustedHostsOf(loader: LanAccessLoader): string[] {
  for (const entry of loader.entries()) {
    if (entry.options.name !== CONNECTION_ROW) continue
    // Prefer the fiber's RESOLVED config (the post-interpolation value the
    // /api fence itself reads): the composed row carries
    // `trustedHosts: !!js ctx.webStartup.trustedHosts`, which only the
    // connection fiber may evaluate. The listener bind IP is accepted separately from these authorities.
    const fiberConfig = (entry as { fiber?: { config?: unknown } }).fiber?.config as
      { trustedHosts?: unknown } | undefined
    const raw = fiberConfig?.trustedHosts
    if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string')
    return []
  }
  return []
}

/** Read a bounded JSON request body. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buffer.length
    if (total > MAX_BODY_BYTES) {
      throw new LanAccessHttpError('payload-too-large', 'request body too large', 413)
    }
    chunks.push(buffer)
  }
  if (total === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new LanAccessHttpError('bad-request', 'request body is not valid JSON', 400)
  }
}

/** Write one JSON response (the socket may die mid-rebind; never throw). */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  } catch {
    /* the request already dropped (webserver restart) — nothing to answer */
  }
}

/* ── settings/credentials RPC proxy ───────────────────────────────────────
   The /api gateway pins the whole configuration plane (settings.*,
   credentials.*) to loopback even on trusted-host deployments. For a
   LAN-served GUI this plugin mirrors the settings + credentials domains on
   its own fenced route (/lan-access/rpc) so the remote Settings surfaces
   (Models provider directory, Plugins cards, Language/Appearance rows)
   work. The proxy reuses the same exposure boundary as the /api gateway:
   model-provider namespaces plus the web/product allowlist, redacted
   values, revision-fenced writes, and the same error codes. It is not a
   bypass — the route sits behind the identical browser-trust fence. */

/** Web-surface settings namespaces the /api proxy exposes (its allowlist mirror). */
const WEB_SETTINGS_NAMESPACES = [
  'agent-loop', 'shell', 'locale', 'permission', 'ui-conversation', 'ui-theme', 'web-search-deepseek',
] as const

/** Product-owned settings namespaces (the api-proxy's product allowlist mirror). */
const PRODUCT_SETTINGS_NAMESPACES = ['ui-onboarding', 'agent-presets'] as const

/** The llm service face used to enumerate configurable provider namespaces. */
interface LanAccessLlmService {
  listConfigurableProviders(): Array<{ settingsNs: string }>
}

/** The settings seam face (structural subset of SettingsProvider). */
interface LanAccessSettingsSeam {
  readonly writable: boolean
  readonly documentPath?: string
  describe(options?: { redactSecrets?: boolean }): unknown[]
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
  replace(ns: string, section: object, expectedRevision?: number): Promise<void>
  mutate(ns: string, ops: readonly unknown[], expectedRevision?: number): Promise<void>
  prepareDocument(): Promise<string | undefined>
}

/** Open one path with the OS default application (Finder/Explorer/xdg-open). */
function openWithSystem(path: string): void {
  if (process.platform === 'darwin') {
    execFile('open', [path], { timeout: 5000 }, () => {})
  } else if (process.platform === 'linux') {
    execFile('xdg-open', [path], { timeout: 5000 }, () => {})
  } else {
    execFile('cmd', ['/c', 'start', '', path], { timeout: 5000 }, () => {})
  }
}

/** The credentials seam face (structural subset of CredentialProvider). */
interface LanAccessCredentialsSeam {
  describe(ref: string): Promise<{ configured: boolean; source?: string; writable: boolean }>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

/** One RPC result envelope (mirror of the /api RpcResult wire form). */
type LanAccessRpcResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }

/** One RPC response envelope; rpcId echoes the request. */
interface LanAccessRpcResponse {
  rpcId: string
  result: LanAccessRpcResult
}

function rpcOk(rpcId: string, value: unknown): LanAccessRpcResponse {
  return { rpcId, result: { ok: true, value } }
}

function rpcErr(
  rpcId: string,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): LanAccessRpcResponse {
  return { rpcId, result: { ok: false, error: { code, message, details } } }
}

/** The settings namespaces this proxy serves — the api-proxy exposure mirror. */
function exposedSettingsNamespaces(ctx: Context): Set<string> {
  const exposed = new Set<string>(WEB_SETTINGS_NAMESPACES)
  for (const ns of PRODUCT_SETTINGS_NAMESPACES) exposed.add(ns)
  const llm = ctx.get('llm') as LanAccessLlmService | undefined
  for (const entry of llm?.listConfigurableProviders() ?? []) exposed.add(entry.settingsNs)
  return exposed
}

/** Map one redacted settings descriptor to its wire view (api-proxy namespaceView mirror). */
function namespaceViewOf(descriptor: {
  ns: unknown
  schema: unknown
  value: unknown
  base?: unknown
  user?: unknown
  applies: string
  revision: number
  secrets?: Array<{ path: readonly string[]; set: boolean }>
}): Record<string, unknown> {
  return {
    ns: String(descriptor.ns),
    schema: descriptor.schema,
    value: descriptor.value,
    ...descriptor.base === undefined ? {} : { base: descriptor.base },
    ...descriptor.user === undefined ? {} : { user: descriptor.user },
    applies: descriptor.applies,
    secrets: (descriptor.secrets ?? []).map(secret => ({ path: [...secret.path], set: secret.set })),
    revision: descriptor.revision,
  }
}

/** settings.update/replace/mutate with the api-proxy exposure + error mapping. */
async function settingsWriteRpc(
  ctx: Context,
  rpcId: string,
  ns: string,
  mode: 'update' | 'replace' | 'mutate',
  section: unknown,
  expectedRevision?: number,
): Promise<LanAccessRpcResponse> {
  const settings = ctx.get('settings') as LanAccessSettingsSeam | undefined
  if (settings === undefined) return rpcErr(rpcId, 'internal', 'settings service is absent')
  if (!exposedSettingsNamespaces(ctx).has(ns)) {
    return rpcErr(rpcId, 'settings-not-exposed', `settings namespace "${ns}" is not exposed to configuration clients`)
  }
  try {
    if (mode === 'update') await settings.update(ns, section as object, expectedRevision)
    else if (mode === 'replace') await settings.replace(ns, section as object, expectedRevision)
    else await settings.mutate(ns, section as readonly unknown[], expectedRevision)
  } catch (error: unknown) {
    if (error instanceof SettingsConflictError) {
      return rpcErr(rpcId, 'settings-conflict', error.message, {
        ns, expected: error.expected, actual: error.actual,
      })
    }
    return rpcErr(rpcId, 'settings-rejected', error instanceof Error ? error.message : String(error))
  }
  const descriptor = (settings.describe({ redactSecrets: true }) as Array<{ ns: unknown }>).find(candidate => String(candidate.ns) === ns)
  if (descriptor === undefined) {
    return rpcErr(rpcId, 'internal', `settings namespace "${ns}" was disposed after the ${mode}`)
  }
  return rpcOk(rpcId, namespaceViewOf(descriptor as Parameters<typeof namespaceViewOf>[0]))
}

/** Dispatch one proxied settings/credentials method (mirror of the /api domains). */
async function dispatchLanAccessRpc(ctx: Context, method: string, payload: unknown): Promise<LanAccessRpcResponse> {
  const record = (payload ?? {}) as Record<string, unknown>
  const rpcId = typeof record.rpcId === 'string' ? record.rpcId : 'lan-access'
  switch (method) {
    case 'settings.describe': {
      const settings = ctx.get('settings') as LanAccessSettingsSeam | undefined
      if (settings === undefined) return rpcErr(rpcId, 'internal', 'settings service is absent')
      const exposed = exposedSettingsNamespaces(ctx)
      return rpcOk(rpcId, {
        writable: settings.writable,
        hasDocument: settings.documentPath !== undefined,
        namespaces: (settings.describe({ redactSecrets: true }) as Parameters<typeof namespaceViewOf>[0][])
          .filter(descriptor => exposed.has(String(descriptor.ns)))
          .map(namespaceViewOf),
      })
    }
    case 'settings.update':
    case 'settings.replace':
    case 'settings.mutate': {
      const ns = record.ns
      if (typeof ns !== 'string') return rpcErr(rpcId, 'bad-request', 'expected a string "ns"')
      const expectedRevision = typeof record.expectedRevision === 'number' ? record.expectedRevision : undefined
      const section = method === 'settings.update' ? record.patch : method === 'settings.replace' ? record.section : record.ops
      return settingsWriteRpc(ctx, rpcId, ns, method.slice('settings.'.length) as 'update' | 'replace' | 'mutate', section, expectedRevision)
    }
    case 'settings.openDocument': {
      const settings = ctx.get('settings') as LanAccessSettingsSeam | undefined
      if (settings === undefined) return rpcErr(rpcId, 'internal', 'settings service is absent')
      let path: string | undefined
      try {
        path = await settings.prepareDocument()
      } catch (error: unknown) {
        return rpcErr(rpcId, 'internal', `settings document preparation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (path === undefined) return rpcErr(rpcId, 'internal', 'settings provider has no local document to open')
      openWithSystem(path)
      return rpcOk(rpcId, { opened: true })
    }
    case 'credentials.describe': {
      const credentials = ctx.get('credentials') as LanAccessCredentialsSeam | undefined
      if (credentials === undefined) return rpcErr(rpcId, 'internal', 'credentials service is absent')
      const refs = record.refs
      if (!Array.isArray(refs) || refs.some(ref => typeof ref !== 'string')) {
        return rpcErr(rpcId, 'bad-request', 'expected an array of string refs')
      }
      const entries: Record<string, unknown> = {}
      for (const ref of refs as string[]) {
        try {
          const info = await credentials.describe(credentialRef(ref))
          entries[ref] = {
            configured: info.configured,
            ...info.source === undefined ? {} : { source: info.source },
            writable: info.writable,
          }
        } catch (error: unknown) {
          return rpcErr(rpcId, 'credential-rejected', error instanceof Error ? error.message : String(error), { ref })
        }
      }
      return rpcOk(rpcId, { credentials: entries })
    }
    case 'credentials.set':
    case 'credentials.unset': {
      const credentials = ctx.get('credentials') as LanAccessCredentialsSeam | undefined
      if (credentials === undefined) return rpcErr(rpcId, 'internal', 'credentials service is absent')
      const ref = record.ref
      if (typeof ref !== 'string') return rpcErr(rpcId, 'bad-request', 'expected a string "ref"')
      try {
        if (method === 'credentials.set') {
          const value = record.value
          if (typeof value !== 'string') return rpcErr(rpcId, 'bad-request', 'expected a string "value"')
          await credentials.set(credentialRef(ref), value)
        } else {
          await credentials.unset(credentialRef(ref))
        }
      } catch (error: unknown) {
        return rpcErr(rpcId, 'credential-rejected', error instanceof Error ? error.message : String(error), { ref })
      }
      return rpcOk(rpcId, {})
    }
    default:
      return rpcErr(rpcId, 'not-found', `unknown lan-access rpc method "${method}"`)
  }
}

/** The /lan-access/rpc route handler: fenced, POST-only, envelope-mirroring. */
async function handleRpc(
  ctx: Context,
  loader: LanAccessLoader,
  req: IncomingMessage,
  res: ServerResponse,
  log?: (method: string, ok: boolean, code?: string, ns?: string, namespaces?: string[]) => void,
): Promise<void> {
  if (!isTrustedApiRequest(req, trustedHostsOf(loader), (ctx.get('webServer') as LanAccessWebServer | undefined)?.host)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'request origin is not trusted' } })
    return
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  const body = await readJsonBody(req)
  const record = (body ?? {}) as Record<string, unknown>
  if (typeof record.method !== 'string' || typeof record.payload !== 'object' || record.payload === null) {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'expected {"method", "payload"}' } })
    return
  }
  const rpcId = typeof record.rpcId === 'string' ? record.rpcId : 'lan-access'
  const response = await dispatchLanAccessRpc(ctx, record.method, { rpcId, ...(record.payload as object) })
  if (log !== undefined) {
    const ns = (record.payload as { ns?: unknown } | null)?.ns
    const namespaces = response.result.ok
      ? (response.result.value as { namespaces?: Array<{ ns: unknown }> } | null)?.namespaces?.map(view => String(view.ns))
      : undefined
    log(
      record.method,
      response.result.ok,
      response.result.ok ? undefined : response.result.error.code,
      typeof ns === 'string' ? ns : undefined,
      namespaces,
    )
  }
  writeJson(res, 200, response)
}


/** The HMR service face used to leave a transaction's async context. */
interface LanAccessHmrService {
  /**
   * The transaction context owned by @deepseek-ai/dsh-hmr (a TypeScript-private
   * field, present at runtime). `exit` runs work with the transaction's
   * AsyncLocalStorage store cleared, so an async resource created there does not
   * inherit it.
   */
  executing?: { exit<T>(operation: () => T): T }
}

/** Cordis FiberState.ACTIVE; the enum is compile-time only, so the runtime value is restated. */
const FIBER_ACTIVE = 2

/** Module-load generation key, global so a replaced module keeps counting. */
const MOUNT_GENERATION_KEY = '__dshLanAccessMountGeneration'

/** Advance and return the mount generation. */
function nextMountGeneration(): number {
  const globals = globalThis as Record<string, unknown>
  const next = (typeof globals[MOUNT_GENERATION_KEY] === 'number' ? globals[MOUNT_GENERATION_KEY] as number : 0) + 1
  globals[MOUNT_GENERATION_KEY] = next
  return next
}

/** The latest mount generation (a newer mount owns the bind). */
function currentMountGeneration(): number {
  const value = (globalThis as Record<string, unknown>)[MOUNT_GENERATION_KEY]
  return typeof value === 'number' ? value : 0
}

/**
 * Run one operation outside an active HMR transaction's async context.
 *
 * Starting the webserver inside `hmr.runExclusive` makes its listener inherit
 * the transaction's store: every later request would then reject its own
 * `hmr.runExclusive` (settings writes, Plugin Manager toggles) as a nested
 * transaction. HMR keeps that store private, but its `exit` is the supported
 * AsyncLocalStorage way to run work without it.
 * @param ctx - host context (may or may not have HMR mounted).
 * @param operation - work that must not inherit the transaction context.
 * @returns the operation result.
 */
function outsideHmrTransaction<T>(ctx: Context, operation: () => T): T {
  const hmr = ctx.get('hmr') as LanAccessHmrService | undefined
  const executing = hmr?.executing
  if (executing === undefined || typeof executing.exit !== 'function') return operation()
  return executing.exit(operation)
}

/**
 * Global key holding the process launch token advertised by the token
 * provider. A module-scope value would die with an HMR replacement, and the
 * provider announces its entry URLs once per process, so the capture has to
 * outlive the module instance that saw the event.
 */
const LAUNCH_TOKEN_KEY = '__dshLanAccessLaunchToken'

/**
 * Remember the process launch token from the advertised entry URLs.
 *
 * `@deepseek-ai/dsh-host-authentication-token` owns the launch token and
 * publishes it by appending a `webserver/entry-url` entry; Connection no
 * longer mints one (`authenticatedUrl` was removed in the 0.2.2 connection
 * auth rework). The token is process-scoped, so capturing it once at startup
 * is enough to mint the handoff URL for the LAN authority.
 * @param entries - the advertisement's entry list, filled synchronously by every listener.
 */
function rememberLaunchToken(entries: readonly unknown[]): void {
  for (const entry of entries) {
    const url = (entry as { url?: unknown } | null)?.url
    if (typeof url !== 'string') continue
    try {
      const token = new URL(url).searchParams.get('token')
      if (token !== null && token !== '') {
        const globals = globalThis as Record<string, unknown>
        globals[LAUNCH_TOKEN_KEY] = token
        return
      }
    } catch {
      /* a malformed entry cannot carry a usable token */
    }
  }
}

/** The captured process launch token, when the provider has announced it. */
function currentLaunchToken(): string | undefined {
  const token = (globalThis as Record<string, unknown>)[LAUNCH_TOKEN_KEY]
  return typeof token === 'string' && token !== '' ? token : undefined
}

/**
 * Mount the LAN-access controller.
 * @param ctx - host context (loader injected).
 */
export function apply(ctx: Context): void {
  const loader = ctx.loader
  // The persisted flag, owned by the plugin (see `persistState`). Read once
  // at mount; the `/lan-access` POST advances it.
  const saved = readPersistedState(ctx)
  let migrationRequired = saved.enabled && saved.bindHost === undefined
  let currentEnabled = saved.enabled && !migrationRequired
  let currentBindHost = saved.bindHost
  if (currentEnabled) {
    try {
      currentBindHost = selectAddress(currentBindHost!)
    } catch {
      // A saved interface address can disappear between launches (DHCP, a
      // removed adapter, a different network). Failing activation here makes
      // the plugin impossible to enable from the GUI; keep it mounted on
      // loopback instead and let the Settings row ask for a current address.
      migrationRequired = true
      currentEnabled = false
    }
  }
  if (migrationRequired) {
    ctx.logger.warn(saved.bindHost === undefined
      ? 'LAN access needs an explicit local IP; serving loopback until an address is selected in Settings → General'
      : 'LAN access saved address "%s" is not available on this machine; serving loopback until a new address is selected in Settings → General', saved.bindHost)
  }
  // The live bind-host source, for diagnostics and patches that want the
  // current target. It is a stable snapshot advanced only by `enqueueApply`,
  // and it deliberately does NOT drive the webserver row's config: a patch
  // override would restart the listener inside the HMR transaction that
  // enables/disables this bundle, and the new listener would inherit that
  // transaction's async context (every later settings write or plugin toggle
  // would then reject as nested). The plugin restarts the fiber itself instead,
  // outside the transaction context.
  ctx.provide('lanAccess', {
    get host(): LanAccessHost {
      return currentEnabled ? currentBindHost! : '127.0.0.1'
    },
  } satisfies LanAccessBindService)
  // Client boot diagnostics (the last few browser reports; debug aid).
  const diagReports: Array<{ at: number; data: unknown }> = []
  // RPC traffic log (the last 60 proxied calls; debug aid).
  const rpcTraffic: Array<{ at: number; method: string; ok: boolean; code?: string; ns?: string; namespaces?: string[] }> = []
  const logRpc = (method: string, ok: boolean, code?: string, ns?: string, namespaces?: string[]): void => {
    rpcTraffic.push({ at: Date.now(), method, ok, code, ns, namespaces })
    if (rpcTraffic.length > 60) rpcTraffic.shift()
  }
  // Serialized bind application: concurrent toggles queue; the chain stays
  // fulfilled so one failure cannot strand later writes.
  let applying: Promise<void> = Promise.resolve()
  let pendingCount = 0
  // This mount's generation: an HMR replacement mounts a newer instance while
  // the old fiber disposes, and only the latest one may restore/own the bind.
  const generation = nextMountGeneration()
  // Set during disposal so queued bind work from a stopped mount cannot win
  // against the loopback restore.
  let stopped = false

  const serverOf = (): LanAccessWebServer | undefined =>
    ctx.get('webServer') as LanAccessWebServer | undefined

  const warn = (phase: string, error: unknown): void => {
    ctx.logger.warn('[dsh-lan-access] %s: %s', phase, error instanceof Error ? error.message : String(error))
  }

  /**
   * Capture the process launch token the token provider advertises once per
   * process (see `rememberLaunchToken`). The listener is global: the
   * advertisement's Cordis subject is the webserver instance, while this
   * fiber injects only `loader`.
   */
  ctx.effect(() => {
    const off = (ctx as unknown as LanAccessEventContext).on('webserver/entry-url', (_baseUrl, entries) => {
      // Listener order decides who appends first, so read the finished list a
      // turn later instead of trusting this listener's position.
      setImmediate(() => rememberLaunchToken(entries))
    }, { global: true })
    return () => { off() }
  }, 'dsh-lan-access: capture the launch token')

  /** Find the webserver loader entry by plugin name (its id is group-prefixed). */
  const webserverEntry = (): LanAccessLoaderEntry | undefined => {
    for (const entry of loader.entries()) {
      if (entry.options.name === WEBSERVER_PLUGIN) return entry
    }
    return undefined
  }

  /** Queue one bind convergence; no-ops when the webserver already binds the desired host. */
  const enqueueApply = (enabled: boolean, bindHost = currentBindHost, persist = false): Promise<void> => {
    pendingCount += 1
    const task = applying.then(() => outsideHmrTransaction(ctx, async () => {
      if (stopped) return
      const server = serverOf()
      const selected = enabled ? selectAddress(bindHost ?? '') : bindHost
      const desiredHost = enabled ? selected! : '127.0.0.1'
      if (persist) persistState(ctx, { enabled, ...(selected === undefined ? {} : { bindHost: selected }) })
      currentBindHost = selected
      if (persist) migrationRequired = false
      // Advance the service snapshot first: a later recompose of the webserver
      // row (from `lanAccess.host`) must see the value we converge to.
      currentEnabled = enabled
      if (server === undefined) return
      if (server.host === desiredHost) return
      const entry = webserverEntry()
      if (entry === undefined) {
        throw new Error('webserver loader entry not found')
      }
      // Restart the webserver fiber with the new host + the current port. Use
      // the fiber's own `update(config, true)` (the loader's no-save restart
      // path) rather than `loader.update`: the latter persists the composed
      // tree back to cordis.yml, whose Include watcher then hot-reloads the
      // whole subtree. The update runs outside any HMR transaction context
      // (see `outsideHmrTransaction`) so the listener it creates does not
      // inherit that context.
      const fiber = entry.fiber
      if (fiber?.update === undefined) {
        throw new Error('webserver fiber does not support config updates')
      }
      if (fiber.config === null || typeof fiber.config !== 'object') throw new Error('webserver resolved config is unavailable')
      await fiber.update({ ...fiber.config, host: desiredHost }, true)
    }))
    applying = task.catch(() => {})
    void task.finally(() => { pendingCount -= 1 }).catch(() => {})
    return task
  }

  /** Converge the webserver bind to the persisted setting once both sides exist. */
  const align = (): void => {
    if (serverOf() === undefined) return
    void enqueueApply(currentEnabled).catch(error => warn('align', error))
  }

  const stateOf = async (): Promise<LanAccessState> => {
    const server = serverOf()
    const enabled = currentEnabled
    return {
      ready: server?.port !== undefined,
      enabled,
      bindHost: currentBindHost ?? null,
      migrationRequired,
      host: server?.host ?? null,
      port: server?.port ?? null,
      pending: pendingCount > 0 || (server !== undefined && server.host !== (enabled ? currentBindHost : '127.0.0.1')),
      addresses: availableAddresses(undefined, temporaryAddresses()),
      url: enabled && server?.port !== undefined ? server.getOrigin() : null,
    }
  }

  // The fenced route + boot alignment. This child fiber reloads after a
  // rebind (the webserver service disappears and returns), re-registering
  // the route on the fresh server.
  ctx.inject(['webServer'], (httpCtx) => {
    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: '/lan-access',
      handler: (req, res) => {
        void handle(req, res).catch((error: unknown) => {
          if (error instanceof LanAccessHttpError) {
            writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
            return
          }
          writeJson(res, 500, {
            ok: false,
            error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
          })
        })
      },
    }), 'dsh-lan-access: /lan-access route')

    // Tokenized handoff for a bind move. The client fetches this *before* the
    // toggle because the rebind cuts off the POST response: the new origin can
    // then present the process launch token (which is authority-independent)
    // and mint its own session cookie instead of retrying the dead origin.
    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: '/lan-access/handoff',
      handler: (req, res) => {
        void handleHandoff(req, res).catch((error: unknown) => {
          writeJson(res, 500, {
            ok: false,
            error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
          })
        })
      },
    }), 'dsh-lan-access: /lan-access/handoff route')

    // The settings/credentials RPC proxy (mirrors the loopback-pinned /api
    // configuration plane for LAN-served pages; same fence, same envelopes).
    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: '/lan-access/rpc',
      handler: (req, res) => {
        void handleRpc(ctx, loader, req, res, (method, ok, code, ns, namespaces) => logRpc(method, ok, code, ns, namespaces)).catch((error: unknown) => {
          writeJson(res, 500, {
            ok: false,
            error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
          })
        })
      },
    }), 'dsh-lan-access: /lan-access/rpc route')

    // Client boot diagnostics: browsers POST their ledger state after boot;
    // GET reads the last reports (debug aid for LAN settings issues).
    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: '/lan-access/diag',
      handler: (req, res) => {
        void (async () => {
          if (!isTrustedApiRequest(req, trustedHostsOf(loader), (ctx.get('webServer') as LanAccessWebServer | undefined)?.host)) {
            writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'request origin is not trusted' } })
            return
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req)
            diagReports.push({ at: Date.now(), data: body })
            if (diagReports.length > 20) diagReports.shift()
            writeJson(res, 200, { ok: true })
            return
          }
          writeJson(res, 200, { ok: true, value: { reports: diagReports, traffic: rpcTraffic } })
        })().catch((error: unknown) => {
          writeJson(res, 500, {
            ok: false,
            error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
          })
        })
      },
    }), 'dsh-lan-access: /lan-access/diag route')
    align()
  })

  /**
   * Mint the authenticated URL the page should navigate to after a bind move.
   * The loopback page or the page served from the currently bound address may
   * ask: it already holds access to this listener, and the process launch
   * token must not leak to any other authority.
   */
  async function handleHandoff(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const server = serverOf()
    if (!isTrustedApiRequest(req, trustedHostsOf(loader), server?.host)) {
      writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'request origin is not trusted' } })
      return
    }
    if (req.method !== 'GET') {
      writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
      return
    }
    const hostHeader = header(req.headers, 'host')
    const hostUrl = hostHeader === undefined ? undefined : parseAuthority(hostHeader)
    // Loopback always qualifies; a page already served from the currently
    // bound address qualifies too, so changing the address from a LAN page
    // hands off to the new origin instead of stranding it without a token.
    const boundHostname = server === undefined
      ? undefined
      : new URL(listenerUrl(server.host, 80, false)).hostname
    const servedOrigin = hostUrl !== undefined
      && (isLoopbackHostname(hostUrl.hostname)
        || (boundHostname !== undefined && hostUrl.hostname === boundHostname))
    if (!servedOrigin) {
      writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'handoff is only available from the served origin' } })
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const target = url.searchParams.get('host')
    if (target === null) {
      writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'expected ?host=<local IP>' } })
      return
    }
    let selected: string
    try {
      selected = selectAddress(target)
    } catch (error) {
      writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: error instanceof Error ? error.message : String(error) } })
      return
    }
    if (server === undefined || server.port === undefined) {
      writeJson(res, 503, { ok: false, error: { code: 'not-ready', message: 'webserver is not ready' } })
      return
    }
    const token = currentLaunchToken()
    if (token === undefined) {
      // The provider advertises its entry URLs when WebApp becomes ready;
      // before that (or on a build without the token provider) there is no
      // authority-independent credential to hand over.
      writeJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'the process launch token has not been advertised yet' } })
      return
    }
    const targetUrl = new URL(listenerUrl(selected, server.port, server.protocol === 'https:'))
    targetUrl.searchParams.set('token', token)
    writeJson(res, 200, { ok: true, value: { url: targetUrl.href } })
  }

  /** One /lan-access request: GET reads state, POST persists and applies. */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    if (url.pathname !== '/lan-access') {
      writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
      return
    }
    if (!isTrustedApiRequest(req, trustedHostsOf(loader), (ctx.get('webServer') as LanAccessWebServer | undefined)?.host)) {
      writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'request origin is not trusted' } })
      return
    }
    if (req.method === 'GET') {
      writeJson(res, 200, { ok: true, value: await stateOf() })
      return
    }
    if (req.method === 'POST') {
      const payload = await readJsonBody(req)
      if (payload === null || typeof payload !== 'object' || typeof (payload as { enabled?: unknown }).enabled !== 'boolean') {
        throw new LanAccessHttpError('bad-request', 'expected {"enabled": boolean}')
      }
      const enabled = (payload as { enabled: boolean }).enabled
      const bindHost = 'bindHost' in payload ? payload.bindHost : currentBindHost
      if (bindHost !== undefined && typeof bindHost !== 'string') {
        throw new LanAccessHttpError('bad-request', 'bindHost must be a concrete local IP address')
      }
      if (enabled) {
        try { selectAddress(bindHost ?? '') } catch (error) {
          throw new LanAccessHttpError('bad-request', error instanceof Error ? error.message : String(error))
        }
      }
      await enqueueApply(enabled, bindHost, true)
      writeJson(res, 200, { ok: true, value: await stateOf() })
      return
    }
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
  }

  // Removing this plugin must restore the loopback bind: the bundle patch does
  // not override the webserver row (an override would restart the listener
  // inside the very HMR transaction that enables/disables the bundle, and the
  // new listener would inherit that transaction's async context). The restore
  // waits for the Loader update disposing this fiber to finish, and a newer
  // mount (HMR replacement) cancels it.
  ctx.effect(() => () => {
    stopped = true
    if (!currentEnabled) return
    const server = serverOf()
    const entry = webserverEntry()
    const logger = ctx.logger
    const mount = generation
    const restore = (): void => {
      if (currentMountGeneration() !== mount) return
      if (server?.host === '127.0.0.1') return
      const fiber = entry?.fiber
      if (fiber === undefined || fiber.state !== FIBER_ACTIVE || fiber.update === undefined) return
      if (fiber.config === null || typeof fiber.config !== 'object') return
      void Promise.resolve(fiber.update({ ...fiber.config, host: '127.0.0.1' }, true)).catch((error: unknown) => {
        logger.warn('[dsh-lan-access] restore: %s', error instanceof Error ? error.message : String(error))
      })
    }
    outsideHmrTransaction(ctx, () => { setImmediate(restore) })
  }, 'dsh-lan-access: restore loopback on removal')
}
