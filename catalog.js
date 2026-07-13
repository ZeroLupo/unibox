'use strict'

// One-click services for the "＋ Add" panel. `type`:
//   web        - embed the URL in its own isolated tab (most apps)
//   launcher   - no web version; opens the native macOS app instead
//   codeserver - the special VS Code (code-server) tab
// `media: true` grants mic/camera (for calls). `color` tints the tab dot.
// `group` makes services share ONE login/session (e.g. all Google apps use
// group 'google', so you sign in once for Gmail/Calendar/Sheets/Drive/Docs).
module.exports = [
  { id: 'whatsapp',  name: 'WhatsApp',  type: 'web', url: 'https://web.whatsapp.com/',       color: '#25D366', media: true },
  { id: 'discord',   name: 'Discord',   type: 'web', url: 'https://discord.com/app',          color: '#5865F2', media: true },
  { id: 'telegram',  name: 'Telegram',  type: 'web', url: 'https://web.telegram.org/a/',      color: '#2AABEE' },
  { id: 'messenger', name: 'Messenger', type: 'web', url: 'https://www.messenger.com/',        color: '#0084FF', media: true },
  { id: 'slack',     name: 'Slack',     type: 'web', url: 'https://app.slack.com/client',      color: '#611f69', media: true },
  { id: 'gmail',     name: 'Gmail',     type: 'web', url: 'https://mail.google.com/',              color: '#EA4335', group: 'google' },
  { id: 'gcal',      name: 'Calendar',  type: 'web', url: 'https://calendar.google.com/',          color: '#4285F4', group: 'google' },
  { id: 'gsheets',   name: 'Sheets',    type: 'web', url: 'https://docs.google.com/spreadsheets/u/0/', color: '#0F9D58', group: 'google' },
  { id: 'gdocs',     name: 'Docs',      type: 'web', url: 'https://docs.google.com/document/u/0/',  color: '#4285F4', group: 'google' },
  { id: 'gdrive',    name: 'Drive',     type: 'web', url: 'https://drive.google.com/',              color: '#1FA463', group: 'google' },
  { id: 'outlook',   name: 'Outlook',   type: 'web', url: 'https://outlook.office.com/mail/',  color: '#0078D4' },
  { id: 'teams',     name: 'Teams',     type: 'web', url: 'https://teams.microsoft.com/',      color: '#6264A7', media: true },
  { id: 'notion',    name: 'Notion',    type: 'web', url: 'https://www.notion.so/',            color: '#d9d9d9' },
  { id: 'chatgpt',   name: 'ChatGPT',   type: 'web', url: 'https://chatgpt.com/',              color: '#10A37F' },
  { id: 'linear',    name: 'Linear',    type: 'web', url: 'https://linear.app/',               color: '#5E6AD2' },
  { id: 'x',         name: 'X',         type: 'web', url: 'https://x.com/',                    color: '#d9d9d9' },
  { id: 'signal',    name: 'Signal',    type: 'launcher', app: 'Signal',                       color: '#3A76F0' },
  { id: 'firefox',   name: 'Firefox',   type: 'launcher', app: 'Firefox',                      color: '#FF7139' },
  { id: 'vscode',    name: 'VS Code',   type: 'codeserver',                                    color: '#007ACC' },
]
