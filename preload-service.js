'use strict'

// Safe bridge for the local error/help/launcher pages. Harmless if a remote
// service page ever calls it: retry only reloads its own tab, and launch just
// opens the desktop app tied to this tab.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('hub', {
  retry: () => ipcRenderer.send('retry-tab'),
  launch: (appName) => ipcRenderer.send('launch-app', appName),
  onLauncherInit: (cb) => ipcRenderer.on('launcher-init', (_e, data) => cb(data)),
  onLaunchResult: (cb) => ipcRenderer.on('launch-result', (_e, data) => cb(data)),
})

// --- unread detection -------------------------------------------------------
// Most web apps put their unread count in the page title, e.g. "(3) Slack",
// "[5] Discord", "Inbox (12)". Parse it and report changes to the main process.
function parseCount(t) {
  if (!t) return 0
  const m = t.match(/\((\d+)\+?\)/) || t.match(/\[(\d+)\+?\]/) || t.match(/(\d+)\s+(?:new|unread)/i)
  if (m) { const n = parseInt(m[1], 10); return n > 0 ? Math.min(n, 999) : 0 }
  return 0
}

let lastCount = -1
function pollTitle() {
  const c = parseCount(document.title)
  if (c !== lastCount) { lastCount = c; ipcRenderer.send('unread', { count: c }) }
}
setInterval(pollTitle, 2000)
document.addEventListener('DOMContentLoaded', pollTitle)
window.addEventListener('load', pollTitle)

// Relay notification pings from the injected page-context shim (see NOTIFY_SHIM).
window.addEventListener('message', (e) => {
  if (e.source === window && e.data && e.data.__uniboxPing) ipcRenderer.send('unread-ping')
})
