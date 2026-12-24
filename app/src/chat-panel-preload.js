'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chatPanelHost', {
  onEvent: (cb) => ipcRenderer.on('chat-panel:event', (_e, payload) => cb(payload)),
  sendText: (text) => ipcRenderer.send('chat-panel:user-action', { type: 'send', text }),
  requestClose: () => ipcRenderer.send('chat-panel:user-action', { type: 'close' }),
  requestClear: () => ipcRenderer.send('chat-panel:user-action', { type: 'clear' }),
  notifyReady: () => ipcRenderer.send('chat-panel:ready'),
});
