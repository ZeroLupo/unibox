'use strict'

const { app, BaseWindow, BrowserWindow, WebContentsView, ipcMain, shell, Menu, session } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const net = require('node:net')
const crypto = require('node:crypto')
const { spawn, execFile, execFileSync } = require('node:child_process')
const config = require('./config')
const catalog = require('./catalog')

const HOST = '127.0.0.1'
const CODE_URL = `http://${HOST}:${config.codeServerPort}/`
const USE_AUTH = config.codeServerAuth !== 'none'
const CHROME = path.join(__dirname, 'chrome')
const PRELOAD_SERVICE = path.join(__dirname, 'preload-service.js')
const catalogById = Object.fromEntries(catalog.map((c) => [c.id, c]))
const DOT_PALETTE = ['#7c9cff', '#f2777a', '#66c28e', '#e6b450', '#c792ea', '#4dd0e1', '#ff9e64']

// Injected into each web tab's page context so we learn when it fires a
// desktop notification (the real notification still shows). Pings us via a
// window message that the preload relays over IPC.
const NOTIFY_SHIM = `(function(){
  if (window.__uniboxNotif) return; window.__uniboxNotif = true;
  var N = window.Notification; if (!N) return;
  function W(t, o){
    try { window.postMessage({ __uniboxPing: 1 }, '*'); } catch (e) {}
    if (window.__uniboxMuted) {
      return { close: function(){}, addEventListener: function(){}, removeEventListener: function(){}, dispatchEvent: function(){ return false; }, onclick: null, onclose: null, onerror: null, onshow: null };
    }
    return new N(t, o);
  }
  try {
    W.prototype = N.prototype;
    Object.defineProperty(W, 'permission', { get: function(){ return N.permission; } });
    W.requestPermission = function(){ return N.requestPermission.apply(N, arguments); };
    window.Notification = W;
  } catch (e) {}
})();`

// Google Docs/Sheets/Drive fail with a "Loading issue — clear your cache and
// cookies" page under Chromium's third-party storage partitioning (default-on),
// which breaks their cross-site cookie/storage sharing. Restore classic behavior.
app.commandLine.appendSwitch('disable-features', 'ThirdPartyStoragePartitioning')

let baseWindow = null
let chromeView = null
let addWindow = null
const views = new Map() // id -> WebContentsView
let services = [] // live list, mirrors ~/.config/unibox/services.json
let activeId = null
let tabbarReady = false
let codeServerProc = null
let codeSecret = null
const hibernated = new Set() // service ids whose view is currently suspended
const lastSeen = new Map()   // id -> ms timestamp it was last active (idle clock)
let hibernateTimer = null
const unread = new Map()      // id -> unread count

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function configDir() { return path.join(app.getPath('home'), '.config', 'unibox') }
// A service's session partition. Services in the same `group` share one login
// (e.g. all Google apps → persist:google); otherwise it's per-service.
function partitionFor(svc) { return `persist:${svc.group || svc.id}` }
function groupForHost(host) { return /(^|\.)google\.com$/i.test(host || '') ? 'google' : '' }
function viewGone(view) { return !view || !view.webContents || view.webContents.isDestroyed() }
function isCodeServer(svc) { return svc && svc.type === 'codeserver' }

function slug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function pickColor(seed) {
  let h = 0
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return DOT_PALETTE[h % DOT_PALETTE.length]
}

function normalizeUrl(u) {
  const s = String(u || '').trim()
  if (!s) return ''
  return /^https?:\/\//i.test(s) ? s : `https://${s}`
}

function isLoopbackUrl(u) {
  try {
    const h = new URL(u).hostname
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
  } catch { return false }
}

function hostOf(u) { try { return new URL(u).hostname } catch { return '' } }
// registrable-ish domain: last two labels (google.com, slack.com, notion.so).
function regDomain(host) { return String(host || '').split('.').slice(-2).join('.') }
function sameSite(a, b) { return !!a && !!b && regDomain(a) === regDomain(b) }

// ---------------------------------------------------------------------------
// service store (persisted)
// ---------------------------------------------------------------------------

function storePath() { return path.join(configDir(), 'services.json') }

// Coerce an arbitrary (possibly hand-edited) list into valid service objects:
// drop entries with no name, clamp type, require a url for web, default a
// launcher's app to its name, and dedupe ids. Corruption self-heals.
function sanitizeServices(list) {
  const out = []
  const taken = new Set()
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!name) continue
    const type = ['web', 'launcher', 'codeserver'].includes(raw.type) ? raw.type : 'web'
    const svc = { name, type }
    if (type === 'web') {
      const url = normalizeUrl(raw.url)
      if (!url) continue
      svc.url = url
      if (raw.media) svc.media = true
    } else if (type === 'launcher') {
      svc.app = (typeof raw.app === 'string' && raw.app.trim()) || name
    }
    if (raw.keepAwake) svc.keepAwake = true
    if (raw.muted) svc.muted = true
    const base = (typeof raw.id === 'string' && raw.id.trim()) || slug(name) || 'app'
    let id = base
    let n = 1
    while (taken.has(id)) id = `${base}-${++n}`
    taken.add(id)
    svc.id = id
    svc.color = raw.color || (catalogById[id] && catalogById[id].color) || pickColor(id)
    // Shared-login group: explicit, else from catalog, else inferred from a
    // known SSO host (so existing Gmail/Calendar/Sheets tabs consolidate).
    const grp = (typeof raw.group === 'string' && raw.group.trim()) ||
      (catalogById[id] && catalogById[id].group) ||
      (svc.type === 'web' ? groupForHost(hostOf(svc.url)) : '')
    if (grp) svc.group = grp
    out.push(svc)
  }
  return out
}

function loadStore() {
  let parsed = null
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8'))
    if (Array.isArray(raw.services)) parsed = raw.services
  } catch { /* seed below */ }

  services = sanitizeServices(parsed || config.defaultServices)
  if (!services.length) services = sanitizeServices(config.defaultServices)
  saveStore() // normalize the file / seed on first run
}

// Keep VS Code from watching/indexing the whole home tree (Library, node_modules,
// caches, ...). That thrashing — 2 GB of dirtied memory in one session — is what
// took the tab down. Merge sane excludes into code-server's user settings without
// clobbering the user's own keys.
function ensureCodeServerSettings() {
  const dir = path.join(app.getPath('home'), '.local', 'share', 'code-server', 'User')
  const file = path.join(dir, 'settings.json')
  let current = {}
  try { current = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* new file */ }
  const defaults = {
    'files.watcherExclude': {
      '**/.git/objects/**': true, '**/.git/subtree-cache/**': true,
      '**/node_modules/**': true, '**/dist/**': true, '**/build/**': true,
      '**/.cache/**': true, '**/.next/**': true, '**/.venv/**': true,
      '**/Library/**': true, '**/.Trash/**': true, '**/Applications/**': true,
      '**/Movies/**': true, '**/Music/**': true, '**/Pictures/**': true,
      '**/Downloads/**': true, '**/.npm/**': true, '**/.cargo/**': true,
      '**/.rustup/**': true, '**/go/**': true, '**/.wrangler/**': true,
    },
    'search.exclude': {
      '**/node_modules': true, '**/Library': true, '**/.Trash': true,
      '**/dist': true, '**/build': true, '**/.cache': true,
    },
    'files.exclude': { '**/.DS_Store': true },
    'telemetry.telemetryLevel': 'off',
    'extensions.autoUpdate': false,
  }
  let changed = false
  for (const k of Object.keys(defaults)) {
    if (!(k in current)) { current[k] = defaults[k]; changed = true }
  }
  if (!changed) return
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(current, null, 4))
  } catch (err) {
    console.error('[unibox] could not write code-server settings:', err.message)
  }
}

function saveStore() {
  try {
    fs.mkdirSync(configDir(), { recursive: true })
    fs.writeFileSync(storePath(), JSON.stringify({ services }, null, 2))
  } catch (err) {
    console.error('[unibox] could not save services:', err.message)
  }
}

// ---------------------------------------------------------------------------
// code-server auth secret + lifecycle (unchanged behavior)
// ---------------------------------------------------------------------------

function loadSecret() {
  if (!USE_AUTH) return null
  const file = path.join(configDir(), 'secret')
  try {
    const s = fs.readFileSync(file, 'utf8').trim()
    if (s) return s
  } catch { /* create below */ }
  const s = crypto.randomBytes(24).toString('hex')
  try {
    fs.mkdirSync(configDir(), { recursive: true })
    fs.writeFileSync(file, s, { mode: 0o600 })
  } catch (err) {
    console.error('[unibox] could not persist code-server secret:', err.message)
  }
  return s
}

function augmentedEnv(extra) {
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin', path.join(app.getPath('home'), '.local', 'bin')]
  const parts = (process.env.PATH || '').split(':').filter(Boolean)
  for (const d of dirs) if (!parts.includes(d)) parts.push(d)
  return { ...process.env, PATH: parts.join(':'), ...(extra || {}) }
}

function probePort(port, host, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    socket.setTimeout(timeoutMs || 800)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => { socket.destroy(); resolve(false) })
    socket.once('timeout', () => { socket.destroy(); resolve(false) })
  })
}

function waitForPort(port, host, timeoutMs, proc) {
  const start = Date.now()
  const dead = () => proc && (proc.exitCode !== null || proc.signalCode !== null || proc.killed)
  return new Promise((resolve) => {
    const attempt = () => {
      if (dead()) return resolve(false)
      const socket = net.connect({ port, host })
      socket.setTimeout(1000)
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => { socket.destroy(); retry() })
      socket.once('timeout', () => { socket.destroy(); retry() })
    }
    const retry = () => {
      if (dead()) return resolve(false)
      if (Date.now() - start > timeoutMs) return resolve(false)
      setTimeout(attempt, 400)
    }
    attempt()
  })
}

function reclaimStalePort(port) {
  try {
    const out = execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8', env: augmentedEnv(),
    }).trim()
    if (!out) return
    for (const pid of out.split('\n').map((s) => s.trim()).filter(Boolean)) {
      let cmd = ''
      try { cmd = execFileSync('ps', ['-p', pid, '-o', 'command='], { encoding: 'utf8' }).trim() } catch { /* gone */ }
      if (/code-server|vscode-server|lib\/vscode/i.test(cmd)) {
        try { process.kill(Number(pid), 'SIGTERM') } catch { /* gone */ }
      }
    }
  } catch { /* lsof missing or nothing listening */ }
}

function startCodeServer() {
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }

    if (codeServerProc && codeServerProc.exitCode === null && !codeServerProc.killed) {
      return waitForPort(config.codeServerPort, HOST, 8000, codeServerProc).then(done)
    }

    const args = [
      '--auth', USE_AUTH ? 'password' : 'none',
      '--bind-addr', `${HOST}:${config.codeServerPort}`,
      '--disable-telemetry',
      '--disable-update-check',
      config.codeServerWorkspace,
    ]
    const env = augmentedEnv(USE_AUTH ? { PASSWORD: codeSecret } : undefined)

    let proc
    try {
      proc = spawn(config.codeServerBin, args, { env, detached: true })
    } catch (err) {
      console.error('[code-server] spawn threw:', err.message)
      return done(false)
    }

    codeServerProc = proc
    proc.on('error', (err) => { console.error('[code-server] launch error:', err.message); done(false) })
    proc.stdout.on('data', (d) => process.stdout.write(`[code-server] ${d}`))
    proc.stderr.on('data', (d) => process.stderr.write(`[code-server] ${d}`))
    proc.on('exit', (code) => { console.log(`[code-server] exited (${code})`); done(false) })

    waitForPort(config.codeServerPort, HOST, 40000, proc).then(done)
  })
}

async function bootCodeServer() {
  const svc = services.find(isCodeServer)
  if (!svc) return
  const view = views.get(svc.id)
  if (!view) return

  view.webContents.loadFile(path.join(CHROME, 'loading.html'))

  const oursAlive = codeServerProc && codeServerProc.exitCode === null && !codeServerProc.killed
  if (!oursAlive && (await probePort(config.codeServerPort, HOST, 700))) {
    reclaimStalePort(config.codeServerPort)
    // Wait for the old/dying server to actually release the port (a fixed
    // sleep guesses wrong on a busy machine and the respawn hits EADDRINUSE).
    const t0 = Date.now()
    while (Date.now() - t0 < 4000 && (await probePort(config.codeServerPort, HOST, 300))) {
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  let ok = await startCodeServer()
  if (!ok && !oursAlive) {
    // A predecessor may still have been releasing the socket — retry once.
    await new Promise((r) => setTimeout(r, 800))
    ok = await startCodeServer()
  }
  if (viewGone(view)) return
  if (ok) view.webContents.loadURL(CODE_URL)
  else view.webContents.loadFile(path.join(CHROME, 'vscode-help.html'))
}

async function reattachCodeServer() {
  const svc = services.find(isCodeServer)
  if (!svc) return
  const view = views.get(svc.id)
  if (!view) return
  if (codeServerProc && codeServerProc.exitCode === null && !codeServerProc.killed) {
    const ok = await waitForPort(config.codeServerPort, HOST, 6000, codeServerProc)
    if (!viewGone(view) && ok) { view.webContents.loadURL(CODE_URL); return }
  }
  bootCodeServer()
}

function killCodeServer() {
  const proc = codeServerProc
  if (!proc) return
  codeServerProc = null
  try {
    process.kill(-proc.pid, 'SIGTERM')
  } catch {
    try { proc.kill('SIGTERM') } catch { /* gone */ }
  }
}

// ---------------------------------------------------------------------------
// per-view wiring
// ---------------------------------------------------------------------------

function configurePartition(partition, svc) {
  const ses = session.fromPartition(partition)
  // Reads the live service object, so toggling mute takes effect immediately.
  const decide = (permission) => {
    if (permission === 'notifications') return svc.type === 'web' && !svc.muted
    if (permission === 'media') return svc.type === 'web' && !!svc.media
    return permission === 'clipboard-read' || permission === 'clipboard-sanitized-write'
  }
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(decide(permission)))
  ses.setPermissionCheckHandler((_wc, permission) => decide(permission))
}

// Web tabs may roam http(s) (SSO works) but never reach file:// or the local
// editor port. The code-server tab is pinned to loopback.
function installNavGuard(view, svc) {
  const code = isCodeServer(svc)
  const guard = (e, target) => {
    let u
    try { u = new URL(target) } catch { e.preventDefault(); return }
    const httpish = u.protocol === 'http:' || u.protocol === 'https:'
    const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    if (code) {
      if (!(httpish && loopback)) {
        e.preventDefault()
        if (httpish) shell.openExternal(target)
      }
      return
    }
    if (!httpish || loopback) e.preventDefault()
  }
  view.webContents.on('will-navigate', guard)
  view.webContents.on('will-redirect', guard)
}

function wireAutoLogin(view) {
  view.webContents.on('did-navigate', (_e, url) => {
    let pathname
    try { pathname = new URL(url).pathname } catch { return }
    if (pathname !== '/login') return
    const js =
      '(function(){var i=document.querySelector("input[name=password],input[type=password]");' +
      'if(i){i.value=' + JSON.stringify(codeSecret) + ';' +
      'var f=i.closest("form");if(f){if(f.requestSubmit)f.requestSubmit();else f.submit();}}})();'
    view.webContents.executeJavaScript(js).catch(() => {})
  })
}

function createServiceView(svc) {
  const partition = partitionFor(svc)
  configurePartition(partition, svc)

  const view = new WebContentsView({
    webPreferences: { partition, preload: PRELOAD_SERVICE },
  })
  view.setVisible(false)

  // Present a current desktop-Chrome UA so sites like Slack/WhatsApp/Google
  // don't flag an "unsupported browser". Falls back to stripping the
  // Electron/unibox tokens from the default UA.
  const ua = config.webUserAgent || view.webContents.getUserAgent().replace(/ (Electron|unibox)\/[^\s]+/g, '')
  view.webContents.setUserAgent(ua)

  const serviceHost = svc.url ? hostOf(svc.url) : ''
  view.webContents.setWindowOpenHandler(({ url, disposition }) => {
    let u
    try { u = new URL(url) } catch { return { action: 'deny' } }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { action: 'deny' }
    // Keep same-app windows in-app so sign-in (e.g. Google/Slack) completes;
    // send only genuinely external links to the default browser.
    const current = hostOf(view.webContents.getURL())
    if (sameSite(u.hostname, current) || sameSite(u.hostname, serviceHost)) {
      if (disposition === 'foreground-tab' || disposition === 'background-tab') {
        if (!viewGone(view)) view.webContents.loadURL(url) // "open in new tab" → this tab
        return { action: 'deny' }
      }
      return { action: 'allow' } // popup / OAuth window
    }
    shell.openExternal(url)
    return { action: 'deny' }
  })
  installNavGuard(view, svc)

  if (svc.type === 'codeserver') {
    if (USE_AUTH) wireAutoLogin(view)
    view.webContents.loadFile(path.join(CHROME, 'loading.html'))
  } else if (svc.type === 'launcher') {
    view.webContents.on('did-finish-load', () => {
      if (!viewGone(view)) view.webContents.send('launcher-init', { name: svc.name, app: svc.app })
    })
    view.webContents.loadFile(path.join(CHROME, 'launcher.html'))
  } else {
    view.webContents.on('did-fail-load', (_e, errorCode, _desc, _url, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return
      if (!viewGone(view)) view.webContents.loadFile(path.join(CHROME, 'load-error.html'))
    })
    view.webContents.on('did-finish-load', () => {
      if (viewGone(view)) return
      view.webContents.setZoomFactor(1) // pin to 100%; fractional zoom nudges buttons off by a pixel
      view.webContents.executeJavaScript(NOTIFY_SHIM).catch(() => {})
      applyMute(view, svc.muted)
    })
    view.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {}) // no accidental pinch-zoom
    view.webContents.loadURL(svc.url)
  }
  return view
}

// ---------------------------------------------------------------------------
// window + layout
// ---------------------------------------------------------------------------

function createWindow() {
  baseWindow = new BaseWindow({
    width: 1400,
    height: 900,
    minWidth: 820,
    minHeight: 560,
    title: 'Unibox',
    backgroundColor: '#cfccc4',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 19, y: 16 },
  })

  chromeView = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'preload-chrome.js') },
  })
  chromeView.setBackgroundColor('#cfccc4')
  chromeView.webContents.loadFile(path.join(CHROME, 'tabbar.html'))
  baseWindow.contentView.addChildView(chromeView)

  tabbarReady = false

  for (const svc of services) {
    lastSeen.set(svc.id, Date.now())
    try {
      const view = createServiceView(svc)
      baseWindow.contentView.addChildView(view)
      views.set(svc.id, view)
    } catch (err) {
      console.error(`[unibox] failed to create view for ${svc.id}:`, err.message)
    }
  }

  layout()
  baseWindow.on('resize', layout)
  baseWindow.on('closed', () => {
    if (addWindow) addWindow.close() // don't leave the Add panel orphaned
    stopHibernationLoop()
    baseWindow = null
    chromeView = null
    views.clear()
    hibernated.clear()
    lastSeen.clear()
    unread.clear()
    activeId = null
    tabbarReady = false
  })

  if (services.length) activeId = services[0].id

  chromeView.webContents.on('did-finish-load', () => {
    tabbarReady = true
    pushServices()
  })

  if (activeId) applyActive(activeId)
}

function layout() {
  if (!baseWindow) return
  const b = baseWindow.getContentBounds()
  const h = config.tabbarHeight
  chromeView.setBounds({ x: 0, y: 0, width: b.width, height: h })
  const body = { x: 0, y: h, width: b.width, height: Math.max(0, b.height - h) }
  for (const view of views.values()) view.setBounds(body)
}

function applyActive(id) {
  const view = views.get(id)
  if (!view) return
  if (activeId && activeId !== id) lastSeen.set(activeId, Date.now()) // outgoing tab's idle clock starts now
  activeId = id
  lastSeen.set(id, Date.now())
  if (unread.has(id)) { unread.delete(id); sendUnread() } // opening a tab marks it read
  for (const [vid, v] of views) v.setVisible(vid === id)
  view.webContents.focus()
}

function switchTab(id) {
  if (!services.some((s) => s.id === id)) return
  if (hibernated.has(id)) wake(id) // reload before showing
  if (!views.has(id)) return
  applyActive(id)
  if (chromeView && tabbarReady) chromeView.webContents.send('active', id)
}

function cycleTab(dir) {
  const ids = services.map((s) => s.id)
  if (!ids.length) return
  const idx = ids.indexOf(activeId)
  switchTab(ids[(idx + dir + ids.length) % ids.length])
}

function pushServices() {
  if (!chromeView || !tabbarReady) return
  chromeView.webContents.send('services', services.map((s) => ({
    id: s.id, name: s.name, color: s.color, type: s.type,
    asleep: hibernated.has(s.id), keepAwake: !!s.keepAwake, muted: !!s.muted,
  })))
  if (activeId) chromeView.webContents.send('active', activeId)
  sendUnread()
}

// ---------------------------------------------------------------------------
// unread badges
// ---------------------------------------------------------------------------

function sendUnread() {
  if (chromeView && tabbarReady) {
    chromeView.webContents.send('unread', Object.fromEntries(unread))
  }
  if (process.platform === 'darwin') {
    let total = 0
    for (const v of unread.values()) total += v
    try { app.setBadgeCount(total) } catch { /* ignore */ }
  }
}

function setUnread(id, count) {
  if (count > 0) unread.set(id, count)
  else unread.delete(id)
  sendUnread()
}

function clearAllUnread() {
  unread.clear()
  sendUnread()
}

function idForSender(sender) {
  for (const [id, view] of views) if (!viewGone(view) && view.webContents === sender) return id
  return null
}

function persistAndRefresh() {
  saveStore()
  buildMenu()
  pushServices()
}

// ---------------------------------------------------------------------------
// add / remove / reload services at runtime
// ---------------------------------------------------------------------------

function addService(spec) {
  if (!baseWindow) return false
  let svc
  if (spec && spec.catalogId) {
    if (services.some((s) => s.id === spec.catalogId)) { switchTab(spec.catalogId); return true }
    const c = catalogById[spec.catalogId]
    if (!c) return false
    svc = { id: c.id, type: c.type, name: c.name, url: c.url, app: c.app, color: c.color, media: c.media, group: c.group }
  } else {
    const base = slug(spec && spec.name) || 'app'
    // Never alias a catalog id — that would silently share its session partition.
    const taken = new Set([...services.map((s) => s.id), ...Object.keys(catalogById)])
    let id = base
    let n = 1
    while (taken.has(id)) id = `${base}-${++n}`
    const type = spec && spec.type === 'launcher' ? 'launcher' : 'web'
    svc = { id, type, name: (spec && spec.name) || 'App', color: pickColor(id) }
    if (type === 'web') {
      svc.url = normalizeUrl(spec && spec.url)
      if (!svc.url || isLoopbackUrl(svc.url)) return false // keep web tabs off the local editor / loopback
      if (spec && spec.media) svc.media = true
      const grp = groupForHost(hostOf(svc.url)) // a custom Google URL joins the shared Google login
      if (grp) svc.group = grp
    } else {
      svc.app = (spec && spec.app) || svc.name
    }
  }

  services.push(svc)
  const view = createServiceView(svc)
  views.set(svc.id, view)
  baseWindow.contentView.addChildView(view)
  layout()
  persistAndRefresh()
  switchTab(svc.id)
  if (isCodeServer(svc)) bootCodeServer()
  return true
}

function removeService(id) {
  const idx = services.findIndex((s) => s.id === id)
  if (idx < 0) return
  const svc = services[idx]
  const neighbor = services[idx + 1] || services[idx - 1]

  const view = views.get(id)
  if (view) {
    try { baseWindow.contentView.removeChildView(view) } catch { /* already gone */ }
    try { view.webContents.close() } catch { /* already gone */ }
    views.delete(id)
  }
  hibernated.delete(id)
  lastSeen.delete(id)
  unread.delete(id)
  services.splice(idx, 1)

  if (isCodeServer(svc) && !services.some(isCodeServer)) killCodeServer()

  if (activeId === id) {
    activeId = null
    if (neighbor) switchTab(neighbor.id)
  }
  layout()
  persistAndRefresh()
}

function reloadService(id) {
  const svc = services.find((s) => s.id === id)
  const view = views.get(id)
  if (!svc || !view) return
  if (svc.type === 'codeserver') { reattachCodeServer(); return }
  if (svc.type === 'launcher') { view.webContents.reload(); return }
  view.webContents.loadURL(svc.url)
}

// Wipe a web tab's cookies/storage/cache and reload — fixes a wedged session
// (e.g. Google "turn on / clear cookies"). Signs you out of that tab.
async function resetService(id) {
  const svc = services.find((s) => s.id === id)
  if (!svc || svc.type !== 'web') return
  const ses = session.fromPartition(partitionFor(svc))
  try { await ses.clearStorageData(); await ses.clearCache() } catch (err) {
    console.error('[unibox] clear failed:', err.message)
  }
  const view = views.get(id)
  if (view && !viewGone(view)) view.webContents.loadURL(svc.url)
}

function launchApp(appName, senderWC) {
  execFile('open', ['-a', appName], (err) => {
    if (err && senderWC && !senderWC.isDestroyed()) {
      senderWC.send('launch-result', { ok: false, app: appName })
    }
  })
}

// ---------------------------------------------------------------------------
// tab hibernation — sleep idle web tabs to free their renderer process
// ---------------------------------------------------------------------------

function hibernate(id) {
  if (!baseWindow || id === activeId) return
  const view = views.get(id)
  if (!view || viewGone(view) || hibernated.has(id)) return
  try {
    view.webContents.stop()
    view.webContents.loadURL('about:blank') // drop the page's heap + stop its CPU
  } catch { return }
  hibernated.add(id)
  console.log(`[unibox] slept ${id}`)
  pushServices()
}

function wake(id) {
  const svc = services.find((s) => s.id === id)
  const view = views.get(id)
  if (!svc || !view || viewGone(view) || !hibernated.has(id)) return
  hibernated.delete(id)
  if (svc.type === 'launcher') view.webContents.loadFile(path.join(CHROME, 'launcher.html'))
  else view.webContents.loadURL(svc.url) // reload the real app (login persists via partition)
  console.log(`[unibox] woke ${id}`)
  pushServices()
}

function sweepIdle() {
  if (!baseWindow) return
  const mins = config.hibernateAfterMinutes
  if (!mins || mins <= 0 || Number.isNaN(mins)) return
  const cutoff = Date.now() - mins * 60000
  for (const svc of services) {
    if (svc.id === activeId) continue
    if (svc.type !== 'web') continue // only web tabs; VS Code / launch tiles stay
    if (svc.keepAwake) continue
    if (hibernated.has(svc.id)) continue // already asleep
    if (!views.has(svc.id)) continue
    if ((lastSeen.get(svc.id) || 0) <= cutoff) hibernate(svc.id)
  }
}

function startHibernationLoop() {
  stopHibernationLoop()
  const mins = config.hibernateAfterMinutes
  if (!mins || mins <= 0 || Number.isNaN(mins)) return
  const interval = Math.max(5000, Math.min(30000, Math.floor((mins * 60000) / 3)))
  hibernateTimer = setInterval(sweepIdle, interval)
}

function stopHibernationLoop() {
  if (hibernateTimer) { clearInterval(hibernateTimer); hibernateTimer = null }
}

function toggleKeepAwake(id) {
  const svc = services.find((s) => s.id === id)
  if (!svc) return
  svc.keepAwake = !svc.keepAwake
  if (svc.keepAwake && hibernated.has(id)) wake(id)
  persistAndRefresh()
}

function applyMute(view, muted) {
  if (viewGone(view)) return
  // Silence in-app sounds (WhatsApp's ding etc.) — a separate channel from the
  // desktop notification, which the shim/permission below handle.
  try { view.webContents.setAudioMuted(!!muted) } catch { /* ignore */ }
  view.webContents.executeJavaScript('window.__uniboxMuted = ' + (muted ? 'true' : 'false')).catch(() => {})
}

function toggleMute(id) {
  const svc = services.find((s) => s.id === id)
  if (!svc) return
  svc.muted = !svc.muted
  const view = views.get(id)
  if (view) applyMute(view, svc.muted) // permission handler already reads live svc.muted
  persistAndRefresh()
}

// ---------------------------------------------------------------------------
// add panel (separate small window)
// ---------------------------------------------------------------------------

function openAddPanel() {
  if (!baseWindow) return
  if (addWindow) { addWindow.focus(); return }
  addWindow = new BrowserWindow({
    width: 480,
    height: 600,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: 'Add a service',
    backgroundColor: '#1f2330',
    webPreferences: { preload: path.join(__dirname, 'preload-add.js') },
  })
  addWindow.setMenuBarVisibility(false)
  addWindow.loadFile(path.join(CHROME, 'add.html'))
  addWindow.on('closed', () => { addWindow = null })
}

// ---------------------------------------------------------------------------
// menu / keyboard shortcuts
// ---------------------------------------------------------------------------

function buildMenu() {
  const isMac = process.platform === 'darwin'
  const directTabs = services.slice(0, 9).map((s, i) => ({
    label: s.name,
    accelerator: `CmdOrCtrl+${i + 1}`,
    click: () => switchTab(s.id),
  }))

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Add Service…', accelerator: 'CmdOrCtrl+T', click: openAddPanel },
        { label: 'Clear All Unread', accelerator: 'CmdOrCtrl+Alt+C', click: clearAllUnread },
        { type: 'separator' },
        ...directTabs,
        ...(directTabs.length ? [{ type: 'separator' }] : []),
        { label: 'Next Tab', accelerator: 'CmdOrCtrl+Alt+Right', click: () => cycleTab(1) },
        { label: 'Previous Tab', accelerator: 'CmdOrCtrl+Alt+Left', click: () => cycleTab(-1) },
        { type: 'separator' },
        { label: 'Reload Current Tab', accelerator: 'CmdOrCtrl+R', click: () => reloadService(activeId) },
        { role: 'toggleDevTools' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

ipcMain.on('switch-tab', (_e, id) => switchTab(id))
ipcMain.on('open-add', openAddPanel)
ipcMain.on('close-add', () => { if (addWindow) addWindow.close() })
ipcMain.on('add-service', (_e, spec) => { if (addService(spec) && addWindow) addWindow.close() })
ipcMain.on('retry-tab', () => reloadService(activeId))
ipcMain.on('launch-app', (e, appName) => {
  // Only honor launch from an actual launcher tab (the local launcher.html),
  // never from remote web content that happens to call the bridge.
  for (const [id, view] of views) {
    if (view.webContents === e.sender) {
      const svc = services.find((s) => s.id === id)
      if (svc && svc.type === 'launcher') launchApp(svc.app, e.sender)
      return
    }
  }
})

ipcMain.on('unread', (e, data) => {
  const id = idForSender(e.sender)
  if (!id || id === activeId || hibernated.has(id)) return
  setUnread(id, Math.max(0, (data && data.count) | 0))
})
ipcMain.on('unread-ping', (e) => {
  const id = idForSender(e.sender)
  if (!id || id === activeId || hibernated.has(id)) return
  setUnread(id, Math.max(unread.get(id) || 0, 1))
})
ipcMain.on('clear-unread', clearAllUnread)
ipcMain.on('reorder-tabs', (_e, order) => {
  if (!Array.isArray(order)) return
  const byId = new Map(services.map((s) => [s.id, s]))
  const next = []
  for (const id of order) { const s = byId.get(id); if (s) { next.push(s); byId.delete(id) } }
  for (const s of byId.values()) next.push(s) // keep any not listed
  if (next.length !== services.length) return // safety: don't drop tabs
  services = next
  persistAndRefresh() // saves order, remaps ⌘1-9, re-renders
})

ipcMain.handle('get-catalog', () => catalog.map((c) => ({
  id: c.id, name: c.name, type: c.type, color: c.color,
  added: services.some((s) => s.id === c.id),
})))

ipcMain.on('tab-menu', (_e, id) => {
  const svc = services.find((s) => s.id === id)
  if (!svc || !baseWindow) return
  const items = [{ label: `Reload ${svc.name}`, click: () => reloadService(id) }]
  if (svc.type === 'web') {
    items.push({ label: 'Clear cookies & reload (signs out)', click: () => resetService(id) })
    items.push({
      label: svc.muted ? 'Unmute' : 'Mute (silence sounds + alerts)',
      click: () => toggleMute(id),
    })
    items.push({
      label: svc.keepAwake ? 'Allow sleeping' : 'Keep awake',
      click: () => toggleKeepAwake(id),
    })
    if (!hibernated.has(id) && id !== activeId) {
      items.push({ label: 'Sleep now', click: () => hibernate(id) })
    }
  }
  items.push({ type: 'separator' }, { label: `Remove ${svc.name}`, click: () => removeService(id) })
  Menu.buildFromTemplate(items).popup({ window: baseWindow })
})

// ---------------------------------------------------------------------------
// app lifecycle
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (baseWindow) {
      if (baseWindow.isMinimized()) baseWindow.restore()
      baseWindow.focus()
    }
  })

  app.whenReady().then(() => {
    if (process.platform === 'darwin' && app.dock) {
      try { app.dock.setIcon(path.join(__dirname, 'icon.png')) } catch { /* dev only */ }
    }
    codeSecret = loadSecret()
    loadStore()
    ensureCodeServerSettings()
    buildMenu()
    createWindow()
    bootCodeServer()
    startHibernationLoop()

    app.on('activate', () => {
      if (BaseWindow.getAllWindows().length === 0) {
        createWindow()
        reattachCodeServer()
        startHibernationLoop()
      }
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', killCodeServer)
process.on('exit', killCodeServer)
process.on('SIGINT', () => { killCodeServer(); process.exit(0) })
process.on('SIGTERM', () => { killCodeServer(); process.exit(0) })
