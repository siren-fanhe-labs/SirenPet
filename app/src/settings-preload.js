'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('settingsHost', {
  load: () => ipcRenderer.invoke('settings:load'),
  onScale: callback => ipcRenderer.on('settings:scale', (_event, state) => callback(state)),
  save: (patch) => ipcRenderer.invoke('settings:save', patch),
  previewVoice: line => ipcRenderer.invoke('settings:preview-voice', line),
  testApi: (apiCfg) => ipcRenderer.invoke('settings:test-api', apiCfg),
  selectTtsMode: (mode) => ipcRenderer.invoke('settings:select-tts-mode', mode),
  bindHotkey: () => ipcRenderer.invoke('settings:bind-hotkey'),
  onHotkey: (callback) => ipcRenderer.on('settings:hotkey', (_event, hk) => callback(hk)),
  onVoiceInputMode: (callback) => ipcRenderer.on('settings:voice-input-mode', (_event, mode) => callback(mode)),
  openConfigFile: () => ipcRenderer.invoke('settings:open-config-file'),
  openExternal: (url) => ipcRenderer.invoke('settings:open-external', url),
  close: () => ipcRenderer.send('settings:close'),
});
