import { describe, it, expect, vi, beforeEach } from 'vitest';
import '../card.js';
import { createMockHass, createMockItem } from './mockData.js';
import {
  normalizeManualItem, getManualUri, getSubtitle, parseEntityList, resolvePlayerRef, isTemplate,
} from '../utils.js';

describe('utils — manual items', () => {
  it('normalizes strings and objects', () => {
    expect(normalizeManualItem(' library://playlist/1 ')).toEqual({ uri: 'library://playlist/1' });
    expect(normalizeManualItem({ uri: 'x', label: 'Kids', image: 'http://i' }))
      .toEqual({ uri: 'x', label: 'Kids', image: 'http://i' });
    expect(normalizeManualItem({ uri: 'x', name: 'N' })).toEqual({ uri: 'x', label: 'N' });
    expect(normalizeManualItem('')).toBeNull();
    expect(normalizeManualItem({ label: 'no uri' })).toBeNull();
    expect(normalizeManualItem(null)).toBeNull();
  });
  it('getManualUri handles both shapes', () => {
    expect(getManualUri('a')).toBe('a');
    expect(getManualUri({ uri: 'b' })).toBe('b');
    expect(getManualUri(undefined)).toBe('');
  });
  it('getSubtitle returns first artist', () => {
    expect(getSubtitle({ artists: [{ name: 'Queen' }] })).toBe('Queen');
    expect(getSubtitle({})).toBe('');
  });
});

describe('utils — player resolution', () => {
  const states = {
    'media_player.salon': { attributes: { friendly_name: 'Salón' } },
    'input_select.player': { state: 'media_player.salon' },
  };
  it('parses lists', () => {
    expect(parseEntityList('media_player.a, media_player.b')).toEqual(['media_player.a', 'media_player.b']);
    expect(parseEntityList("['media_player.a', 'media_player.b']")).toEqual(['media_player.a', 'media_player.b']);
    expect(parseEntityList(['media_player.a'])).toEqual(['media_player.a']);
    expect(parseEntityList('')).toEqual([]);
    expect(parseEntityList(undefined)).toEqual([]);
  });
  it('resolves entity ids and friendly names', () => {
    expect(resolvePlayerRef('media_player.x', states)).toBe('media_player.x');
    expect(resolvePlayerRef('salón', states)).toBe('media_player.salon');
    expect(resolvePlayerRef('unknown', states)).toBeNull();
  });
  it('detects templates', () => {
    expect(isTemplate("{{ states('input_select.p') }}")).toBe(true);
    expect(isTemplate('media_player.x')).toBe(false);
  });
});

describe('card — config', () => {
  it('requires entity_id or entity_template', () => {
    const card = document.createElement('mass-coverwall-card');
    expect(() => card.setConfig({})).toThrow();
    expect(() => card.setConfig({ entity_template: '{{ "media_player.a" }}' })).not.toThrow();
    expect(card._config.entity_id).toEqual([]);
  });
  it('sets new defaults', () => {
    const card = document.createElement('mass-coverwall-card');
    card.setConfig({ entity_id: 'media_player.a' });
    expect(card._config.enqueue).toBe('play');
    expect(card._config.favorites_only).toBe(false);
    expect(card._config.shuffle).toBe(false);
    expect(card._config.show_labels).toBe(false);
  });
});

describe('card — playback', () => {
  let card;
  beforeEach(() => { card = document.createElement('mass-coverwall-card'); });

  it('uses configured enqueue mode', async () => {
    card.setConfig({ entity_id: ['media_player.a'], enqueue: 'replace' });
    card._hass = createMockHass();
    await card._play(createMockItem());
    expect(card._hass.callService).toHaveBeenCalledWith('music_assistant', 'play_media',
      expect.objectContaining({ entity_id: 'media_player.a', enqueue: 'replace' }));
  });

  it('does not touch shuffle by default', async () => {
    card.setConfig({ entity_id: ['media_player.a'] });
    card._hass = createMockHass();
    await card._play(createMockItem());
    expect(card._hass.callService).not.toHaveBeenCalledWith('media_player', 'shuffle_set', expect.anything());
  });

  it('enables shuffle after play_media when configured', async () => {
    card.setConfig({ entity_id: ['media_player.a'], shuffle: true });
    card._hass = createMockHass();
    await card._play(createMockItem());
    const calls = card._hass.callService.mock.calls.map(c => c[1]);
    expect(calls).toEqual(['play_media', 'shuffle_set']);
    expect(card._hass.callService).toHaveBeenCalledWith('media_player', 'shuffle_set',
      { entity_id: 'media_player.a', shuffle: true });
  });

  it('resolves players from a helper entity', async () => {
    card.setConfig({ entity_id: ['input_select.player'] });
    card._hass = createMockHass({ states: {
      'input_select.player': { state: 'Cocina' },
      'media_player.cocina': { attributes: { friendly_name: 'Cocina' } },
    } });
    await card._play(createMockItem());
    expect(card._hass.callService).toHaveBeenCalledWith('music_assistant', 'play_media',
      expect.objectContaining({ entity_id: 'media_player.cocina' }));
  });

  it('resolves players from a Jinja template', async () => {
    card.setConfig({ entity_template: "{{ states('input_select.player') }}" });
    const subscribeMessage = vi.fn((cb) => { cb({ result: 'media_player.a,media_player.b' }); return Promise.resolve(() => {}); });
    card._hass = createMockHass({ connection: { subscribeMessage } });
    await card._play(createMockItem());
    expect(subscribeMessage).toHaveBeenCalledWith(expect.any(Function),
      expect.objectContaining({ type: 'render_template' }));
    expect(card._hass.callService).toHaveBeenCalledTimes(2);
  });
});

describe('card — fetching', () => {
  it('passes favorite filter when favorites_only', async () => {
    const card = document.createElement('mass-coverwall-card');
    card.setConfig({ entity_id: ['media_player.a'], favorites_only: true, config_entry_id: 'abc' });
    card._hass = createMockHass({ callWS: vi.fn().mockResolvedValue({ response: { items: [] } }) });
    await card._fetchItems();
    expect(card._hass.callWS).toHaveBeenCalledWith(expect.objectContaining({
      service_data: expect.objectContaining({ favorite: true }),
    }));
  });

  it('applies manual label/image overrides', async () => {
    const card = document.createElement('mass-coverwall-card');
    card.setConfig({
      entity_id: ['media_player.a'], order_by: 'manual', config_entry_id: 'abc',
      manual_items: [
        { uri: 'library://playlist/1', label: 'Kids', image: 'https://x/kids.png' },
        'library://playlist/2',
        { uri: 'spotify://playlist/zzz', label: 'External' },
        'library://playlist/missing',
      ],
    });
    card._hass = createMockHass({ callWS: vi.fn().mockResolvedValue({ response: { items: [
      createMockItem({ uri: 'library://playlist/1', name: 'Orig' }),
      createMockItem({ uri: 'library://playlist/2', name: 'Two' }),
    ] } }) });
    await card._fetchItems();
    expect(card._items.map(i => card._getName(i))).toEqual(['Kids', 'Two', 'External']);
    expect(card._getImageUrl(card._items[0])).toBe('https://x/kids.png');
  });

  it('renders labels when show_labels is on', async () => {
    const card = document.createElement('mass-coverwall-card');
    card.setConfig({ entity_id: ['media_player.a'], show_labels: true });
    card._hass = createMockHass();
    card._render();
    card._items = [createMockItem({ name: 'Abbey Road', artists: [{ name: 'The Beatles' }] })];
    card._updateGrid();
    const label = card.shadowRoot.querySelector('.label');
    expect(label?.textContent).toContain('Abbey Road');
    expect(label?.textContent).toContain('The Beatles');
  });
});
