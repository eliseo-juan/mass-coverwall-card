import { localize } from './localize.js';
import { ROW_HEIGHT, GAP } from './constants.js';
import {
  calcCols, calcRows, calcItemWidth, getImageUrl, getUri, getName, getSubtitle,
  normalizeManualItem, parseEntityList, resolvePlayerRef, isTemplate,
} from './utils.js';
import { setLastDetectedLayout, detectLayout } from './layout.js';

class MassPlaylistCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass           = null;
    this._config         = {};
    this._items          = [];
    this._loading        = false;
    this._error          = null;
    this._rendered       = false;
    this._configEntryId  = null;
    this._resizeObserver = null;
    this._containerW     = 0;
    this._containerH     = 0;
  }

  static getConfigElement() { return document.createElement('mass-coverwall-card-editor'); }
  static getStubConfig()    { return { entity_id: [], media_type: 'playlist', order_by: 'timestamp_added_desc', item_size: 3 }; }

  getGridOptions() {
    return { columns: 12, rows: 2, min_columns: 3, min_rows: 1, max_columns: 12 };
  }

  setConfig(config) {
    if (!config.entity_id && !config.entity_template) {
      throw new Error('mass-coverwall-card: entity_id or entity_template is required');
    }
    // Backward compat: entity_id used to be a string, now it's an array
    const rawId    = config.entity_id ?? [];
    const entityId = Array.isArray(rawId) ? rawId : [rawId];
    // Migrate legacy entity_ids into entity_id array
    const legacy = (config.entity_ids ?? []).filter(e => e && !entityId.includes(e));
    this._config = {
      media_type:   'playlist',
      order_by:     'timestamp_added_desc',
      item_size:    3,
      manual_items: [],
      enqueue:        'play',
      favorites_only: false,
      shuffle:        false,
      show_labels:    false,
      ...config,
      entity_id: [...entityId, ...legacy].filter(Boolean),
    };
    this._configEntryId = null;
    if (this._rendered) this._fetchItems();
  }

  // Returns all configured entity references (media players and/or helpers)
  _getEntities() {
    return (this._config.entity_id ?? []).filter(e => typeof e === 'string' && e.trim());
  }

  // Resolves the configured references into media_player entity ids.
  // - media_player.*            → used as is
  // - input_select / select / input_text / sensor / … → its state (entity id(s) or friendly name)
  // - entity_template (Jinja)   → rendered by Home Assistant
  async _resolvePlayers() {
    const states = this._hass?.states ?? {};
    const refs   = [];

    if (isTemplate(this._config.entity_template)) {
      refs.push(...parseEntityList(await this._renderTemplate(this._config.entity_template)));
    } else if (this._config.entity_template) {
      refs.push(...parseEntityList(this._config.entity_template));
    }

    for (const id of this._getEntities()) {
      if (isTemplate(id)) {
        refs.push(...parseEntityList(await this._renderTemplate(id)));
      } else if (id.startsWith('media_player.')) {
        refs.push(id);
      } else {
        refs.push(...parseEntityList(states[id]?.state));
      }
    }

    const players = refs.map(r => resolvePlayerRef(r, states)).filter(Boolean);
    return [...new Set(players)];
  }

  _renderTemplate(template) {
    const conn = this._hass?.connection;
    if (!conn?.subscribeMessage) return Promise.resolve('');
    return new Promise(resolve => {
      let unsub  = null;
      let done   = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (unsub) unsub();
        resolve(value);
      };
      const timer = setTimeout(() => finish(''), 5000);
      conn.subscribeMessage(
        (msg) => finish(msg?.result ?? ''),
        { type: 'render_template', template, strict: false },
      ).then(u => { unsub = u; if (done) u(); })
       .catch(() => finish(''));
    });
  }

  set hass(hass) {
    const oldLang = this._hass?.language;
    const first = !this._hass;
    this._hass  = hass;
    if (first) {
      this._render();
      this._fetchItems();
    } else if (this._hass?.language !== oldLang && this._rendered) {
      this._updateGrid();
    }
  }

  connectedCallback() {
    setLastDetectedLayout(detectLayout(this));
    if (this._hass && !this._rendered) { this._render(); this._fetchItems(); }
  }

  disconnectedCallback() { this._resizeObserver?.disconnect(); }

  // ─── Data ─────────────────────────────────────────────────────────────────

  async _getConfigEntryId() {
    if (this._configEntryId) return this._configEntryId;
    try {
      const entries = await this._hass.callWS({ type: 'config/entity_registry/list' });
      const players = await this._resolvePlayers();
      const entry   = entries.find(e => players.includes(e.entity_id) && e.config_entry_id)
        ?? entries.find(e => e.platform === 'music_assistant' && e.entity_id?.startsWith('media_player.') && e.config_entry_id);
      if (entry?.config_entry_id) this._configEntryId = entry.config_entry_id;
    } catch (_) { /* silent — config_entry_id may be provided manually */ }
    return this._configEntryId;
  }

  async _fetchItems() {
    if (!this._hass) return;

    if (this._config.order_by === 'manual') {
      await this._resolveManualItems();
      return;
    }

    this._loading = true;
    this._error   = null;
    this._updateGrid();

    const configEntryId = this._config.config_entry_id || await this._getConfigEntryId();
    if (!configEntryId) {
      this._error   = localize('error_instance_not_found', this._hass?.language);
      this._loading = false;
      this._updateGrid();
      return;
    }

    try {
      const result = await this._hass.callWS({
        type:         'call_service',
        domain:       'music_assistant',
        service:      'get_library',
        service_data: {
          config_entry_id: configEntryId,
          media_type:      this._config.media_type || 'playlist',
          order_by:        this._config.order_by,
          limit:           this._getVisibleCount(),
          offset:          0,
          ...(this._config.favorites_only ? { favorite: true } : {}),
        },
        return_response: true,
      });
      const data  = result?.response ?? result;
      this._items = data?.items || (Array.isArray(data) ? data : []);
    } catch (err) {
      this._error = err.message || localize('error_loading_content', this._hass?.language);
    }

    this._loading = false;
    this._updateGrid();
  }

  async _resolveManualItems() {
    this._loading = true;
    this._error   = null;
    this._updateGrid();

    const entries = (this._config.manual_items ?? []).map(normalizeManualItem).filter(Boolean);
    if (!entries.length) {
      this._items   = [];
      this._loading = false;
      this._updateGrid();
      return;
    }

    const configEntryId = this._config.config_entry_id || await this._getConfigEntryId();
    if (!configEntryId) {
      this._error   = localize('error_instance_not_found', this._hass?.language);
      this._loading = false;
      this._updateGrid();
      return;
    }

    // Fetch the full library and match by URI to preserve manual order
    try {
      const result = await this._hass.callWS({
        type:         'call_service',
        domain:       'music_assistant',
        service:      'get_library',
        service_data: {
          config_entry_id: configEntryId,
          media_type:      this._config.media_type || 'playlist',
          limit:           500,
          offset:          0,
        },
        return_response: true,
      });
      const data     = result?.response ?? result;
      const allItems = data?.items || (Array.isArray(data) ? data : []);
      const byUri    = Object.fromEntries(allItems.map(item => [item.uri, item]));
      this._items    = entries.map(({ uri, label, image }) => {
        const found = byUri[uri];
        // Items outside the library are shown only when they carry their own label or cover
        if (!found && !label && !image) return null;
        const item = found ? { ...found } : { uri, name: label || uri };
        if (label) item._label = label;
        if (image) item._image = image;
        return item;
      }).filter(Boolean);
    } catch (err) {
      this._error = err.message || 'Error loading manual items';
    }
    this._loading = false;
    this._updateGrid();
  }

  // ─── Layout ───────────────────────────────────────────────────────────────

  _calcCols(w)       { return calcCols(w, this._config.item_size); }
  _calcRows(w, h)    { return calcRows(w, h, this._config.item_size); }

  _getVisibleCount() {
    const w          = this._containerW || this.offsetWidth  || 300;
    const h          = this._containerH || this.offsetHeight || (2 * ROW_HEIGHT + GAP);
    const cols       = this._calcCols(w);
    const configRows = this._config.rows ? Math.max(1, parseInt(this._config.rows)) : null;
    const rows       = configRows ?? this._calcRows(w, h);
    return cols * rows;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  _getImageUrl(item) {
    const hassUrl = this._hass?.auth?.data?.hassUrl || '';
    if (item?._image) {
      return /^(https?:|data:|\/)/.test(item._image) ? item._image : getImageUrl({ image: item._image }, hassUrl);
    }
    return getImageUrl(item, hassUrl);
  }
  _getUri(item)      { return getUri(item); }
  _getName(item)     { return item?._label || getName(item); }

  async _play(item) {
    const uri      = this._getUri(item);
    if (!uri) return;
    const entities = await this._resolvePlayers();
    if (!entities.length) return;
    const mediaType = item?.media_type || this._config.media_type || 'playlist';

    for (const entityId of entities) {
      try {
        await this._hass.callService('music_assistant', 'play_media', {
          entity_id:  entityId,
          media_id:   uri,
          media_type: mediaType,
          enqueue:    this._config.enqueue || 'play',
        });
      } catch {
        try {
          await this._hass.callService('media_player', 'play_media', {
            entity_id:          entityId,
            media_content_id:   uri,
            media_content_type: mediaType,
            enqueue:            this._config.enqueue || 'play',
          });
        } catch { continue; /* skip unreachable entity */ }
      }
      if (this._config.shuffle) {
        try {
          await this._hass.callService('media_player', 'shuffle_set', { entity_id: entityId, shuffle: true });
        } catch { /* player may not support shuffle */ }
      }
    }
  }

  // ─── Render ───────────────────────────────────────────────────────────────

  _render() {
    if (this._rendered) return;
    this._rendered = true;

    const style = document.createElement('style');
    style.textContent = `
      :host { display: block; width: 100%; height: 100%; box-sizing: border-box; overflow: hidden; }
      #root { width: 100%; height: 100%; box-sizing: border-box; }

      .grid {
        display: grid;
        width: 100%; height: 100%;
        box-sizing: border-box;
        grid-template-columns: repeat(var(--pl-cols, 4), 1fr);
        grid-template-rows: repeat(var(--pl-rows, 2), 1fr);
        gap: ${GAP}px;
        overflow: hidden;
      }

      .item {
        position: relative;
        border-radius: var(--ha-card-border-radius, 12px);
        overflow: hidden;
        background: var(--card-background-color, var(--ha-card-background, #1c1c1e));
        cursor: pointer;
        box-shadow: var(--ha-card-box-shadow, none);
        border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, transparent);
        transition: filter 0.15s ease, transform 0.12s ease;
        -webkit-tap-highlight-color: transparent;
        outline: none;
        min-width: 0; min-height: 0;
      }

      .item:hover         { filter: brightness(1.1); }
      .item:active        { transform: scale(0.95); filter: brightness(0.88); }
      .item:focus-visible { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: 2px; }

      .item img { display: block; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }

      .placeholder {
        width: 100%; height: 100%;
        display: flex; align-items: center; justify-content: center;
        background: var(--secondary-background-color, rgba(255,255,255,0.05));
      }
      .placeholder svg { width: 40%; height: 40%; fill: var(--secondary-text-color, #9e9e9e); opacity: 0.4; }

      .label {
        position: absolute; left: 0; right: 0; bottom: 0;
        padding: 18px 8px 6px;
        background: linear-gradient(to top, rgba(0,0,0,0.75), rgba(0,0,0,0));
        color: #fff;
        font-family: var(--primary-font-family, inherit);
        pointer-events: none;
        z-index: 1;
        overflow: hidden;
      }
      .label .title, .label .subtitle {
        display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .label .title    { font-size: 12px; font-weight: 500; line-height: 1.3; }
      .label .subtitle { font-size: 11px; opacity: 0.8; line-height: 1.3; }

      .item::after {
        content: ''; position: absolute; inset: 0;
        background: var(--primary-color, #03a9f4);
        opacity: 0; pointer-events: none;
        transition: opacity 0.25s ease;
      }
      .item.tapped::after { opacity: 0.15; }

      .state {
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        width: 100%; height: 100%; gap: 8px; padding: 20px; box-sizing: border-box;
        color: var(--secondary-text-color, #9e9e9e);
        font-size: 13px; font-family: var(--primary-font-family, inherit); text-align: center;
      }

      .skeleton {
        background: linear-gradient(
          135deg,
          var(--card-background-color, #1c1c1e) 25%,
          var(--secondary-background-color, rgba(255,255,255,0.07)) 50%,
          var(--card-background-color, #1c1c1e) 75%
        );
        background-size: 200% 100%;
        animation: shimmer 1.4s ease-in-out infinite;
      }
      @keyframes shimmer {
        0%   { background-position: 200% 0; }
        100% { background-position: -200% 0; }
      }
    `;

    this.shadowRoot.appendChild(style);

    const root = document.createElement('div');
    root.id    = 'root';
    this.shadowRoot.appendChild(root);

    this._resizeObserver = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (Math.abs(w - this._containerW) > 1 || Math.abs(h - this._containerH) > 1) {
        this._containerW = w;
        this._containerH = h;
        this._updateGrid();
      }
    });
    this._resizeObserver.observe(this);
    this._updateGrid();
  }

  _updateGrid() {
    if (!this._rendered) return;
    const root = this.shadowRoot.getElementById('root');
    if (!root) return;

    const lang = this._hass?.language || 'en';

    const w          = this._containerW || this.offsetWidth  || 300;
    const h          = this._containerH || this.offsetHeight || (2 * ROW_HEIGHT + GAP);
    const cols       = this._calcCols(w);
    const configRows = this._config.rows ? Math.max(1, parseInt(this._config.rows)) : null;
    const rows       = configRows ?? this._calcRows(w, h);

    // In Masonry (or any layout without a fixed parent height), set the host
    // height explicitly so the card expands to show all requested rows.
    if (configRows) {
      const itemW = calcItemWidth(w, this._config.item_size);
      this.style.height = `${Math.round(rows * itemW + (rows - 1) * GAP)}px`;
    } else {
      this.style.height = '';
    }

    if (this._loading) {
      const grid = document.createElement('div');
      grid.className = 'grid';
      grid.style.setProperty('--pl-cols', String(cols));
      grid.style.setProperty('--pl-rows', String(rows));
      for (let i = 0; i < cols * rows; i++) {
        const el = document.createElement('div');
        el.className = 'item skeleton';
        grid.appendChild(el);
      }
      root.replaceChildren(grid);
      return;
    }
    if (this._error) {
      root.innerHTML = `<div class="state">⚠️ ${this._error}</div>`;
      return;
    }
    if (!this._items.length) {
      root.innerHTML = `<div class="state">${localize('state_no_items', lang)}</div>`;
      return;
    }

    const items = this._items.slice(0, cols * rows);

    const grid = document.createElement('div');
    grid.className = 'grid';
    grid.style.setProperty('--pl-cols', String(cols));
    grid.style.setProperty('--pl-rows', String(rows));

    for (const item of items) {
      const imgUrl = this._getImageUrl(item);
      const name   = this._getName(item);

      const el = document.createElement('div');
      el.className = 'item';
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-label', `${localize('aria_play', lang)} ${name}`);
      el.title = name;

      if (imgUrl) {
        const img   = document.createElement('img');
        img.src     = imgUrl;
        img.alt     = name;
        img.loading = 'lazy';
        img.onerror = () => img.replaceWith(this._makePlaceholder());
        el.appendChild(img);
      } else {
        el.appendChild(this._makePlaceholder());
      }

      if (this._config.show_labels) {
        const label = document.createElement('div');
        label.className = 'label';
        const title = document.createElement('span');
        title.className   = 'title';
        title.textContent = name;
        label.appendChild(title);
        const sub = item?._label ? '' : getSubtitle(item);
        if (sub) {
          const s = document.createElement('span');
          s.className   = 'subtitle';
          s.textContent = sub;
          label.appendChild(s);
        }
        el.appendChild(label);
      }

      el.addEventListener('click', () => {
        el.classList.add('tapped');
        setTimeout(() => el.classList.remove('tapped'), 300);
        this._play(item);
      });
      el.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
      });

      grid.appendChild(el);
    }

    root.innerHTML = '';
    root.appendChild(grid);
  }

  _makePlaceholder() {
    const div     = document.createElement('div');
    div.className = 'placeholder';
    div.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2z
               M17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3
               3-1.34 3-3V8h3V6h-5z"/>
    </svg>`;
    return div;
  }

  getCardSize() { return 2; }
}

customElements.define('mass-coverwall-card', MassPlaylistCard);
