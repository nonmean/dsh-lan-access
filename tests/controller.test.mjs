import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import { availableAddresses } from '../src/bind-address.ts'

function mount(saved, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lan-controller-'))
  const file = join(root, 'lan-access.json')
  if (saved !== undefined) writeFileSync(file, JSON.stringify(saved))
  const routes = new Map()
  const warnings = []
  const listeners = new Map()
  // The launch-token capture outlives the module (HMR replacement), so drop it
  // before each mount to keep the tests independent.
  delete globalThis.__dshLanAccessLaunchToken
  let bindService
  const initialConfig = { host: '127.0.0.1', port: 3080, tls: { certFile: 'cert.pem', keyFile: 'key.pem' }, compression: 'gzip', compressionLevel: 1, compressionThresholdBytes: 1024 }
  const server = {
    host: '127.0.0.1', port: 3080, protocol: 'https:',
    getOrigin: () => `https://${server.host.includes(':') ? `[${server.host}]` : server.host}:3080`,
    register: route => { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
  }
  const updates = []
  const entry = {
    id: 'webserver', options: { name: '@deepseek-ai/dsh-host-webserver' },
    fiber: { state: 2, config: initialConfig, update: async (config, noSave) => {
      assert.equal(noSave, true)
      entry.fiber.config = config
      server.host = config.host
      updates.push({ config, store: options.hmr?.executing.getStore() })
    } },
  }
  const effects = []
  const ctx = {
    loader: { entries: () => [entry] },
    logger: { warn: (...args) => warnings.push(args.map(value => String(value)).join(' ')) },
    get: name => name === 'dshHomePath' ? (...parts) => join(root, ...parts) : name === 'webServer' ? server : name === 'hmr' ? options.hmr : undefined,
    provide: (name, value) => { if (name === 'lanAccess') bindService = value },
    effect: setup => { const dispose = setup(); effects.push(dispose); return dispose },
    inject: (deps, callback) => callback({ webServer: server, effect: setup => setup() }),
    on: (name, listener) => { listeners.set(name, listener); return () => { listeners.delete(name) } },
  }
  try {
    if (options.mountIn === undefined) apply(ctx)
    else options.mountIn.run(true, () => apply(ctx))
  } catch (error) { rmSync(root, { recursive: true }); throw error }
  async function request(method, body = undefined, headers = {}, path = '/lan-access') {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    Object.assign(req, { method, url: path, headers: { host: '127.0.0.1:3080', ...headers } })
    return await new Promise(resolve => {
      const res = { setHeader() {}, writeHead(status) { res.statusCode = status }, statusCode: 200, end(text) { resolve({ status: res.statusCode, ...JSON.parse(text) }) } }
      routes.get(path.split('?')[0])(req, res)
    })
  }
  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve))
  }
  return {
    file, warnings, request, server, entry, updates, flush,
    host: () => bindService.host,
    /** Emit the token provider's entry-URL advertisement, as WebApp does at readiness. */
    announce: entries => { listeners.get('webserver/entry-url')?.('http://127.0.0.1:3080/', entries) },
    unmount: async () => { while (effects.length > 0) await effects.pop()?.() },
    dispose: () => rmSync(root, { recursive: true }),
  }
}

test('legacy enabled settings boot loopback with a migration notice and leave the file intact', async () => {
  const app = mount({ enabled: true })
  try {
    assert.equal(app.host(), '127.0.0.1')
    const result = await app.request('GET')
    assert.equal(result.value.enabled, false)
    assert.equal(result.value.migrationRequired, true)
    assert.ok(app.warnings.length)
    assert.deepEqual(JSON.parse(readFileSync(app.file, 'utf8')), { enabled: true })
  } finally { app.dispose() }
})

test('invalid POST cannot persist or start a wildcard listener', async () => {
  const app = mount({ enabled: false })
  try {
    for (const bindHost of ['0.0.0.0', '::', 'localhost', '192.0.2.254']) {
      assert.equal((await app.request('POST', { enabled: true, bindHost })).status, 400)
    }
    assert.deepEqual(JSON.parse(readFileSync(app.file, 'utf8')), { enabled: false })
    assert.equal(app.host(), '127.0.0.1')
  } finally { app.dispose() }
})

test('enable and disable preserve TLS/compression and admit only the selected bind authority', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  const app = mount({ enabled: false })
  try {
    assert.equal((await app.request('POST', { enabled: true, bindHost })).status, 200)
    assert.equal(app.host(), bindHost)
    assert.deepEqual(app.entry.fiber.config.tls, { certFile: 'cert.pem', keyFile: 'key.pem' })
    assert.equal(app.entry.fiber.config.compression, 'gzip')
    const authority = bindHost.includes(':') ? `[${bindHost}]:3080` : `${bindHost}:3080`
    const state = await app.request('GET', undefined, { host: authority })
    assert.equal(state.status, 200)
    assert.equal(state.value.url, app.server.getOrigin())
    assert.equal((await app.request('GET', undefined, { host: 'attacker.example' })).status, 403)
    assert.equal((await app.request('GET', undefined, { host: authority, origin: 'https://attacker.example' })).status, 403)
    assert.equal((await app.request('POST', { enabled: false })).status, 200)
    assert.equal(app.host(), '127.0.0.1')
    assert.deepEqual(JSON.parse(readFileSync(app.file, 'utf8')), { enabled: false, bindHost })
  } finally { app.dispose() }
})


test('mints a tokenized handoff URL for the loopback and currently bound origins', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  const app = mount({ enabled: false })
  try {
    const authority = bindHost.includes(':') ? `[${bindHost}]:3080` : `${bindHost}:3080`
    const handoffPath = `/lan-access/handoff?host=${encodeURIComponent(bindHost)}`
    // Until the token provider advertises its entry URL, there is no
    // process-scoped credential to hand to the new authority.
    assert.equal((await app.request('GET', undefined, {}, handoffPath)).status, 503)
    app.announce([{ label: 'dsh web', url: 'http://127.0.0.1:3080/?token=test-token', open: true }])
    await app.flush()
    const handoff = await app.request('GET', undefined, {}, handoffPath)
    assert.equal(handoff.status, 200)
    assert.equal(handoff.value.url, `https://${authority}/?token=test-token`)
    // While the server listens on loopback, a page claiming the LAN authority
    // must not receive the process launch token.
    const remote = await app.request('GET', undefined, { host: authority }, handoffPath)
    assert.equal(remote.status, 403)
    // Once serving the LAN address, that authenticated page may hand off to
    // the newly selected address.
    assert.equal((await app.request('POST', { enabled: true, bindHost })).status, 200)
    const served = await app.request('GET', undefined, { host: authority }, handoffPath)
    assert.equal(served.status, 200)
    assert.equal(served.value.url, `https://${authority}/?token=test-token`)
    // Only current interface literals are accepted, and the host is required.
    assert.equal((await app.request('GET', undefined, {}, '/lan-access/handoff?host=0.0.0.0')).status, 400)
    assert.equal((await app.request('GET', undefined, {}, '/lan-access/handoff')).status, 400)
    // The minted URL is never part of the ordinary GET state.
    assert.equal((await app.request('GET')).value.handoffUrl, undefined)
  } finally { app.dispose() }
})

test('only an advertised tokenized entry yields a handoff URL', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  const app = mount({ enabled: false })
  try {
    // Untokenized and unparsable entries cannot authenticate the new authority.
    app.announce([{ label: 'plain', url: 'http://127.0.0.1:3080/', open: true }, { label: 'broken', url: 'not a url' }])
    await app.flush()
    const unavailable = `/lan-access/handoff?host=${encodeURIComponent(bindHost)}`
    assert.equal((await app.request('GET', undefined, {}, unavailable)).status, 503)
    app.announce([{ label: 'dsh web', url: 'http://127.0.0.1:3080/?token=t0k3n', open: true }])
    await app.flush()
    const handoff = await app.request('GET', undefined, {}, unavailable)
    assert.equal(handoff.status, 200)
    assert.match(handoff.value.url, /\?token=t0k3n$/)
  } finally { app.dispose() }
})

test('missing settings start disabled without creating a file', async () => {
  const app = mount()
  try {
    assert.equal(app.host(), '127.0.0.1')
    const result = await app.request('GET')
    assert.equal(result.value.migrationRequired, false)
    assert.throws(() => readFileSync(app.file), { code: 'ENOENT' })
  } finally { app.dispose() }
})

test('an unavailable saved address boots loopback and can be reselected', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  // Activation must not fail just because DHCP or a removed adapter changed
  // the interface list: the plugin has to stay mounted so the row can ask for
  // a current address.
  const app = mount({ enabled: true, bindHost: '192.0.2.254' })
  try {
    await app.flush()
    assert.equal(app.host(), '127.0.0.1')
    assert.equal(app.server.host, '127.0.0.1')
    const state = await app.request('GET')
    assert.equal(state.value.enabled, false)
    assert.equal(state.value.migrationRequired, true)
    assert.equal(state.value.bindHost, '192.0.2.254')
    assert.ok(app.warnings.some(message => String(message).includes('192.0.2.254')))
    // The saved setting is preserved until the user chooses a current address.
    assert.deepEqual(JSON.parse(readFileSync(app.file, 'utf8')), { enabled: true, bindHost: '192.0.2.254' })
    const enabled = await app.request('POST', { enabled: true, bindHost })
    assert.equal(enabled.status, 200)
    await app.flush()
    assert.equal(app.server.host, bindHost)
    assert.deepEqual(JSON.parse(readFileSync(app.file, 'utf8')), { enabled: true, bindHost })
    assert.equal((await app.request('GET')).value.migrationRequired, false)
  } finally { app.dispose() }
})

test('a saved wildcard bind also stays mountable and requires reselection', async () => {
  const app = mount({ enabled: true, bindHost: '0.0.0.0' })
  try {
    const state = await app.request('GET')
    assert.equal(state.value.enabled, false)
    assert.equal(state.value.migrationRequired, true)
  } finally { app.dispose() }
})
test('persisted enabled state binds the webserver after mount', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  const app = mount({ enabled: true, bindHost })
  try {
    await app.flush()
    assert.equal(app.server.host, bindHost)
    assert.equal(app.host(), bindHost)
    // Only the host changes; TLS and compression from the resolved config survive.
    assert.deepEqual(app.entry.fiber.config.tls, { certFile: 'cert.pem', keyFile: 'key.pem' })
    assert.equal(app.entry.fiber.config.compression, 'gzip')
  } finally { app.dispose() }
})

test('a bind restart during mount inside an HMR transaction starts a clean listener context', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  const executing = new AsyncLocalStorage()
  const app = mount({ enabled: true, bindHost }, { hmr: { executing }, mountIn: executing })
  try {
    await app.flush()
    assert.equal(app.server.host, bindHost)
    assert.ok(app.updates.length > 0)
    // The old AsyncResource approach captured the mounting transaction: the
    // listener inherited its store and every later request nested.
    assert.deepEqual(app.updates.map(update => update.store), app.updates.map(() => undefined))
  } finally { app.dispose() }
})

test('a toggle inside an HMR transaction also restarts with a clean context', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  const executing = new AsyncLocalStorage()
  const app = mount({ enabled: false }, { hmr: { executing } })
  try {
    const result = await executing.run(true, () => app.request('POST', { enabled: true, bindHost }))
    assert.equal(result.status, 200)
    await app.flush()
    assert.equal(app.server.host, bindHost)
    assert.equal(app.updates.at(-1).store, undefined)
  } finally { app.dispose() }
})

test('removing the plugin restores loopback and keeps the saved setting', async t => {
  const bindHost = availableAddresses()[0]
  if (bindHost === undefined) return t.skip('no non-loopback interface')
  const app = mount({ enabled: true, bindHost })
  try {
    await app.flush()
    assert.equal(app.server.host, bindHost)
    await app.unmount()
    await app.flush()
    assert.equal(app.server.host, '127.0.0.1')
    assert.deepEqual(JSON.parse(readFileSync(app.file, 'utf8')), { enabled: true, bindHost })
  } finally { app.dispose() }
})

test('the bundle patch never overrides the webserver row', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /id: lan-access/)
  assert.ok(!/^\s*-\s*id:\s*webserver\b/m.test(patch), 'an override restarts the listener inside the enable/disable transaction')
  assert.ok(!/host:\s*!!js/.test(patch), 'the host must not be composed from the plugin service')
})
