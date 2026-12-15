'use strict'
const { contextBridge, ipcRenderer } = require('electron')

const INVOKE_CHANNELS = new Set([
  // window controls
  'win:minimize', 'win:maximize', 'win:close', 'app:getVersion',
  // system info & process management
  'sys:getInfo', 'sys:getCpu', 'sys:getProcesses', 'sys:getStartupItems',
  'sys:disableStartup', 'sys:killProcess',
  'sys:getOptimizationSuggestions', 'sys:freeMemory',
  'sys:getSuggestedProcessesToKill', 'sys:getServices', 'sys:controlService',
  // disk / file scanning
  'disk:listDrives', 'disk:startScan', 'disk:scanDir',
  'bigfiles:find', 'bigfiles:delete',
  'dup:find', 'dup:delete', 'dup:estimate',
  'search:status', 'search:refresh', 'search:query', 'search:open', 'search:copyPath',
  // app management
  'apps:list', 'apps:uninstall', 'apps:cleanup',
  // cleaning
  'clean:scan', 'clean:execute',
  // migration
  'migrate:listApps', 'migrate:start', 'migrate:cancel',
  // settings / whitelist
  'settings:getAll', 'settings:set',
  'whitelist:get', 'whitelist:add', 'whitelist:remove',
  // dialogs / shell
  'dialog:openDir', 'shell:openFolder', 'shell:openDirectory',
  // icons
  'icon:getForPath', 'icon:getBatch',
])

const EVENT_CHANNELS = new Set([
  'theme:change', 'disk:lowAlert', 'disk:progress', 'scan:progress', 'migrate:progress', 'clean:progress',
])

contextBridge.exposeInMainWorld('api', {
  invoke(channel, args) {
    if (!INVOKE_CHANNELS.has(channel)) throw new Error('Blocked channel: ' + channel)
    return ipcRenderer.invoke(channel, args)
  },
  on(channel, fn) {
    if (!EVENT_CHANNELS.has(channel)) throw new Error('Blocked event: ' + channel)
    const wrapped = (_, data) => fn(data)
    ipcRenderer.on(channel, wrapped)
    return () => ipcRenderer.removeListener(channel, wrapped)
  },
  off(channel) {
    ipcRenderer.removeAllListeners(channel)
  },
})
