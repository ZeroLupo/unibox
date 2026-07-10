'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('hub', {
  onServices: (cb) => ipcRenderer.on('services', (_e, list) => cb(list)),
  onActive: (cb) => ipcRenderer.on('active', (_e, id) => cb(id)),
  switchTab: (id) => ipcRenderer.send('switch-tab', id),
  openAdd: () => ipcRenderer.send('open-add'),
  tabMenu: (id) => ipcRenderer.send('tab-menu', id),
  onUnread: (cb) => ipcRenderer.on('unread', (_e, map) => cb(map)),
  clearUnread: () => ipcRenderer.send('clear-unread'),
  reorder: (ids) => ipcRenderer.send('reorder-tabs', ids),
})
