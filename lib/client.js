window.__ModuleLoader__.load({
	id: "dsh-lan-access",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region src/client/api.ts
		/** One wire failure (network errors carry code 'network'). */
		var LanAccessApiError = class extends Error {
			code;
			constructor(code, message) {
				super(message);
				this.code = code;
			}
		};
		async function call(path, init) {
			let response;
			try {
				response = await fetch(path, init);
			} catch (error) {
				throw new LanAccessApiError("network", error instanceof Error ? error.message : String(error));
			}
			let body;
			try {
				body = await response.json();
			} catch {
				throw new LanAccessApiError("bad-response", "lan-access: response is not JSON");
			}
			const envelope = body;
			if (envelope.ok !== true || envelope.value === void 0 || typeof envelope.value !== "object") throw new LanAccessApiError(envelope.error?.code ?? "unknown", envelope.error?.message ?? "lan-access: request failed");
			return envelope.value;
		}
		/** Read the current state. */
		function getState(signal) {
			return call("/lan-access", {
				signal,
				headers: { accept: "application/json" }
			});
		}
		/** Persist and apply one enabled value (the host restarts the web server). */
		function setEnabled(enabled, bindHost) {
			return call("/lan-access", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json"
				},
				body: JSON.stringify({
					enabled,
					bindHost
				})
			});
		}
		/**
		* Mint the authenticated URL for the selected bind. Fetched before the toggle
		* (the rebind cuts off the POST response) so the page can navigate to the new
		* origin instead of retrying the one it is losing. Loopback pages only; any
		* failure returns null and the row falls back to the plain address link.
		*/
		async function getHandoffUrl(bindHost, signal) {
			try {
				const body = await (await fetch(`/lan-access/handoff?host=${encodeURIComponent(bindHost)}`, {
					signal,
					headers: { accept: "application/json" }
				})).json();
				return body.ok === true && typeof body.value?.url === "string" ? body.value.url : null;
			} catch {
				return null;
			}
		}
		//#endregion
		//#region src/client/locales.ts
		/** Simplified Chinese copy. */
		const zh = {
			addressLabel: "监听地址",
			chooseAddress: "选择本机 IP 地址",
			migration: "保存的监听地址需要重新选择：它可能缺失或已不在本机。当前仅监听回环地址，保存的设置尚未更改。",
			switchedOn: "局域网访问已开启。请打开以下地址继续：",
			switchedOff: "局域网访问已关闭，服务器现在仅监听回环地址。",
			switching: "局域网访问已开启，正在连接到新地址…",
			title: "局域网访问",
			desc: "选择一个本机 IP 地址，允许同一网络中的其他设备访问。切换后需打开新地址并重新认证。",
			urlLabel: "其他设备可访问",
			copy: "复制",
			copied: "已复制",
			applying: "正在应用更改，此页面将断开连接…",
			loading: "加载中…",
			loadFailed: "无法读取访问状态",
			saveFailed: "更改失败",
			timeout: "服务器重启后未能重新连接，请刷新页面重试"
		};
		/** English copy. */
		const en = {
			addressLabel: "Bind address",
			chooseAddress: "Select a local IP address",
			migration: "The saved bind address needs a new choice: it may be missing or no longer on this machine. Serving loopback; saved settings have not been changed.",
			switchedOn: "LAN access is on. Open the new address to continue:",
			switchedOff: "LAN access is off. The server now listens on loopback only.",
			switching: "LAN access is on. Reconnecting to the new address…",
			title: "LAN access",
			desc: "Choose one local IP for other devices to access. After switching, open the new address and authenticate again.",
			urlLabel: "Other devices can open",
			copy: "Copy",
			copied: "Copied",
			applying: "Applying change — this page will disconnect…",
			loading: "Loading…",
			loadFailed: "Failed to read the access state",
			saveFailed: "Failed to apply the change",
			timeout: "Could not reconnect after the server restart — refresh the page"
		};
		/** The plugin's locale namespace (dictionary registry key). */
		const LOCALE_NS = "lan-access";
		let service;
		/** Bind the locale service (apply time); the row re-renders on locale switches. */
		function attachLocale(locale) {
			service = locale;
		}
		/** Current active locale id ('zh' | 'en'), or a browser-language guess. */
		function activeLocale() {
			if (service !== void 0) return service.getSnapshot().active;
			if (typeof navigator !== "undefined") {
				if ((navigator.language ?? "").toLowerCase().split("-")[0] === "zh") return "zh";
			}
			return "en";
		}
		/** Resolve one copy key in the active locale. */
		function translate(key) {
			return (activeLocale() === "zh" ? zh : en)[key] ?? String(key);
		}
		/** React subscription seam for the active locale (useSyncExternalStore). */
		function subscribeLocale(fn) {
			return service?.subscribe(fn) ?? (() => {});
		}
		//#endregion
		//#region src/client/reconnect.ts
		/**
		* Pure rebind helpers for the LAN-access settings row.
		*
		* The listener binds ONE concrete interface address. A page served from any
		* other origin loses the server the moment the bind moves, so the row must
		* decide up front whether it can observe the restart at all. Keeping that
		* decision (and the new-origin construction) free of React makes it testable.
		*/
		/** Canonical WHATWG host form (IPv6 canonicalized and bracketed, lowercased). */
		function normalizeHost(host) {
			const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
			try {
				return new URL(`http://${bracketed}`).hostname.toLowerCase();
			} catch {
				return host.toLowerCase();
			}
		}
		/** Whether a hostname names the local loopback authority. */
		function isLoopbackName(host) {
			const value = normalizeHost(host);
			return value === "localhost" || value === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(value);
		}
		/** Whether two hostnames name the same interface literal (equivalent IPv6 spellings included). */
		function sameHostname(left, right) {
			return normalizeHost(left) === normalizeHost(right);
		}
		/**
		* Whether a page served from `currentHost` can still reach the server after
		* the toggle is applied. Enabling survives only when the page is already on
		* the exact address being bound; disabling survives only on a loopback page.
		* @param currentHost - the page's hostname (WHATWG form).
		* @param enabled - the target state.
		* @param bindHost - the concrete address to bind when enabling.
		* @returns true when the same origin can poll for the restart.
		*/
		function originSurvivesRebind(currentHost, enabled, bindHost) {
			return enabled ? sameHostname(currentHost, bindHost) : isLoopbackName(currentHost);
		}
		/**
		* The listener URL an enable moves to, carrying the launch token when the
		* current URL still has one.
		* @param href - the current page URL.
		* @param bindHost - the concrete address to bind.
		* @returns display origin plus link href (token included).
		*/
		function reboundTarget(href, bindHost) {
			const current = new URL(href);
			const target = new URL(current.href);
			target.hostname = normalizeHost(bindHost);
			target.search = "";
			target.hash = "";
			const token = current.searchParams.get("token");
			if (token !== null) target.searchParams.set("token", token);
			return {
				origin: target.origin,
				href: target.href
			};
		}
		//#endregion
		//#region src/client/LanAccessRow.tsx
		/**
		* LAN-access preference row in the General settings section (the DSH
		* settings-row recipe: title/description left, control right, hairline
		* separator; the section column strips the trailing one).
		*
		* The row talks to the fenced /lan-access host route directly. Flipping the
		* switch persists the plugin-owned flag and restarts the web server to bind
		* the chosen concrete interface address. The listener binds ONE address, so a
		* page served from any other origin loses the server the moment the bind
		* moves: that page cannot confirm the change by polling (its origin will never
		* answer again). The row therefore reflects such a change optimistically and
		* points at the new address instead of reporting a reconnect failure; only a
		* restart on the page's own origin is polled.
		*/
		/** Poll cadence while the web server restarts on the page's own origin. */
		const POLL_INTERVAL_MS = 600;
		/** Give up after this long without a reachable server. */
		const POLL_TIMEOUT_MS = 15e3;
		/** Re-render on locale switches (the DSH locale service is uSES-safe). */
		function useLocale() {
			return (0, react.useSyncExternalStore)(subscribeLocale, activeLocale);
		}
		/** The current page hostname, or '' outside a browser. */
		function pageHostname() {
			return typeof location !== "undefined" ? location.hostname : "";
		}
		/** Map one failure to copy: network errors and the timeout get friendly text
		*  instead of the raw "Failed to fetch" the browser reports mid-restart. */
		function messageOf(error, fallback) {
			if (error instanceof LanAccessApiError) {
				if (error.code === "timeout") return translate("timeout");
				if (error.code === "network") return fallback;
			}
			return error instanceof Error && error.message !== "" ? error.message : fallback;
		}
		/** Sleep helper. */
		function sleep(ms) {
			return new Promise((resolve) => setTimeout(resolve, ms));
		}
		const rowStyle = {
			display: "flex",
			alignItems: "center",
			gap: 8,
			padding: "16px 0",
			borderBottom: "0.5px solid var(--dsw-alias-border-l2)"
		};
		const textStyle = {
			flex: 1,
			minWidth: 0,
			display: "flex",
			flexDirection: "column",
			gap: 4,
			paddingRight: 48
		};
		const titleStyle = {
			fontSize: 14,
			fontWeight: 400,
			lineHeight: "22px",
			color: "var(--dsw-alias-label-primary)"
		};
		const descStyle = {
			fontSize: 12,
			fontWeight: 400,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-tertiary)"
		};
		const addressRowStyle = {
			display: "flex",
			flexWrap: "wrap",
			alignItems: "center",
			gap: 8,
			marginTop: 4
		};
		const addressLabelStyle = {
			fontSize: 14,
			lineHeight: "22px",
			color: "var(--dsw-alias-label-secondary)"
		};
		const selectWrapStyle = {
			position: "relative",
			display: "inline-flex",
			alignItems: "center",
			minWidth: 0,
			maxWidth: "100%"
		};
		const selectStyle = {
			appearance: "none",
			WebkitAppearance: "none",
			height: 36,
			maxWidth: "100%",
			padding: "0 34px 0 14px",
			border: "none",
			borderRadius: "var(--dsw-radius-md)",
			background: "var(--dsw-alias-bg-module-platform)",
			font: "inherit",
			fontSize: 14,
			lineHeight: "22px",
			color: "var(--dsw-alias-label-primary)",
			textOverflow: "ellipsis",
			cursor: "pointer"
		};
		/** Border-drawn chevron (adapts to the label token in light/dark). */
		const chevronStyle = {
			position: "absolute",
			right: 14,
			top: "50%",
			width: 7,
			height: 7,
			borderRight: "1.5px solid var(--dsw-alias-label-secondary)",
			borderBottom: "1.5px solid var(--dsw-alias-label-secondary)",
			transform: "translateY(-70%) rotate(45deg)",
			pointerEvents: "none"
		};
		const noticeStyle = {
			fontSize: 12,
			fontWeight: 400,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-tertiary)"
		};
		const linkStyle = {
			color: "var(--dsw-alias-state-business-primary)",
			wordBreak: "break-all"
		};
		const errorStyle = {
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-danger, #d92d20)"
		};
		const urlCodeStyle = {
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-primary)",
			background: "var(--dsw-alias-bg-module-platform)",
			padding: "2px 8px",
			borderRadius: 6
		};
		const copyStyle = {
			border: "none",
			background: "transparent",
			padding: 0,
			font: "inherit",
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-state-business-primary)",
			cursor: "pointer"
		};
		const urlRowStyle = {
			display: "flex",
			alignItems: "center",
			flexWrap: "wrap",
			gap: 8,
			marginTop: 2
		};
		/** Two-state switch matching the native DSH control (36x20 capsule, 16px thumb). */
		function Switch(props) {
			const { checked, disabled, label, onChange } = props;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				role: "switch",
				"aria-checked": checked,
				"aria-label": label,
				disabled,
				onClick: () => {
					onChange(!checked);
				},
				style: {
					position: "relative",
					flex: "0 0 auto",
					boxSizing: "border-box",
					width: 36,
					height: 20,
					padding: 2,
					border: "none",
					borderRadius: 999,
					background: checked ? "var(--dsw-alias-brand-primary)" : "var(--dsw-alias-border-l3)",
					cursor: disabled ? "default" : "pointer",
					opacity: disabled ? .5 : 1,
					transition: "background 120ms ease"
				},
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: {
					display: "block",
					width: 16,
					height: 16,
					borderRadius: "50%",
					background: checked ? "var(--dsw-alias-label-primary-foreground)" : "var(--dsw-alias-switch-thumb)",
					transform: checked ? "translateX(16px)" : "none",
					transition: "transform 120ms ease, background 120ms ease"
				} })
			});
		}
		/**
		* Render the LAN-access preference row.
		* @returns the row element tree.
		*/
		function LanAccessRow(_props) {
			useLocale();
			const [state, setState] = (0, react.useState)(null);
			const [bindHost, setBindHost] = (0, react.useState)("");
			const [reconnectUrl, setReconnectUrl] = (0, react.useState)(null);
			const [reconnectHref, setReconnectHref] = (0, react.useState)(null);
			const [notice, setNotice] = (0, react.useState)(null);
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)(null);
			const [copied, setCopied] = (0, react.useState)(false);
			const [autoReconnect, setAutoReconnect] = (0, react.useState)(false);
			const handoffRef = (0, react.useRef)(null);
			const load = (0, react.useCallback)(async () => {
				for (let attempt = 0; attempt < 6; attempt += 1) try {
					const next = await getState();
					setState(next);
					setBindHost(next.bindHost ?? "");
					setError(null);
					return;
				} catch (error) {
					if (!(error instanceof LanAccessApiError && (error.code === "network" || error.code === "not-ready"))) {
						setError(messageOf(error, translate("loadFailed")));
						return;
					}
					if (attempt < 5) await sleep(700 + attempt * 500);
				}
				setError(translate("loadFailed"));
			}, []);
			(0, react.useEffect)(() => {
				load();
			}, [load]);
			(0, react.useEffect)(() => {
				if (!autoReconnect || handoffRef.current === null) return;
				const timer = window.setTimeout(() => {
					const target = handoffRef.current;
					if (target !== null) window.location.replace(target);
				}, 800);
				return () => {
					window.clearTimeout(timer);
				};
			}, [autoReconnect]);
			/** Apply one toggle or address change; poll only when the page's own origin survives the rebind. */
			const apply = (0, react.useCallback)(async (next, hostSelection = bindHost) => {
				if (next && hostSelection === "") {
					setError(translate("chooseAddress"));
					return;
				}
				setBusy(true);
				setError(null);
				setNotice(null);
				setAutoReconnect(false);
				handoffRef.current = null;
				const persistedHost = next ? hostSelection : bindHost;
				const targetHost = next ? hostSelection : "127.0.0.1";
				const originSurvives = originSurvivesRebind(pageHostname(), next, hostSelection);
				const target = next ? reboundTarget(window.location.href, hostSelection) : void 0;
				const targetOrigin = target?.origin ?? null;
				setReconnectUrl(targetOrigin);
				setReconnectHref(target?.href ?? null);
				const handoff = next && !originSurvives ? await getHandoffUrl(hostSelection) : null;
				try {
					try {
						await setEnabled(next, persistedHost || void 0);
					} catch (error) {
						if (!(error instanceof LanAccessApiError) || error.code !== "network") throw error;
					}
					if (!originSurvives) {
						if (next) setBindHost(hostSelection);
						setState((prev) => prev === null ? prev : {
							...prev,
							enabled: next,
							host: targetHost,
							bindHost: next ? hostSelection : prev.bindHost,
							pending: false,
							url: next ? targetOrigin : null
						});
						setNotice(next ? "enabled" : "disabled");
						if (next && handoff !== null) {
							handoffRef.current = handoff;
							setAutoReconnect(true);
						}
						return;
					}
					const deadline = Date.now() + POLL_TIMEOUT_MS;
					for (;;) {
						try {
							const fresh = await getState();
							if (fresh.ready && !fresh.pending && fresh.enabled === next && fresh.host === targetHost) {
								setState(fresh);
								setBindHost(fresh.bindHost ?? "");
								setReconnectUrl(null);
								setReconnectHref(null);
								setAutoReconnect(false);
								handoffRef.current = null;
								break;
							}
						} catch {}
						if (Date.now() > deadline) throw new LanAccessApiError("timeout", translate("timeout"));
						await sleep(POLL_INTERVAL_MS);
					}
				} catch (error) {
					setReconnectUrl(null);
					setReconnectHref(null);
					setNotice(null);
					setAutoReconnect(false);
					handoffRef.current = null;
					setError(messageOf(error, translate("saveFailed")));
				} finally {
					setBusy(false);
				}
			}, [bindHost]);
			const enabled = state?.enabled ?? false;
			const ready = state?.ready === true && !busy;
			const addresses = state?.addresses ?? [];
			const hasAddress = addresses.includes(bindHost);
			const selectDisabled = !ready;
			const copyUrl = () => {
				if (state?.url === null || state?.url === void 0) return;
				navigator.clipboard?.writeText(state.url).then(() => {
					setCopied(true);
					setTimeout(() => {
						setCopied(false);
					}, 1200);
				}).catch(() => {});
			};
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: rowStyle,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: textStyle,
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: titleStyle,
							children: translate("title")
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: descStyle,
							children: translate("desc")
						}),
						state?.migrationRequired === true && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							role: "status",
							style: noticeStyle,
							children: translate("migration")
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: addressRowStyle,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: addressLabelStyle,
								children: translate("addressLabel")
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								style: selectWrapStyle,
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
									value: bindHost,
									disabled: selectDisabled,
									onChange: (event) => {
										const nextHost = event.currentTarget.value;
										setNotice(null);
										setAutoReconnect(false);
										if (enabled) {
											if (nextHost !== "") apply(true, nextHost);
										} else setBindHost(nextHost);
									},
									style: {
										...selectStyle,
										opacity: selectDisabled ? .6 : 1,
										cursor: selectDisabled ? "default" : "pointer"
									},
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
											value: "",
											disabled: enabled,
											children: translate("chooseAddress")
										}),
										bindHost !== "" && !hasAddress && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
											value: bindHost,
											children: bindHost
										}),
										addresses.map((address) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
											value: address,
											children: address
										}, address))
									]
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									"aria-hidden": "true",
									style: chevronStyle
								})]
							})]
						}),
						notice === "enabled" && autoReconnect && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							role: "status",
							style: noticeStyle,
							children: [
								translate("switching"),
								" ",
								reconnectUrl !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", {
									style: urlCodeStyle,
									children: reconnectUrl
								})
							]
						}),
						notice === "enabled" && !autoReconnect && reconnectUrl !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							role: "status",
							style: noticeStyle,
							children: [
								translate("switchedOn"),
								" ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("a", {
									href: reconnectHref ?? reconnectUrl,
									style: linkStyle,
									children: reconnectUrl
								})
							]
						}),
						notice === "disabled" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							role: "status",
							style: noticeStyle,
							children: translate("switchedOff")
						}),
						notice !== "enabled" && state?.ready === true && state.enabled && state.url !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: urlRowStyle,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: noticeStyle,
									children: translate("urlLabel")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", {
									style: urlCodeStyle,
									children: state.url
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: copyUrl,
									style: copyStyle,
									children: copied ? translate("copied") : translate("copy")
								})
							]
						}),
						state === null && !busy && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: noticeStyle,
							children: translate("loading")
						}),
						busy && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: noticeStyle,
							children: translate("applying")
						}),
						error !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							role: "alert",
							style: errorStyle,
							children: error
						})
					]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Switch, {
					checked: enabled,
					disabled: !ready || !enabled && !hasAddress,
					label: translate("title"),
					onChange: (next) => {
						apply(next);
					}
				})]
			});
		}
		//#endregion
		//#region src/client/polyfill.ts
		/** Format 16 random bytes as a UUID v4 string. */
		function uuidV4FromBytes(bytes) {
			bytes[6] = bytes[6] & 15 | 64;
			bytes[8] = bytes[8] & 63 | 128;
			const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
			return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
		}
		/** Install the polyfill when the platform lacks crypto.randomUUID. */
		function installRandomUUIDPolyfill() {
			const cryptoObj = globalThis.crypto;
			if (cryptoObj === void 0 || typeof cryptoObj.randomUUID === "function") return;
			try {
				const buffer = new Uint8Array(16);
				Object.defineProperty(cryptoObj, "randomUUID", {
					configurable: true,
					value: () => {
						cryptoObj.getRandomValues(buffer);
						return uuidV4FromBytes(buffer);
					}
				});
			} catch {}
		}
		//#endregion
		//#region src/client/connection-patch.ts
		/**
		* Whether a WHATWG hostname is a served (non-loopback) authority. This is the
		* client-side twin of the server's browser-trust fence: the page only runs
		* this code because the DSH webserver itself served it, and the server fence
		* refuses unknown Hosts — so any non-loopback hostname that served this page
		* (an IPv4 LAN literal, a DNS name, a Tailscale name, ...) is a served
		* authority. Covers plain-HTTP LAN access and HTTPS via a reverse proxy
		* (IP or hostname).
		*/
		function isServedLanHostname(hostname) {
			if (hostname === "" || hostname === "localhost" || hostname === "[::1]") return false;
			const parts = hostname.split(".");
			if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return parts[0] !== "127";
			return true;
		}
		/**
		* Widen `connection.isLoopback` to "loopback OR served LAN authority", so
		* settings-bound surfaces use host persistence on LAN pages.
		* @param connection - the ctx.connection handle (patched in place).
		* @returns the disposer restoring every patched member (HMR-safe).
		*/
		function installConnectionPatch(connection) {
			const restorers = [];
			if (typeof location !== "undefined" && new URLSearchParams(location.search).has("fixture")) return () => {};
			const originalIsLoopback = connection.isLoopback;
			try {
				Object.defineProperty(connection, "__lanAccessPatched", {
					configurable: true,
					writable: true,
					value: true
				});
			} catch {}
			try {
				Object.defineProperty(connection, "isLoopback", {
					configurable: true,
					get: () => originalIsLoopback || typeof location !== "undefined" && isServedLanHostname(location.hostname)
				});
				restorers.push(() => {
					Object.defineProperty(connection, "isLoopback", {
						configurable: true,
						writable: true,
						value: originalIsLoopback
					});
				});
			} catch {}
			return () => {
				for (const restore of restorers) try {
					restore();
				} catch {}
			};
		}
		//#endregion
		//#region src/client/index.tsx
		installRandomUUIDPolyfill();
		/**
		* Services required before mounting: only the connection, so this plugin's
		* apply runs after the connection row provides its handle but still before
		* the settings surfaces (which wait on `remote`). That ordering is what lets
		* the isLoopback widening below land before ui-settings reads
		* `remote.$host.isLoopback` for the persistence decision — a non-loopback
		* page would otherwise degrade settings to memory mode, and the Models page /
		* Plugins cards would render nothing.
		*/
		const inject = ["connection"];
		/**
		* Client plugin body.
		* @param ctx - the client cordis context (slots/locale via child fiber).
		*/
		function apply(ctx) {
			installRandomUUIDPolyfill();
			ctx.effect(() => installConnectionPatch(ctx.get("connection")), "dsh-lan-access: connection patch");
			ctx.inject(["slots", "locale"], (uiCtx) => {
				let connection;
				try {
					connection = ctx.get("connection");
				} catch {}
				attachLocale(uiCtx.locale);
				uiCtx.effect(() => {
					const offZh = uiCtx.locale.register(LOCALE_NS, "zh", zh);
					const offEn = uiCtx.locale.register(LOCALE_NS, "en", en);
					return () => {
						offZh();
						offEn();
					};
				}, "dsh-lan-access: dictionaries");
				uiCtx.slots.inject("settings.general.item", () => uiCtx.slots.register({
					name: "settings.general.item",
					id: "lan-access",
					order: 15,
					inject: () => ({})
				}, LanAccessRow));
				const report = () => {
					const count = (key) => uiCtx.slots.entries(key).length;
					fetch("/lan-access/diag", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							slots: {
								"settings.section": count("settings.section"),
								"settings.general.item": count("settings.general.item"),
								"settings.plugins.tab": count("settings.plugins.tab"),
								"settings.plugin.item": count("settings.plugin.item")
							},
							isLoopback: connection?.isLoopback === true,
							patched: connection?.__lanAccessPatched === true,
							origin: typeof location !== "undefined" ? location.origin : "no-location",
							ua: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 100) : "no-navigator"
						})
					}).catch(() => {});
				};
				report();
				setTimeout(report, 1500);
				const wideSlots = uiCtx.slots;
				const cardFace = (entry) => {
					try {
						const hooks = (entry.inject?.())?.hooks;
						return (hooks !== void 0 ? Object.values(hooks)[0] : void 0)?.getSnapshot() ?? null;
					} catch (error) {
						return { threw: String(error) };
					}
				};
				const poll = () => {
					const entries = wideSlots.entries("settings.plugin.item");
					const cardEntries = entries.map((entry) => ({
						id: entry.options?.id ?? "?",
						state: cardFace(entry)
					}));
					fetch("/lan-access/diag", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ poll: {
							entries: entries.map((entry) => entry.options?.id ?? "?"),
							entriesOfSlot: (wideSlots.entriesOfSlot?.("settings.plugin.item") ?? []).map((entry) => entry.options?.id ?? "?"),
							spec: wideSlots.specDynamic?.("settings.plugin.item") ?? null,
							cards: cardEntries,
							isLoopback: connection?.isLoopback === true,
							patched: connection?.__lanAccessPatched === true
						} })
					}).catch(() => {});
				};
				const pollStop = setInterval(poll, 2e3);
				poll();
				setTimeout(() => {
					clearInterval(pollStop);
				}, 6e4);
				uiCtx.effect(() => () => {
					clearInterval(pollStop);
				}, "dsh-lan-access: diag poll");
			});
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map