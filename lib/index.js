import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { SettingsConflictError } from "@deepseek-ai/dsh-settings";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { isIP } from "node:net";
//#region src/bind-address.ts
/** Concrete interface addresses accepted by the LAN bind controller. */
/** Normalize an IP literal for comparison; scoped addresses cannot form browser URLs. */
function normalize(address) {
	if (address.includes("%") || isIP(address) === 0) return void 0;
	const host = isIP(address) === 6 ? `[${address}]` : address;
	return new URL(`http://${host}`).hostname;
}
/** IPv4 link-local (APIPA) addresses never carry a routable LAN endpoint. */
function isIpv4LinkLocal(address) {
	return /^169\.254\./.test(address);
}
/**
* Parse `ifconfig` (BSD/macOS) or `ip -o addr show` (Linux) output for IPv6
* privacy/deprecated literals. Both spell the flags `temporary` and
* `deprecated`; BSD adds `prefixlen`, Linux adds `/prefix`.
* @param output - combined OS command output.
* @returns lowercased address literals to hide from the selector.
*/
function parseTemporaryAddresses(output) {
	const addresses = /* @__PURE__ */ new Set();
	for (const line of output.split("\n")) {
		const match = /inet6\s+([0-9a-f:]+)(?:%\S+)?(?:\/\d+)?\s+(.*)$/i.exec(line);
		if (match !== null && /\b(?:temporary|deprecated)\b/i.test(match[2])) addresses.add(match[1].toLowerCase());
	}
	return addresses;
}
/** How long an OS address-flag probe stays fresh. */
const TEMPORARY_TTL_MS = 3e4;
let temporaryCache;
/**
* OS-reported IPv6 privacy/deprecated addresses, cached. Node's
* `networkInterfaces()` exposes no temporary flag, so macOS/Linux are asked
* directly; anything unavailable falls back to the full list.
* @param now - clock injection for tests.
* @returns lowercased address literals to hide from the selector.
*/
function temporaryAddresses(now = Date.now()) {
	if (temporaryCache !== void 0 && now - temporaryCache.at < TEMPORARY_TTL_MS) return temporaryCache.addresses;
	const addresses = /* @__PURE__ */ new Set();
	try {
		const linux = process.platform === "linux";
		const output = execFileSync(linux ? "ip" : "ifconfig", linux ? [
			"-o",
			"addr",
			"show"
		] : [], {
			encoding: "utf8",
			timeout: 1500,
			windowsHide: true
		});
		for (const address of parseTemporaryAddresses(output)) addresses.add(address);
	} catch {}
	temporaryCache = {
		at: now,
		addresses
	};
	return addresses;
}
/**
* List selectable local IPv4 and IPv6 addresses: excludes loopback, wildcards,
* scoped and link-local literals, and addresses the OS reports as temporary or
* deprecated. IPv4 addresses sort first.
* @param interfaces - OS interface snapshot.
* @param excluded - lowercased address literals to omit (OS privacy flags).
* @returns distinct concrete addresses suitable for browser URLs.
*/
function availableAddresses(interfaces = networkInterfaces(), excluded = /* @__PURE__ */ new Set()) {
	const addresses = Object.values(interfaces).flatMap((entries) => (entries ?? []).filter((entry) => !entry.internal && normalize(entry.address) !== void 0 && ![
		"0.0.0.0",
		"[::]",
		"[::ffff:0:0]"
	].includes(normalize(entry.address)) && !entry.address.startsWith("127.") && normalize(entry.address) !== "[::1]" && !/^fe[89ab]/i.test(entry.address) && !isIpv4LinkLocal(entry.address) && !excluded.has(entry.address.toLowerCase())).map((entry) => entry.address));
	return [...new Set(addresses)].sort((left, right) => Number(isIP(left) === 6) - Number(isIP(right) === 6));
}
/** Validate the operator's selected address against current interfaces.
* @param host - selected IP literal.
* @param addresses - currently selectable addresses.
* @returns the matching OS address.
*/
function selectAddress(host, addresses = availableAddresses()) {
	const normalized = normalize(host);
	const selected = normalized === void 0 ? void 0 : addresses.find((address) => normalize(address) === normalized);
	if (selected === void 0) throw new Error(`LAN access: ${JSON.stringify(host)} is not a selectable local interface address; choose an address listed in Settings → General`);
	return selected;
}
/** Format the concrete listener URL, including IPv6 brackets.
* @param host - concrete IP literal.
* @param port - listener port.
* @param tls - whether HTTPS is enabled.
* @returns browser URL for this listener.
*/
function listenerUrl(host, port, tls) {
	return `${tls ? "https" : "http"}://${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}
//#endregion
//#region src/index.ts
/** LAN-access controller with a persisted, explicitly selected local bind address. */
/** File name of the plugin-owned persisted state under the harness home. */
const LAN_ACCESS_STATE_FILE = "lan-access.json";
/**
* Absolute path of the plugin's state file. Prefers the harness-provided
* `dshHomePath` helper (present under the web boot) and falls back to
* `$DSH_HOME` / `~/.dsh` for bare compositions and tests.
*/
function lanAccessStatePath(ctx) {
	const dshHomePath = ctx.get("dshHomePath");
	if (typeof dshHomePath === "function") return dshHomePath(LAN_ACCESS_STATE_FILE);
	return join(typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== "" ? process.env.DSH_HOME : join(homedir(), ".dsh"), LAN_ACCESS_STATE_FILE);
}
/** Read plugin-owned settings. Only a missing file uses the disabled default. */
function readPersistedState(ctx) {
	let text;
	try {
		text = readFileSync(lanAccessStatePath(ctx), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { enabled: false };
		throw error;
	}
	const raw = JSON.parse(text);
	if (raw === null || typeof raw !== "object" || !("enabled" in raw) || typeof raw.enabled !== "boolean" || "bindHost" in raw && typeof raw.bindHost !== "string") throw new Error(`LAN access: invalid state in ${lanAccessStatePath(ctx)}; expected { enabled: boolean, bindHost?: string }`);
	return {
		enabled: raw.enabled,
		..."bindHost" in raw && typeof raw.bindHost === "string" ? { bindHost: raw.bindHost } : {}
	};
}
/** Persist the selected address and enabled flag in the plugin-owned file. */
function persistState(ctx, state) {
	const path = lanAccessStatePath(ctx);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(state, null, 2) + "\n", "utf8");
}
/** Stable Cordis plugin name (the loader row mounts this package). */
const name = "dsh-lan-access";
/** Services required before mounting: the loader tree (for the webserver row and the connection row's trusted hosts). */
const inject = ["loader"];
/** The webserver row's plugin name (matched by name — its entry id is group-prefixed). */
const WEBSERVER_PLUGIN = "@deepseek-ai/dsh-host-webserver";
/** The connection row whose resolved `trustedHosts` the /api fence uses. */
const CONNECTION_ROW = "@deepseek-ai/dsh-client-connection";
/** Request-body size bound of the POST write (defense against unbounded reads). */
const MAX_BODY_BYTES = 64 * 1024;
/** An HTTP failure with a wire code and status. */
var LanAccessHttpError = class extends Error {
	code;
	status;
	constructor(code, message, status = 400) {
		super(message);
		this.code = code;
		this.status = status;
	}
};
function header(headers, name) {
	const value = headers[name];
	return typeof value === "string" ? value : void 0;
}
/** Normalized URL of a Host-header authority, or undefined when unparsable. */
function parseAuthority(authority) {
	try {
		return new URL(`http://${authority}`);
	} catch {
		return;
	}
}
/** Whether a normalized URL hostname names the local loopback authority. */
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	const parts = hostname.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
/** Canonical authority form: hostname, or hostname:port when a port was written. */
function canonicalAuthority(entry, entryUrl) {
	const port = entryUrl.port !== "" ? entryUrl.port : new URL(`https://${entry}`).port;
	return port === "" ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}
/** Whether the request authority matches a trustedHosts entry (exact or port-less). */
function isTrustedAuthority(hostUrl, trustedHosts) {
	return trustedHosts.some((entry) => {
		const entryUrl = parseAuthority(entry);
		if (entryUrl === void 0) return false;
		return canonicalAuthority(entry, entryUrl) === entryUrl.hostname ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host;
	});
}
/** Decide whether one request may reach the plugin route. */
function isTrustedApiRequest(req, trustedHosts, bindHost) {
	const host = header(req.headers, "host");
	if (host === void 0) return false;
	const hostUrl = parseAuthority(host);
	if (hostUrl === void 0) return false;
	const bindHostname = bindHost === void 0 ? void 0 : new URL(listenerUrl(bindHost, 80, false)).hostname;
	if (!isLoopbackHostname(hostUrl.hostname) && hostUrl.hostname !== bindHostname && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
	if (header(req.headers, "sec-fetch-site") === "cross-site") return false;
	const origin = header(req.headers, "origin");
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
/** Read the connection row's resolved trusted authorities, live. */
function trustedHostsOf(loader) {
	for (const entry of loader.entries()) {
		if (entry.options.name !== CONNECTION_ROW) continue;
		const raw = (entry.fiber?.config)?.trustedHosts;
		if (Array.isArray(raw)) return raw.filter((x) => typeof x === "string");
		return [];
	}
	return [];
}
/** Read a bounded JSON request body. */
async function readJsonBody(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		total += buffer.length;
		if (total > MAX_BODY_BYTES) throw new LanAccessHttpError("payload-too-large", "request body too large", 413);
		chunks.push(buffer);
	}
	if (total === 0) return null;
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new LanAccessHttpError("bad-request", "request body is not valid JSON", 400);
	}
}
/** Write one JSON response (the socket may die mid-rebind; never throw). */
function writeJson(res, status, body) {
	try {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify(body));
	} catch {}
}
/** Web-surface settings namespaces the /api proxy exposes (its allowlist mirror). */
const WEB_SETTINGS_NAMESPACES = [
	"agent-loop",
	"shell",
	"locale",
	"permission",
	"ui-conversation",
	"ui-theme",
	"web-search-deepseek"
];
/** Product-owned settings namespaces (the api-proxy's product allowlist mirror). */
const PRODUCT_SETTINGS_NAMESPACES = ["ui-onboarding", "agent-presets"];
/** Open one path with the OS default application (Finder/Explorer/xdg-open). */
function openWithSystem(path) {
	if (process.platform === "darwin") execFile("open", [path], { timeout: 5e3 }, () => {});
	else if (process.platform === "linux") execFile("xdg-open", [path], { timeout: 5e3 }, () => {});
	else execFile("cmd", [
		"/c",
		"start",
		"",
		path
	], { timeout: 5e3 }, () => {});
}
function rpcOk(rpcId, value) {
	return {
		rpcId,
		result: {
			ok: true,
			value
		}
	};
}
function rpcErr(rpcId, code, message, details = {}) {
	return {
		rpcId,
		result: {
			ok: false,
			error: {
				code,
				message,
				details
			}
		}
	};
}
/** The settings namespaces this proxy serves — the api-proxy exposure mirror. */
function exposedSettingsNamespaces(ctx) {
	const exposed = new Set(WEB_SETTINGS_NAMESPACES);
	for (const ns of PRODUCT_SETTINGS_NAMESPACES) exposed.add(ns);
	const llm = ctx.get("llm");
	for (const entry of llm?.listConfigurableProviders() ?? []) exposed.add(entry.settingsNs);
	return exposed;
}
/** Map one redacted settings descriptor to its wire view (api-proxy namespaceView mirror). */
function namespaceViewOf(descriptor) {
	return {
		ns: String(descriptor.ns),
		schema: descriptor.schema,
		value: descriptor.value,
		...descriptor.base === void 0 ? {} : { base: descriptor.base },
		...descriptor.user === void 0 ? {} : { user: descriptor.user },
		applies: descriptor.applies,
		secrets: (descriptor.secrets ?? []).map((secret) => ({
			path: [...secret.path],
			set: secret.set
		})),
		revision: descriptor.revision
	};
}
/** settings.update/replace/mutate with the api-proxy exposure + error mapping. */
async function settingsWriteRpc(ctx, rpcId, ns, mode, section, expectedRevision) {
	const settings = ctx.get("settings");
	if (settings === void 0) return rpcErr(rpcId, "internal", "settings service is absent");
	if (!exposedSettingsNamespaces(ctx).has(ns)) return rpcErr(rpcId, "settings-not-exposed", `settings namespace "${ns}" is not exposed to configuration clients`);
	try {
		if (mode === "update") await settings.update(ns, section, expectedRevision);
		else if (mode === "replace") await settings.replace(ns, section, expectedRevision);
		else await settings.mutate(ns, section, expectedRevision);
	} catch (error) {
		if (error instanceof SettingsConflictError) return rpcErr(rpcId, "settings-conflict", error.message, {
			ns,
			expected: error.expected,
			actual: error.actual
		});
		return rpcErr(rpcId, "settings-rejected", error instanceof Error ? error.message : String(error));
	}
	const descriptor = settings.describe({ redactSecrets: true }).find((candidate) => String(candidate.ns) === ns);
	if (descriptor === void 0) return rpcErr(rpcId, "internal", `settings namespace "${ns}" was disposed after the ${mode}`);
	return rpcOk(rpcId, namespaceViewOf(descriptor));
}
/** Dispatch one proxied settings/credentials method (mirror of the /api domains). */
async function dispatchLanAccessRpc(ctx, method, payload) {
	const record = payload ?? {};
	const rpcId = typeof record.rpcId === "string" ? record.rpcId : "lan-access";
	switch (method) {
		case "settings.describe": {
			const settings = ctx.get("settings");
			if (settings === void 0) return rpcErr(rpcId, "internal", "settings service is absent");
			const exposed = exposedSettingsNamespaces(ctx);
			return rpcOk(rpcId, {
				writable: settings.writable,
				hasDocument: settings.documentPath !== void 0,
				namespaces: settings.describe({ redactSecrets: true }).filter((descriptor) => exposed.has(String(descriptor.ns))).map(namespaceViewOf)
			});
		}
		case "settings.update":
		case "settings.replace":
		case "settings.mutate": {
			const ns = record.ns;
			if (typeof ns !== "string") return rpcErr(rpcId, "bad-request", "expected a string \"ns\"");
			const expectedRevision = typeof record.expectedRevision === "number" ? record.expectedRevision : void 0;
			const section = method === "settings.update" ? record.patch : method === "settings.replace" ? record.section : record.ops;
			return settingsWriteRpc(ctx, rpcId, ns, method.slice(9), section, expectedRevision);
		}
		case "settings.openDocument": {
			const settings = ctx.get("settings");
			if (settings === void 0) return rpcErr(rpcId, "internal", "settings service is absent");
			let path;
			try {
				path = await settings.prepareDocument();
			} catch (error) {
				return rpcErr(rpcId, "internal", `settings document preparation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (path === void 0) return rpcErr(rpcId, "internal", "settings provider has no local document to open");
			openWithSystem(path);
			return rpcOk(rpcId, { opened: true });
		}
		case "credentials.describe": {
			const credentials = ctx.get("credentials");
			if (credentials === void 0) return rpcErr(rpcId, "internal", "credentials service is absent");
			const refs = record.refs;
			if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string")) return rpcErr(rpcId, "bad-request", "expected an array of string refs");
			const entries = {};
			for (const ref of refs) try {
				const info = await credentials.describe(credentialRef(ref));
				entries[ref] = {
					configured: info.configured,
					...info.source === void 0 ? {} : { source: info.source },
					writable: info.writable
				};
			} catch (error) {
				return rpcErr(rpcId, "credential-rejected", error instanceof Error ? error.message : String(error), { ref });
			}
			return rpcOk(rpcId, { credentials: entries });
		}
		case "credentials.set":
		case "credentials.unset": {
			const credentials = ctx.get("credentials");
			if (credentials === void 0) return rpcErr(rpcId, "internal", "credentials service is absent");
			const ref = record.ref;
			if (typeof ref !== "string") return rpcErr(rpcId, "bad-request", "expected a string \"ref\"");
			try {
				if (method === "credentials.set") {
					const value = record.value;
					if (typeof value !== "string") return rpcErr(rpcId, "bad-request", "expected a string \"value\"");
					await credentials.set(credentialRef(ref), value);
				} else await credentials.unset(credentialRef(ref));
			} catch (error) {
				return rpcErr(rpcId, "credential-rejected", error instanceof Error ? error.message : String(error), { ref });
			}
			return rpcOk(rpcId, {});
		}
		default: return rpcErr(rpcId, "not-found", `unknown lan-access rpc method "${method}"`);
	}
}
/** The /lan-access/rpc route handler: fenced, POST-only, envelope-mirroring. */
async function handleRpc(ctx, loader, req, res, log) {
	if (!isTrustedApiRequest(req, trustedHostsOf(loader), ctx.get("webServer")?.host)) {
		writeJson(res, 403, {
			ok: false,
			error: {
				code: "forbidden",
				message: "request origin is not trusted"
			}
		});
		return;
	}
	if (req.method !== "POST") {
		writeJson(res, 405, {
			ok: false,
			error: {
				code: "method-error",
				message: "method not allowed"
			}
		});
		return;
	}
	const record = await readJsonBody(req) ?? {};
	if (typeof record.method !== "string" || typeof record.payload !== "object" || record.payload === null) {
		writeJson(res, 400, {
			ok: false,
			error: {
				code: "bad-request",
				message: "expected {\"method\", \"payload\"}"
			}
		});
		return;
	}
	const rpcId = typeof record.rpcId === "string" ? record.rpcId : "lan-access";
	const response = await dispatchLanAccessRpc(ctx, record.method, {
		rpcId,
		...record.payload
	});
	if (log !== void 0) {
		const ns = record.payload?.ns;
		const namespaces = response.result.ok ? response.result.value?.namespaces?.map((view) => String(view.ns)) : void 0;
		log(record.method, response.result.ok, response.result.ok ? void 0 : response.result.error.code, typeof ns === "string" ? ns : void 0, namespaces);
	}
	writeJson(res, 200, response);
}
/** Cordis FiberState.ACTIVE; the enum is compile-time only, so the runtime value is restated. */
const FIBER_ACTIVE = 2;
/** Module-load generation key, global so a replaced module keeps counting. */
const MOUNT_GENERATION_KEY = "__dshLanAccessMountGeneration";
/** Advance and return the mount generation. */
function nextMountGeneration() {
	const globals = globalThis;
	const next = (typeof globals[MOUNT_GENERATION_KEY] === "number" ? globals[MOUNT_GENERATION_KEY] : 0) + 1;
	globals[MOUNT_GENERATION_KEY] = next;
	return next;
}
/** The latest mount generation (a newer mount owns the bind). */
function currentMountGeneration() {
	const value = globalThis[MOUNT_GENERATION_KEY];
	return typeof value === "number" ? value : 0;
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
function outsideHmrTransaction(ctx, operation) {
	const executing = ctx.get("hmr")?.executing;
	if (executing === void 0 || typeof executing.exit !== "function") return operation();
	return executing.exit(operation);
}
/**
* Global key holding the process launch token advertised by the token
* provider. A module-scope value would die with an HMR replacement, and the
* provider announces its entry URLs once per process, so the capture has to
* outlive the module instance that saw the event.
*/
const LAUNCH_TOKEN_KEY = "__dshLanAccessLaunchToken";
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
function rememberLaunchToken(entries) {
	for (const entry of entries) {
		const url = entry?.url;
		if (typeof url !== "string") continue;
		try {
			const token = new URL(url).searchParams.get("token");
			if (token !== null && token !== "") {
				const globals = globalThis;
				globals[LAUNCH_TOKEN_KEY] = token;
				return;
			}
		} catch {}
	}
}
/** The captured process launch token, when the provider has announced it. */
function currentLaunchToken() {
	const token = globalThis[LAUNCH_TOKEN_KEY];
	return typeof token === "string" && token !== "" ? token : void 0;
}
/**
* Mount the LAN-access controller.
* @param ctx - host context (loader injected).
*/
function apply(ctx) {
	const loader = ctx.loader;
	const saved = readPersistedState(ctx);
	let migrationRequired = saved.enabled && saved.bindHost === void 0;
	let currentEnabled = saved.enabled && !migrationRequired;
	let currentBindHost = saved.bindHost;
	if (currentEnabled) try {
		currentBindHost = selectAddress(currentBindHost);
	} catch {
		migrationRequired = true;
		currentEnabled = false;
	}
	if (migrationRequired) ctx.logger.warn(saved.bindHost === void 0 ? "LAN access needs an explicit local IP; serving loopback until an address is selected in Settings → General" : "LAN access saved address \"%s\" is not available on this machine; serving loopback until a new address is selected in Settings → General", saved.bindHost);
	ctx.provide("lanAccess", { get host() {
		return currentEnabled ? currentBindHost : "127.0.0.1";
	} });
	const diagReports = [];
	const rpcTraffic = [];
	const logRpc = (method, ok, code, ns, namespaces) => {
		rpcTraffic.push({
			at: Date.now(),
			method,
			ok,
			code,
			ns,
			namespaces
		});
		if (rpcTraffic.length > 60) rpcTraffic.shift();
	};
	let applying = Promise.resolve();
	let pendingCount = 0;
	const generation = nextMountGeneration();
	let stopped = false;
	const serverOf = () => ctx.get("webServer");
	const warn = (phase, error) => {
		ctx.logger.warn("[dsh-lan-access] %s: %s", phase, error instanceof Error ? error.message : String(error));
	};
	/**
	* Capture the process launch token the token provider advertises once per
	* process (see `rememberLaunchToken`). The listener is global: the
	* advertisement's Cordis subject is the webserver instance, while this
	* fiber injects only `loader`.
	*/
	ctx.effect(() => {
		const off = ctx.on("webserver/entry-url", (_baseUrl, entries) => {
			setImmediate(() => rememberLaunchToken(entries));
		}, { global: true });
		return () => {
			off();
		};
	}, "dsh-lan-access: capture the launch token");
	/** Find the webserver loader entry by plugin name (its id is group-prefixed). */
	const webserverEntry = () => {
		for (const entry of loader.entries()) if (entry.options.name === WEBSERVER_PLUGIN) return entry;
	};
	/** Queue one bind convergence; no-ops when the webserver already binds the desired host. */
	const enqueueApply = (enabled, bindHost = currentBindHost, persist = false) => {
		pendingCount += 1;
		const task = applying.then(() => outsideHmrTransaction(ctx, async () => {
			if (stopped) return;
			const server = serverOf();
			const selected = enabled ? selectAddress(bindHost ?? "") : bindHost;
			const desiredHost = enabled ? selected : "127.0.0.1";
			if (persist) persistState(ctx, {
				enabled,
				...selected === void 0 ? {} : { bindHost: selected }
			});
			currentBindHost = selected;
			if (persist) migrationRequired = false;
			currentEnabled = enabled;
			if (server === void 0) return;
			if (server.host === desiredHost) return;
			const entry = webserverEntry();
			if (entry === void 0) throw new Error("webserver loader entry not found");
			const fiber = entry.fiber;
			if (fiber?.update === void 0) throw new Error("webserver fiber does not support config updates");
			if (fiber.config === null || typeof fiber.config !== "object") throw new Error("webserver resolved config is unavailable");
			await fiber.update({
				...fiber.config,
				host: desiredHost
			}, true);
		}));
		applying = task.catch(() => {});
		task.finally(() => {
			pendingCount -= 1;
		}).catch(() => {});
		return task;
	};
	/** Converge the webserver bind to the persisted setting once both sides exist. */
	const align = () => {
		if (serverOf() === void 0) return;
		enqueueApply(currentEnabled).catch((error) => warn("align", error));
	};
	const stateOf = async () => {
		const server = serverOf();
		const enabled = currentEnabled;
		return {
			ready: server?.port !== void 0,
			enabled,
			bindHost: currentBindHost ?? null,
			migrationRequired,
			host: server?.host ?? null,
			port: server?.port ?? null,
			pending: pendingCount > 0 || server !== void 0 && server.host !== (enabled ? currentBindHost : "127.0.0.1"),
			addresses: availableAddresses(void 0, temporaryAddresses()),
			url: enabled && server?.port !== void 0 ? server.getOrigin() : null
		};
	};
	ctx.inject(["webServer"], (httpCtx) => {
		httpCtx.effect(() => httpCtx.webServer.register({
			kind: "exact",
			path: "/lan-access",
			handler: (req, res) => {
				handle(req, res).catch((error) => {
					if (error instanceof LanAccessHttpError) {
						writeJson(res, error.status, {
							ok: false,
							error: {
								code: error.code,
								message: error.message
							}
						});
						return;
					}
					writeJson(res, 500, {
						ok: false,
						error: {
							code: "internal",
							message: error instanceof Error ? error.message : String(error)
						}
					});
				});
			}
		}), "dsh-lan-access: /lan-access route");
		httpCtx.effect(() => httpCtx.webServer.register({
			kind: "exact",
			path: "/lan-access/handoff",
			handler: (req, res) => {
				handleHandoff(req, res).catch((error) => {
					writeJson(res, 500, {
						ok: false,
						error: {
							code: "internal",
							message: error instanceof Error ? error.message : String(error)
						}
					});
				});
			}
		}), "dsh-lan-access: /lan-access/handoff route");
		httpCtx.effect(() => httpCtx.webServer.register({
			kind: "exact",
			path: "/lan-access/rpc",
			handler: (req, res) => {
				handleRpc(ctx, loader, req, res, (method, ok, code, ns, namespaces) => logRpc(method, ok, code, ns, namespaces)).catch((error) => {
					writeJson(res, 500, {
						ok: false,
						error: {
							code: "internal",
							message: error instanceof Error ? error.message : String(error)
						}
					});
				});
			}
		}), "dsh-lan-access: /lan-access/rpc route");
		httpCtx.effect(() => httpCtx.webServer.register({
			kind: "exact",
			path: "/lan-access/diag",
			handler: (req, res) => {
				(async () => {
					if (!isTrustedApiRequest(req, trustedHostsOf(loader), ctx.get("webServer")?.host)) {
						writeJson(res, 403, {
							ok: false,
							error: {
								code: "forbidden",
								message: "request origin is not trusted"
							}
						});
						return;
					}
					if (req.method === "POST") {
						const body = await readJsonBody(req);
						diagReports.push({
							at: Date.now(),
							data: body
						});
						if (diagReports.length > 20) diagReports.shift();
						writeJson(res, 200, { ok: true });
						return;
					}
					writeJson(res, 200, {
						ok: true,
						value: {
							reports: diagReports,
							traffic: rpcTraffic
						}
					});
				})().catch((error) => {
					writeJson(res, 500, {
						ok: false,
						error: {
							code: "internal",
							message: error instanceof Error ? error.message : String(error)
						}
					});
				});
			}
		}), "dsh-lan-access: /lan-access/diag route");
		align();
	});
	/**
	* Mint the authenticated URL the page should navigate to after a bind move.
	* The loopback page or the page served from the currently bound address may
	* ask: it already holds access to this listener, and the process launch
	* token must not leak to any other authority.
	*/
	async function handleHandoff(req, res) {
		const server = serverOf();
		if (!isTrustedApiRequest(req, trustedHostsOf(loader), server?.host)) {
			writeJson(res, 403, {
				ok: false,
				error: {
					code: "forbidden",
					message: "request origin is not trusted"
				}
			});
			return;
		}
		if (req.method !== "GET") {
			writeJson(res, 405, {
				ok: false,
				error: {
					code: "method-error",
					message: "method not allowed"
				}
			});
			return;
		}
		const hostHeader = header(req.headers, "host");
		const hostUrl = hostHeader === void 0 ? void 0 : parseAuthority(hostHeader);
		const boundHostname = server === void 0 ? void 0 : new URL(listenerUrl(server.host, 80, false)).hostname;
		if (!(hostUrl !== void 0 && (isLoopbackHostname(hostUrl.hostname) || boundHostname !== void 0 && hostUrl.hostname === boundHostname))) {
			writeJson(res, 403, {
				ok: false,
				error: {
					code: "forbidden",
					message: "handoff is only available from the served origin"
				}
			});
			return;
		}
		const target = new URL(req.url ?? "/", "http://dsh.internal").searchParams.get("host");
		if (target === null) {
			writeJson(res, 400, {
				ok: false,
				error: {
					code: "bad-request",
					message: "expected ?host=<local IP>"
				}
			});
			return;
		}
		let selected;
		try {
			selected = selectAddress(target);
		} catch (error) {
			writeJson(res, 400, {
				ok: false,
				error: {
					code: "bad-request",
					message: error instanceof Error ? error.message : String(error)
				}
			});
			return;
		}
		if (server === void 0 || server.port === void 0) {
			writeJson(res, 503, {
				ok: false,
				error: {
					code: "not-ready",
					message: "webserver is not ready"
				}
			});
			return;
		}
		const token = currentLaunchToken();
		if (token === void 0) {
			writeJson(res, 503, {
				ok: false,
				error: {
					code: "unavailable",
					message: "the process launch token has not been advertised yet"
				}
			});
			return;
		}
		const targetUrl = new URL(listenerUrl(selected, server.port, server.protocol === "https:"));
		targetUrl.searchParams.set("token", token);
		writeJson(res, 200, {
			ok: true,
			value: { url: targetUrl.href }
		});
	}
	/** One /lan-access request: GET reads state, POST persists and applies. */
	async function handle(req, res) {
		if (new URL(req.url ?? "/", "http://dsh.internal").pathname !== "/lan-access") {
			writeJson(res, 404, {
				ok: false,
				error: {
					code: "not-found",
					message: "not found"
				}
			});
			return;
		}
		if (!isTrustedApiRequest(req, trustedHostsOf(loader), ctx.get("webServer")?.host)) {
			writeJson(res, 403, {
				ok: false,
				error: {
					code: "forbidden",
					message: "request origin is not trusted"
				}
			});
			return;
		}
		if (req.method === "GET") {
			writeJson(res, 200, {
				ok: true,
				value: await stateOf()
			});
			return;
		}
		if (req.method === "POST") {
			const payload = await readJsonBody(req);
			if (payload === null || typeof payload !== "object" || typeof payload.enabled !== "boolean") throw new LanAccessHttpError("bad-request", "expected {\"enabled\": boolean}");
			const enabled = payload.enabled;
			const bindHost = "bindHost" in payload ? payload.bindHost : currentBindHost;
			if (bindHost !== void 0 && typeof bindHost !== "string") throw new LanAccessHttpError("bad-request", "bindHost must be a concrete local IP address");
			if (enabled) try {
				selectAddress(bindHost ?? "");
			} catch (error) {
				throw new LanAccessHttpError("bad-request", error instanceof Error ? error.message : String(error));
			}
			await enqueueApply(enabled, bindHost, true);
			writeJson(res, 200, {
				ok: true,
				value: await stateOf()
			});
			return;
		}
		writeJson(res, 405, {
			ok: false,
			error: {
				code: "method-error",
				message: "method not allowed"
			}
		});
	}
	ctx.effect(() => () => {
		stopped = true;
		if (!currentEnabled) return;
		const server = serverOf();
		const entry = webserverEntry();
		const logger = ctx.logger;
		const mount = generation;
		const restore = () => {
			if (currentMountGeneration() !== mount) return;
			if (server?.host === "127.0.0.1") return;
			const fiber = entry?.fiber;
			if (fiber === void 0 || fiber.state !== FIBER_ACTIVE || fiber.update === void 0) return;
			if (fiber.config === null || typeof fiber.config !== "object") return;
			Promise.resolve(fiber.update({
				...fiber.config,
				host: "127.0.0.1"
			}, true)).catch((error) => {
				logger.warn("[dsh-lan-access] restore: %s", error instanceof Error ? error.message : String(error));
			});
		};
		outsideHmrTransaction(ctx, () => {
			setImmediate(restore);
		});
	}, "dsh-lan-access: restore loopback on removal");
}
//#endregion
export { LAN_ACCESS_STATE_FILE, apply, inject, name };
