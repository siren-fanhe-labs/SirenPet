'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hotkeyHost', {
  getCurrent: () => ipcRenderer.invoke('hotkey:get-current'),
  confirmKey: (keyInfo) => ipcRenderer.invoke('hotkey:confirm', keyInfo),
  cancel: () => ipcRenderer.send('hotkey:cancel'),
});
