// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT

import { compareVersions } from './versions.mjs';

export function emptyCatalog() {
  return { format: 1, generated: null, docs: [] };
}

/**
 * Insert or replace a version entry. Mutates `catalog` and returns it.
 * Creates the doc row from the recipe if missing; versions stay newest first.
 * `now` stamps `generated` (defaults to the current time).
 */
export function upsertVersion(catalog, recipe, versionEntry, now = new Date()) {
  let row = catalog.docs.find((d) => d.doc === recipe.doc);
  if (!row) {
    row = { doc: recipe.doc, name: recipe.name, color: recipe.color, icon: recipe.icon, versions: [] };
    catalog.docs.push(row);
  }
  row.versions = row.versions.filter((v) => v.version !== versionEntry.version);
  row.versions.push(versionEntry);
  row.versions.sort((a, b) => compareVersions(b.version, a.version));
  catalog.generated = now.toISOString();
  return catalog;
}

/**
 * Drop a version (and the doc row if it becomes empty). Mutates `catalog` and returns it.
 * `now` stamps `generated` (defaults to the current time).
 */
export function removeVersion(catalog, doc, version, now = new Date()) {
  const row = catalog.docs.find((d) => d.doc === doc);
  if (!row) return catalog;
  row.versions = row.versions.filter((v) => v.version !== version);
  if (!row.versions.length) catalog.docs = catalog.docs.filter((d) => d !== row);
  catalog.generated = now.toISOString();
  return catalog;
}
