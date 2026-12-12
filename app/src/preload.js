'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// config.json 由主进程读取（沙箱 preload 不能直接 require('fs')）
const appConfig = ipcRenderer.sendSync('config:get') || {
  model: { pic: '', skel: 'c513_02_00.skel', atlas: 'c513_02_00.atlas' },
  api: { baseUrl: '', apiKey: '', model: '' },
  roleplay: { name: '赛莲', systemPrompt: '' },
  tts: {},
};

contextBridge.exposeInMainWorld('appConfig', appConfig);

contextBridge.exposeInMainWorld('petHost', {
  isElectron: true,

  // 拖拽
  dragStart: () => ipcRenderer.send('pet:drag-start'),
  dragEnd: () => ipcRenderer.send('pet:drag-end'),

  // 窗口
  resize: (width, height) => ipcRenderer.send('pet:resize', { width, height }),
  contextMenu: () => ipcRenderer.send('pet:context-menu'),
  quit: () => ipcRenderer.send('pet:quit'),

  // 聊天面板开 / 关：width / height 是面板期望尺寸，
  // 返回 { granted, resized } —— resized 表示窗口尺寸真的变了
  setChatVisible: (visible, width, height) =>
    ipcRenderer.invoke('pet:chat-visible', { visible, width, height }),

  // 通知主进程：新尺寸下已经画出一帧，可以恢复窗口可见性了
  windowSettled: () => ipcRenderer.send('pet:window-settled'),

  // 长期记忆（config/memory.json）
  readMemory: () => ipcRenderer.invoke('memory:read'),
  writeMemory: (data) => ipcRenderer.invoke('memory:write', data),

  // 状态上报
  ready: (info) => ipcRenderer.send('pet:ready', info),
  reportState: (state) => ipcRenderer.send('pet:state', state),
  actionResult: (result) => ipcRenderer.send('pet:action-result', result),

  // 主进程 -> renderer
  onAction: (cb) => ipcRenderer.on('pet:action', (_event, data) => cb(data)),
  onCommand: (cb) => ipcRenderer.on('pet:command', (_event, data) => cb(data)),
  onChatToggle: (cb) => ipcRenderer.on('pet:chat-toggle', (_event, data) => cb(data)),
  // 主进程右键菜单修改功能开关后，把最新配置推给 renderer
  onConfigUpdated: (cb) => ipcRenderer.on('config:updated', (_event, data) => cb(data)),
  // 主进程 HTTP 桥 /chat/send 收到的语音识别文本
  onChatSend: (cb) => ipcRenderer.on('pet:chat-send', (_event, data) => cb(data)),
});
