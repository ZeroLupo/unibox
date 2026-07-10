'use strict'

const os = require('node:os')

// Edit this file to change what shows up in the window.
module.exports = {
  // Height of the top tab strip, in pixels.
  tabbarHeight: 48,

  // --- code-server (the VS Code tab) ---------------------------------------
  // The folder code-server opens as its root. Change to any project folder.
  // Tip: for tighter security, point this at a projects dir rather than $HOME.
  codeServerWorkspace: process.env.HUB_WORKSPACE || os.homedir(),
  // Local port code-server binds to (127.0.0.1 only, never exposed).
  codeServerPort: 8092,
  // Path to the code-server binary. Leave as 'code-server' if it's on PATH,
  // or set HUB_CODE_SERVER_BIN to an absolute path.
  codeServerBin: process.env.HUB_CODE_SERVER_BIN || 'code-server',
  // 'password' (default): protect the editor with a random local secret and
  // auto-login the VS Code tab, so no other local process can reach a shell on
  // your machine. 'none': open, zero-auth (only do this if password mode ever
  // misbehaves). The secret lives in ~/.config/unibox/secret.
  codeServerAuth: 'password',

  // User-agent for web tabs. Some sites (Slack, Gmail) reject the default
  // Electron UA as an "unsupported browser". This presents a current desktop
  // Chrome so they load normally. Bump the version if a site still complains;
  // set to null to fall back to the built-in (Electron-stripped) UA.
  webUserAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',

  // Sleep (suspend) a web tab after this many idle minutes to free memory/CPU.
  // The page is dropped and reloads instantly when you click back — logins
  // persist. Sleeping tabs can't fire notifications, so pin important ones
  // with right-click > Keep awake. VS Code and launch tiles never sleep.
  // Set to 0 to disable sleeping entirely.
  hibernateAfterMinutes: process.env.HUB_HIBERNATE_MIN != null ? Number(process.env.HUB_HIBERNATE_MIN) : 20,

  // --- default tabs (first run only) ---------------------------------------
  // After first launch, your tabs live in ~/.config/unibox/services.json and
  // are managed in-app with the ＋ button and right-click > Remove. This list
  // only seeds that file the first time. Each service gets an isolated,
  // persistent session (its own login) keyed off its id: persist:<id>.
  defaultServices: [
    { id: 'slack',  type: 'web',        name: 'Slack',   url: 'https://app.slack.com/client', media: true },
    { id: 'notion', type: 'web',        name: 'Notion',  url: 'https://www.notion.so/' },
    { id: 'vscode', type: 'codeserver', name: 'VS Code' },
  ],
}
