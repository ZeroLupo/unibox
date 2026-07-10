'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('add', {
  getCatalog: () => ipcRenderer.invoke('get-catalog'),
  addCatalog: (id) => ipcRenderer.send('add-service', { catalogId: id }),
  addCustom: (spec) => ipcRenderer.send('add-service', spec),
  close: () => ipcRenderer.send('close-add'),
})
