const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Setup
  checkRcloneFull: () => ipcRenderer.invoke('check-rclone-full'),
  createDriveRemote: () => ipcRenderer.invoke('create-drive-remote'),
  reconfigureDriveRemote: () => ipcRenderer.invoke('reconfigure-drive-remote'),
  reconnectDriveRemote: () => ipcRenderer.invoke('reconnect-drive-remote'),
  setClientId: (id, secret) => ipcRenderer.invoke('set-client-id', id, secret),
  cancelAuth: () => ipcRenderer.invoke('cancel-auth'),
  pickClientJson: () => ipcRenderer.invoke('pick-client-json'),
  monthFolder: (monthId, year, month, create) => ipcRenderer.invoke('month-folder', monthId, year, month, create),
  appVersion: () => ipcRenderer.invoke('app-version'),
  filterPreview: (folder, text, opts) => ipcRenderer.invoke('filter-preview', folder, text, opts),
  filterRun: (folder, text, opts) => ipcRenderer.invoke('filter-run', folder, text, opts),
  pickTextFile: () => ipcRenderer.invoke('pick-text-file'),
  filterList: (folder, opts) => ipcRenderer.invoke('filter-list', folder, opts),
  filterDrivePreview: (link, text, opts) => ipcRenderer.invoke('filter-drive-preview', link, text, opts),
  filterDriveRun: (link, text, opts) => ipcRenderer.invoke('filter-drive-run', link, text, opts),
  filterDriveCancel: () => ipcRenderer.invoke('filter-drive-cancel'),
  replacePreview: (historyId, folder) => ipcRenderer.invoke('replace-preview', historyId, folder),
  replacePrepare: (historyId, folder, opts) => ipcRenderer.invoke('replace-prepare', historyId, folder, opts),
  finalPreview: (historyId, folder) => ipcRenderer.invoke('final-preview', historyId, folder),
  finalPrepare: (historyId, folder, opts) => ipcRenderer.invoke('final-prepare', historyId, folder, opts),
  onFilterProgress: (callback) => ipcRenderer.on('filter-progress', (_, data) => callback(data)),
  onMenuGo: (callback) => ipcRenderer.on('menu-go', (_, page) => callback(page)),
  createPhotosRemote: () => ipcRenderer.invoke('create-photos-remote'),
  openUrl: (url) => ipcRenderer.invoke('open-url', url),
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  openFolder: (folderPath) => ipcRenderer.invoke('open-folder', folderPath),
  checkFolderAccess: (folderId) => ipcRenderer.invoke('check-folder-access', folderId),

  // Telegram
  tgStatus: () => ipcRenderer.invoke('tg-status'),
  tgConnect: (token, mode) => ipcRenderer.invoke('tg-connect', token, mode),
  tgCancel: () => ipcRenderer.invoke('tg-cancel'),
  tgTest: () => ipcRenderer.invoke('tg-test'),
  tgPrefs: (patch) => ipcRenderer.invoke('tg-prefs', patch),
  tgDisconnect: () => ipcRenderer.invoke('tg-disconnect'),
  onTgStatus: (callback) => ipcRenderer.on('tg-status', (_, data) => callback(data)),

  // Settings & history
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (patch) => ipcRenderer.invoke('save-settings', patch),
  removeHistory: (id) => ipcRenderer.invoke('remove-history', id),

  // Folder & Drive
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  validateFolder: (folderPath) => ipcRenderer.invoke('validate-folder', folderPath),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  validateDriveLink: (url) => ipcRenderer.invoke('validate-drive-link', url),
  resolveDriveTarget: (rootId, segments) => ipcRenderer.invoke('resolve-drive-target', rootId, segments),
  readShootDate: (folderPath) => ipcRenderer.invoke('read-shoot-date', folderPath),
  listFolder: (folderPath, startFromName, dest) => ipcRenderer.invoke('list-folder', folderPath, startFromName, dest),
  showInFinder: (filePath) => ipcRenderer.invoke('show-in-finder', filePath),
  publicLink: (historyId) => ipcRenderer.invoke('public-link', historyId),

  // Snappy Album (album cho khách)
  albumStatus: () => ipcRenderer.invoke('album-status'),
  albumConnect: (token, url) => ipcRenderer.invoke('album-connect', token, url),
  albumDisconnect: () => ipcRenderer.invoke('album-disconnect'),
  albumCatalog: () => ipcRenderer.invoke('album-catalog'),
  albumPrepare: (historyId) => ipcRenderer.invoke('album-prepare', historyId),
  albumCreate: (historyId, form) => ipcRenderer.invoke('album-create', historyId, form),
  albumSync: (historyId) => ipcRenderer.invoke('album-sync', historyId),
  albumSyncEdited: (historyId) => ipcRenderer.invoke('album-sync-edited', historyId),
  albumFaceConsent: (historyId, enabled) => ipcRenderer.invoke('album-face-consent', historyId, enabled),
  albumFacesScan: (historyId) => ipcRenderer.invoke('album-faces-scan', historyId),
  albumFacesCancel: () => ipcRenderer.invoke('album-faces-cancel'),
  onAlbumFacesProgress: (callback) => ipcRenderer.on('album-faces-progress', (_, data) => callback(data)),

  // Duyệt thư mục trên máy
  browsePlaces: () => ipcRenderer.invoke('browse-places'),
  browseDir: (dirPath) => ipcRenderer.invoke('browse-dir', dirPath),

  // Quản lí Google Drive
  driveList: (spec) => ipcRenderer.invoke('drive-list', spec),
  driveAbout: () => ipcRenderer.invoke('drive-about'),
  driveMkdir: (spec, name) => ipcRenderer.invoke('drive-mkdir', spec, name),
  driveTrash: (item) => ipcRenderer.invoke('drive-trash', item),
  drivePublicLink: (item) => ipcRenderer.invoke('drive-public-link', item),

  // Tải về
  selectDestFolder: () => ipcRenderer.invoke('select-dest-folder'),
  downloadStart: (req) => ipcRenderer.invoke('download-start', req),
  downloadCancel: (id) => ipcRenderer.invoke('download-cancel', id),
  downloadRetry: (id) => ipcRenderer.invoke('download-retry', id),
  downloadClear: () => ipcRenderer.invoke('download-clear'),
  downloadPause: (id) => ipcRenderer.invoke('download-pause', id),
  downloadResume: (id) => ipcRenderer.invoke('download-resume', id),
  downloadRemove: (id) => ipcRenderer.invoke('download-remove', id),
  downloadList: () => ipcRenderer.invoke('download-list'),
  revealPath: (p) => ipcRenderer.invoke('reveal-path', p),
  onDownloadsUpdate: (callback) => ipcRenderer.on('downloads-update', (_, data) => callback(data)),
  onUploadSpeed: (callback) => ipcRenderer.on('upload-speed', (_, data) => callback(data)),

  // Monitoring
  getState: () => ipcRenderer.invoke('get-state'),
  startMonitoring: (config) => ipcRenderer.invoke('start-monitoring', config),
  stopMonitoring: () => ipcRenderer.invoke('stop-monitoring'),
  cancelUpload: () => ipcRenderer.invoke('cancel-upload'),
  pauseUpload: () => ipcRenderer.invoke('pause-upload'),
  resumeUpload: () => ipcRenderer.invoke('resume-upload'),
  uploadNow: () => ipcRenderer.invoke('upload-now'),

  // Events
  onLog: (callback) => ipcRenderer.on('log', (_, data) => callback(data)),
  onStatsUpdate: (callback) => ipcRenderer.on('stats-update', (_, data) => callback(data)),
  onFilesUpdate: (callback) => ipcRenderer.on('files-update', (_, data) => callback(data)),
  onHistoryUpdate: (callback) => ipcRenderer.on('history-update', (_, data) => callback(data)),
  onStatusChange: (callback) => ipcRenderer.on('status-change', (_, data) => callback(data)),
  onUploadDone: (callback) => ipcRenderer.on('upload-done', (_, data) => callback(data)),
  onConfigOutput: (callback) => ipcRenderer.on('config-output', (_, data) => callback(data)),
});
