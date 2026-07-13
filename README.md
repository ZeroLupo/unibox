# Unibox

One desktop window that tabs between messaging apps, web apps, your real **VS Code**
(via `code-server`), and even native Mac apps. Each service keeps its own isolated,
persistent login. Rambox-style, but yours.

## Install (Dock app)

```bash
cd ~/unibox
npm install
npm run dist
```

That builds `dist/mac-arm64/Unibox.app`. Drag it to `/Applications` and keep it in
the Dock. It's unsigned (built locally), so it opens without a Gatekeeper prompt as
long as you don't re-download it. The Dock/app icon is the skull in `build/`.

## Run in dev

```bash
npm start
```

First launch, the VS Code tab shows a spinner while `code-server` boots, then loads
your editor. Web tabs load immediately; sign in once and they stay logged in.

## Adding & removing services

- Click **＋** in the tab strip (or `⌘T`) to open the Add panel.
- **Popular** grid — one click adds WhatsApp, Discord, Telegram, Slack, Gmail,
  Notion, ChatGPT, and more.
- **Add your own** — paste any URL for a web tab, or name a Mac app for a launch
  tile (for apps with no web version, like Signal — the tile opens the desktop app).
- **Right-click a tab** for: **Mute** (silences *all* its sound — desktop alerts and in-app dings like WhatsApp's — while unread still counts), **Clear cookies & reload** (wipes that tab's session to fix a wedged login, e.g. a Google "turn on / clear cookies" error), **Keep awake**, **Sleep now**, **Reload**, **Remove**.
- **Drag a tab** left/right to reorder it — the order and the `⌘1-9` shortcuts follow.

Your tabs live in `~/.config/unibox/services.json` and change live, no restart.

Links to *other* sites open in your default browser, but a tab's own sign-in
windows (e.g. Google/Slack OAuth popups) stay in-app so you can log in.

## Sleeping idle tabs

To keep memory and CPU down with lots of services, a web tab that's been idle
for `hibernateAfterMinutes` (default 20) is **unloaded**: its page is dropped
(freeing its memory, most of which is the loaded web app) and it stops using CPU.
Sleeping tabs dim in the strip with a hollow dot; clicking one reloads it
instantly (logins persist). VS Code and launch tiles never sleep.

Because a sleeping tab can't fire notifications, pin the ones you want kept live
with **right-click → Keep awake** (or "Sleep now" to suspend one on demand). Set
`hibernateAfterMinutes: 0` in `config.js` to disable sleeping entirely.

## Unread badges

Each web tab shows a red count badge for unread activity, read from the app's own
page title (how Slack/WhatsApp/Discord/Gmail/Telegram expose it), with desktop
notifications as a backup signal. The **Dock icon** shows the combined total.
Opening a tab clears its badge. The always-visible **Clear all** button in the tab
strip (or **⌥⌘C**, or View → Clear All Unread) wipes every badge at once.

It's best-effort: apps that don't put a count in their title or fire a notification
won't badge, and a sleeping tab keeps its last known count until you open it.

**Hate the dinging?** Right-click a tab → **Mute** to silence that platform
completely — desktop alerts *and* the in-app sound it plays itself (WhatsApp's
ding, Slack's knock). The tab's whole audio output is muted, so unmute it if you
want to hear a voice note or take a call there. The unread badge still updates,
so you stay informed without the noise. Mute persists across restarts.

## Keyboard

`⌘1-9` jumps straight to a tab. Note this shadows the same shortcut inside the
tabs (VS Code editor groups, Slack workspace switching) — that's the trade-off for
having it at your fingertips. The cycle/clear shortcuts use `⌥⌘` to stay clear of
the embedded apps.

| Shortcut | Action |
|---|---|
| `⌘1` / `⌘2` / `⌘3` | Jump to tab 1 / 2 / 3 |
| `⌥⌘→` / `⌥⌘←` | Cycle next / previous tab |
| `⌘R` | Reload the current tab (reconnects VS Code) |
| `⌥⌘C` | Clear all unread badges |
| `⌘T` | Add a service |

## How it works

- The window is an Electron `BaseWindow`. Each service is a separate
  `WebContentsView` with its own `persist:` session partition, so logins never
  collide (you can even run two accounts by adding a tab with a different partition).
  Each view is origin-pinned: web tabs may roam `http(s)` (so Google/Apple SSO
  works) but can't jump to `file://` or reach the local editor port; the VS Code
  tab is locked to loopback.
- The **VS Code** tab is different: it's not a web page. On launch the app spawns
  `code-server` on `127.0.0.1:8092` (localhost only) rooted at your home folder,
  then loads it in the tab. You get the real editor: terminal, extensions, local
  files. It's protected with a random local secret (`~/.config/unibox/secret`)
  and the tab auto-logs-in, so no other process on your machine can reach a shell
  through the port. The server is killed when you quit — and if a crash ever
  leaves one behind, the next launch reclaims the port automatically.
- Offline at launch? Slack/Notion show a Retry page and auto-reload when the
  network returns.

## Settings

Tabs are managed in-app (see above). Global settings live in [`config.js`](config.js):

- **VS Code root folder** — `codeServerWorkspace` (or `HUB_WORKSPACE=/path`).
  For tighter security, point this at a projects dir instead of your whole home.
- **Port** — `codeServerPort`.
- **code-server binary** — `codeServerBin` (or `HUB_CODE_SERVER_BIN=/path`).
- **Editor auth** — `codeServerAuth`: `'password'` (default, auto-login with a
  local secret) or `'none'` (open, only if password mode misbehaves).

The one-click catalog is in [`catalog.js`](catalog.js) — add rows to grow it.

## Requirements

- Node 18+ and npm
- `code-server` on PATH — `brew install code-server`. The packaged app looks in
  `/opt/homebrew/bin`, `/usr/local/bin`, and `~/.local/bin`, so a Homebrew install
  is found even when launched from the Dock. See the in-app VS Code tab for fallback
  instructions.

## Rebuilding the icon

The Dock icon is generated from [`build/skull.svg`](build/skull.svg):

```bash
qlmanage -t -s 1024 -o build build/skull.svg && mv build/skull.svg.png build/icon-1024.png
# then sips into build/icon.iconset/* and: iconutil -c icns build/icon.iconset -o build/icon.icns
```

Edit the SVG, regenerate `build/icon.icns` + `icon.png`, then `npm run dist` again.
