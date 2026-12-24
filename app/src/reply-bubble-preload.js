'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('replyBubbleHost', {
  onEvent: (cb) => ipcRenderer.on('reply-bubble:event', (_e, payload) => cb(payload)),
  notifyReady: () => ipcRenderer.send('reply-bubble:ready'),
});
