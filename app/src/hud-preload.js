'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hudHost', {
  getState: () => ipcRenderer.invoke('hud:get-state'),
  onState: (cb) => ipcRenderer.on('hud:state', (_event, data) => cb(data)),
  sendAction: (payload) => ipcRenderer.send('hud:action', payload),
  close: () => ipcRenderer.send('hud:close'),
});
