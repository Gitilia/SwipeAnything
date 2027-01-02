'use strict';

const { FolderAdapter } = require('./folder');
const { ImmichAdapter } = require('./immich');
const { NavidromeAdapter } = require('./navidrome');
const { NavidromePlaylistAdapter } = require('./navidrome-playlist');
const { JsonQueueAdapter } = require('./json-queue');

// Register new adapters here. See CONTRIBUTING.md for the full guide.
const ADAPTERS = {
  [FolderAdapter.id]: FolderAdapter,
  [ImmichAdapter.id]: ImmichAdapter,
  [NavidromeAdapter.id]: NavidromeAdapter,
  [NavidromePlaylistAdapter.id]: NavidromePlaylistAdapter,
  [JsonQueueAdapter.id]: JsonQueueAdapter,
};

function getAdapter(id) {
  return ADAPTERS[id];
}

function listAdapters() {
  return Object.values(ADAPTERS).map((AdapterClass) => ({
    id: AdapterClass.id,
    label: AdapterClass.label,
    description: AdapterClass.description,
    configSchema: AdapterClass.configSchema,
    actions: AdapterClass.actions,
  }));
}

module.exports = { ADAPTERS, getAdapter, listAdapters };
