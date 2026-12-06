// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT

// Version rules for the docset build pipeline.

const strip = (v) => String(v).replace(/^v/i, '');

/** Series a release belongs to: "major" -> "2", "minor" -> "5.7", "none" -> "latest". */
export function seriesOf(release, rule) {
  if (rule === 'none') return 'latest';
  const parts = strip(release).split('.');
  return parts.slice(0, rule === 'major' ? 1 : 2).join('.');
}

/** Numeric compare by dot segment; "latest" sorts highest. */
export function compareVersions(a, b) {
  if (a === b) return 0;
  if (a === 'latest') return 1;
  if (b === 'latest') return -1;
  const pa = strip(a).split('.');
  const pb = strip(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (parseInt(pa[i], 10) || 0) - (parseInt(pb[i], 10) || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Decide what to do with a built docdb.
 * published: catalog version entry or undefined; built: {version, release, docdbFormat}.
 */
export function planAction(published, built) {
  if (!published) return 'new';
  if (built.release !== published.release || built.docdbFormat > published.docdbFormat) return 'republish';
  return 'skip';
}

/** Newest `keep` versions plus any in `supported`; both lists newest first. */
export function prune(versions, { keep, supported = new Set() }) {
  const sorted = [...versions].sort((a, b) => compareVersions(b, a));
  const kept = new Set(sorted.slice(0, keep));
  for (const v of sorted) if (supported.has(v)) kept.add(v);
  return { keep: sorted.filter((v) => kept.has(v)), drop: sorted.filter((v) => !kept.has(v)) };
}

/** Cycles from endoflife.date whose eol is false or a date after `today` (Date or ISO string). */
export function supportedSeries(eolCycles, today) {
  const now = today instanceof Date ? today : new Date(today);
  const out = new Set();
  for (const { cycle, eol } of eolCycles) {
    if (eol === false || (typeof eol === 'string' && new Date(eol) > now)) out.add(String(cycle));
  }
  return out;
}
