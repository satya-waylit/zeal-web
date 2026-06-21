// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later

// Preload — the only bridge between the untrusted renderer (the web core) and
// the Node-capable main process. Runs with contextIsolation ON and
// nodeIntegration OFF, so the renderer never sees `require`, `process`, or any
// Node primitive: it only sees the small, explicit `zealNative` surface below.
//
// Everything here forwards to IPC handlers validated in main.js. No Node APIs
// are exposed. Channel names are a fixed allowlist.

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const PROGRESS_CHANNEL = 'zeal:download-progress';

// Wrap a renderer-supplied progress callback so we can attach/detach the
// underlying ipcRenderer listener safely and never leak the event object.
function subscribeProgress(callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch {
      /* swallow renderer-side callback errors */
    }
  };
  ipcRenderer.on(PROGRESS_CHANNEL, listener);
  // Return an unsubscribe handle.
  return () => ipcRenderer.removeListener(PROGRESS_CHANNEL, listener);
}

contextBridge.exposeInMainWorld('zealNative', {
  // True so the web core can feature-detect: "am I in Electron?" -> enable the
  // feed-download UI; in the plain PWA this object is absent (use FS-import).
  isElectron: true,

  // Download + extract a docset from a feed URL (or dash-feed:// string).
  // Resolves with { name, title, version, path } or rejects with an Error.
  downloadDocset(feedUrlOrName) {
    return ipcRenderer.invoke('zeal:download-docset', String(feedUrlOrName ?? ''));
  },

  // CORS-free fetch of a single URL, used by the renderer's feed-download
  // pipeline as a `fetchImpl` (the main process is not subject to CORS, so this
  // is what lets the in-app catalog install feeds without a proxy). Resolves
  // with { ok, status, contentType, contentLength, bytes:Uint8Array }.
  fetchUrl(url) {
    return ipcRenderer.invoke('zeal:fetch-url', String(url ?? ''));
  },

  // List installed docsets (reads meta.json files in the docsets dir).
  listFeeds() {
    return ipcRenderer.invoke('zeal:list-feeds');
  },

  // Where docsets live on disk (informational; renderer reads via app://).
  getDocsetsDir() {
    return ipcRenderer.invoke('zeal:docsets-dir');
  },

  // Subscribe to streaming download/extract progress. Returns an unsubscribe fn.
  // payload shapes: {phase:'feed'|'download'|'extract'|'note'|'done', ...}
  onDownloadProgress(callback) {
    return subscribeProgress(callback);
  },

  // Optional global hotkey toggle (off by default; SPEC §1 "hotkey de-prioritised").
  setGlobalHotkeyEnabled(enabled) {
    return ipcRenderer.invoke('zeal:set-global-hotkey', Boolean(enabled));
  },
});
