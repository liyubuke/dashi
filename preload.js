// preload.js - Secure IPC bridge exposed as window.copilotAPI

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('copilotAPI', {
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),

  // Window & Tray
  setMiniMode: (flag) => ipcRenderer.invoke('window:setMiniMode', flag),
  setAlwaysOnTop: (flag) => ipcRenderer.invoke('window:setAlwaysOnTop', flag),
  onWindowModeChanged: (cb) => ipcRenderer.on('window:modeChanged', (_e, data) => cb(data)),

  // Storage & Folders
  pickDataRoot: () => ipcRenderer.invoke('storage:pickDataRoot'),
  confirmDefaultRoot: () => ipcRenderer.invoke('storage:confirmDefaultRoot'),
  pickExternalMemoryDir: () => ipcRenderer.invoke('storage:pickExternalMemoryDir'),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  showItemInFolder: (p) => ipcRenderer.invoke('shell:showItemInFolder', p),

  // Config & Projects & Memory
  saveConfig: (patch) => ipcRenderer.invoke('config:save', patch),
  listProjects: () => ipcRenderer.invoke('project:list'),
  createProject: (payload) => ipcRenderer.invoke('project:create', payload),
  switchProject: (projectName) => ipcRenderer.invoke('project:switch', projectName),
  readMemory: (projectName) => ipcRenderer.invoke('memory:read', projectName),
  saveMemory: (projectName, data) => ipcRenderer.invoke('memory:save', { projectName, data }),
  appendMemory: (projectName, entry) => ipcRenderer.invoke('memory:append', { projectName, entry }),

  // Multi-format Docs & Inbox
  pickAndParseDocs: (payload) => ipcRenderer.invoke('docs:pickAndParse', payload),
  savePastedKnowledge: (payload) => ipcRenderer.invoke('docs:savePastedKnowledge', payload),
  listInbox: () => ipcRenderer.invoke('inbox:list'),

  // Meetings
  saveMeeting: (projectName, payload) => ipcRenderer.invoke('meeting:save', { projectName, payload }),
  listMeetings: (projectName) => ipcRenderer.invoke('meeting:list', projectName),
  readMeeting: (projectName, filename) => ipcRenderer.invoke('meeting:read', { projectName, filename }),

  // ASR
  startNativeSpeech: (locale) => ipcRenderer.invoke('asr:startNative', locale),
  stopNativeSpeech: () => ipcRenderer.invoke('asr:stopNative'),
  transcribeChunk: (payload) => ipcRenderer.invoke('asr:transcribeChunk', payload),
  setRecordingIndicator: (active) => ipcRenderer.invoke('asr:setRecordingIndicator', active),
  onAsrEvent: (cb) => ipcRenderer.on('asr:event', (_e, evt) => cb(evt)),

  // Clipboard & MCP
  copyRichMarkdown: (md) => ipcRenderer.invoke('clipboard:copyRichMarkdown', md),
  copyText: (text) => ipcRenderer.invoke('clipboard:copyText', text),
  getMcpConfigSnippet: () => ipcRenderer.invoke('mcp:getConfigSnippet'),

  // AI Workflows
  testConnection: (payload) => ipcRenderer.invoke('ai:testConnection', payload),
  pulseCheck: (payload) => ipcRenderer.invoke('ai:pulseCheck', payload),
  rescueSuggest: (payload) => ipcRenderer.invoke('ai:rescueSuggest', payload),
  streamStart: (payload) => ipcRenderer.invoke('ai:streamStart', payload),
  streamAbort: (streamId) => ipcRenderer.invoke('ai:streamAbort', streamId),
  onStreamEvent: (cb) => ipcRenderer.on('ai:streamEvent', (_e, evt) => cb(evt)),
  generateOutline: (payload) => ipcRenderer.invoke('ai:generateOutline', payload),
  generateDraft: (payload) => ipcRenderer.invoke('ai:generateDraft', payload),
  createHandoff: (payload) => ipcRenderer.invoke('ai:createHandoff', payload),
});
