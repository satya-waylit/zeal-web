// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Sphinx `objects.inv` (inventory format version 2) -> search entries for a DevDocs-scraped doc.
// The format: four `#` header lines (format version, project, version, compression note), then a
// zlib stream of lines `name domain:role priority uri dispname`. A trailing `$` in uri stands for
// the name, a dispname of `-` means the name, and priority -1 means "not for search".

import { inflateSync } from 'node:zlib';

const LINE = /^(.+?)\s+([^\s:]+):(\S+)\s+(-?\d+)\s+(\S*)\s+(.*)$/;

/** Parse objects.inv bytes into { project, version, items: [{ name, domain, role, priority, uri, dispname }] }. */
export function parseInventory(bytes) {
  const buf = Buffer.from(bytes);
  const header = [];
  let at = 0;
  for (let n = 0; n < 4; n++) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) throw new Error('objects.inv: truncated header');
    header.push(buf.subarray(at, nl).toString('utf8'));
    at = nl + 1;
  }
  if (header[0].trim() !== '# Sphinx inventory version 2') throw new Error(`objects.inv: expected Sphinx inventory version 2, got "${header[0].slice(0, 60)}"`);
  const field = (line, key) => (line.startsWith(`# ${key}: `) ? line.slice(key.length + 4).trim() : '');
  const items = [];
  for (const line of inflateSync(buf.subarray(at)).toString('utf8').split('\n')) {
    const m = LINE.exec(line.trimEnd());
    if (!m) continue;
    const [, name, domain, role, priority, rawUri, disp] = m;
    const uri = rawUri.endsWith('$') ? rawUri.slice(0, -1) + name : rawUri;
    items.push({ name, domain, role, priority: Number(priority), uri, dispname: disp === '-' ? name : disp });
  }
  return { project: field(header[1], 'Project'), version: field(header[2], 'Version'), items };
}

// Roles that already have a page entry (std:doc), or that are prose anchors rather than API
// objects (labels, glossary terms), stay out: DevDocs' own page entries cover them.
const STD_TYPES = { setting: 'Setting', templatetag: 'Tag', templatefilter: 'Filter', option: 'Option', envvar: 'Environment', cmdoption: 'Option' };
const ROLE_TYPES = {
  module: 'Module', class: 'Class', exception: 'Exception', function: 'Function', method: 'Method',
  classmethod: 'Method', staticmethod: 'Method', attribute: 'Attribute', property: 'Property', data: 'Variable',
  member: 'Attribute', macro: 'Macro', type: 'Type', struct: 'Struct', enum: 'Enum', enumerator: 'Constant',
};

const typeOf = ({ domain, role }) => (domain === 'std' ? STD_TYPES[role] : ROLE_TYPES[role]);

/** `api.html#x` -> DevDocs page key `api`; dirhtml `dir/` -> `dir/index`; `` -> `index`. */
function pageKey(uriPath) {
  let p = uriPath.split('?')[0];
  if (p === '' || p.endsWith('/')) p += 'index';
  return p.replace(/\.html?$/, '');
}

const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const hasId = (html, id) => html.includes(`id="${id}"`) || html.includes(`id='${id}'`);

/**
 * Map inventory items onto scraped pages. `pages` is a Map of DevDocs page key -> page HTML.
 * Returns DevDocs-style entries { name, type, path, fragment } (path without `.html`). Items on
 * pages that weren't scraped are dropped; an anchor the cleaned page no longer has falls back to
 * the page itself.
 */
export function inventoryEntries(items, pages) {
  const out = [];
  const seen = new Set();
  for (const it of items) {
    if (it.priority < 0) continue;
    const type = typeOf(it);
    if (!type) continue;
    const h = it.uri.indexOf('#');
    const path = pageKey(h < 0 ? it.uri : it.uri.slice(0, h));
    const html = pages.get(path);
    if (html == null) continue;
    const frag = h < 0 ? '' : decode(it.uri.slice(h + 1));
    const fragment = frag && hasId(html, frag) ? frag : null;
    const key = `${it.name}\0${path}\0${fragment}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: it.name, type, path, fragment });
  }
  return out;
}
