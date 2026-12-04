import { GAP, ROW_HEIGHT } from './constants.js';

export function calcCols(w, itemSize) {
  const itemCols = Math.max(1, parseInt(itemSize) || 3);
  const colW     = (w - 11 * GAP) / 12;
  const itemW    = itemCols * colW + (itemCols - 1) * GAP;
  return Math.max(1, Math.floor((w + GAP) / (itemW + GAP)));
}

export function calcRows(w, h, itemSize) {
  if (!h || h < ROW_HEIGHT) return 1;
  const itemCols = Math.max(1, parseInt(itemSize) || 3);
  const colW     = (w - 11 * GAP) / 12;
  const itemW    = itemCols * colW + (itemCols - 1) * GAP;
  return Math.max(1, Math.floor((h + GAP) / (itemW + GAP)));
}

export function calcItemWidth(w, itemSize) {
  const itemCols = Math.max(1, parseInt(itemSize) || 3);
  const colW     = (w - 11 * GAP) / 12;
  return itemCols * colW + (itemCols - 1) * GAP;
}

export function getImageUrl(item, hassUrl) {
  const raw = item?.metadata?.images?.[0]?.url
    || item?.image?.url || item?.image || item?.thumbnail || null;
  if (!raw) return null;
  if (raw.startsWith('http')) return raw;
  return `${hassUrl}/api/music_assistant/image_proxy?url=${encodeURIComponent(raw)}`;
}

export function getUri(item)  { return item?.uri  || item?.item_id || ''; }
export function getName(item) { return item?.name || item?.title   || ''; }

// Manual items may be plain URIs or objects { uri, label, image }
export function normalizeManualItem(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    const uri = entry.trim();
    return uri ? { uri } : null;
  }
  if (typeof entry === 'object') {
    const uri = String(entry.uri ?? '').trim();
    if (!uri) return null;
    const out = { uri };
    const label = entry.label ?? entry.name;
    if (label) out.label = String(label);
    if (entry.image) out.image = String(entry.image);
    return out;
  }
  return null;
}

export function getManualUri(entry) {
  if (!entry) return '';
  return typeof entry === 'string' ? entry : (entry.uri ?? '');
}

// Secondary text for a label: artist for albums/tracks
export function getSubtitle(item) {
  const artist = item?.artists?.[0]?.name || item?.artist?.name || item?.artist || '';
  return typeof artist === 'string' ? artist : '';
}

// Turns the state of a helper entity (or a rendered template) into media_player entity ids.
export function parseEntityList(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  const str = String(value).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const arr = JSON.parse(str.replace(/'/g, '"'));
      if (Array.isArray(arr)) return parseEntityList(arr);
    } catch { /* fall through */ }
  }
  return str.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
}

// Resolves a media player reference (entity id or friendly name) against hass.states.
export function resolvePlayerRef(ref, states = {}) {
  if (!ref) return null;
  if (ref.startsWith('media_player.')) return ref;
  const lower = ref.toLowerCase();
  const match = Object.keys(states).find(id =>
    id.startsWith('media_player.') &&
    (states[id]?.attributes?.friendly_name ?? '').toLowerCase() === lower);
  return match ?? null;
}

export function isTemplate(str) {
  return typeof str === 'string' && /\{\{|\{%/.test(str);
}
