'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('settingsHost', {
  load: () => ipcRenderer.invoke('settings:load'),
  save: (patch) => ipcRenderer.invoke('settings:save', patch),
  testApi: (apiCfg) => ipcRenderer.invoke('settings:test-api', apiCfg),
  openConfigFile: () => ipcRenderer.invoke('settings:open-config-file'),
  close: () => ipcRenderer.send('settings:close'),
});
