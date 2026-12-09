let selectedColor = CONFIG.DEFAULT_COLOR;
let slowHintTimer = null;
let _refreshTimer = null;
let _hasConnectedOnce = false;
let _mapReady = false;
let _undoCount = 0;
let _undoTimer = null;
let _undoToastItem = null;
const _paintLog = [];
const MAX_PAINT_LOG = 20;
const LAST_GEO_KEY = 'last_geo';
const GEO_MAX_AGE_MS = 5 * 60 * 1000;

const PWA_STATE_KEY = 'pwa_install_state';
const PWA_RETRY_MS = [3, 14, 60].map(days => days * 24 * 60 * 60 * 1000);
const _isIOSDevice = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
const _isMacSafari = /Macintosh/.test(navigator.userAgent) &&
  /Safari\//.test(navigator.userAgent) &&
  !/Chrome|Chromium|Edg\/|OPR\//.test(navigator.userAgent);
let _pwaDeferredEvent = null;

const SELECTED_COLOR_KEY = 'selected_color';

function getStoredSpaceKey(slug) {
  return lsGet(CONFIG.SPACE_KEY_PREFIX + slug);
}

function storeSpaceKey(slug, key) {
  lsSet(CONFIG.SPACE_KEY_PREFIX + slug, key);
}

function getHomeKey() {
  return CONFIG.SPACE ? CONFIG.HOME_KEY + ':' + CONFIG.SPACE : CONFIG.HOME_KEY;
}

function getHomeLocation() {
  try {
    const raw = lsGet(getHomeKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed.lat !== 'number' || typeof parsed.lng !== 'number') return null;
    return { lat: parsed.lat, lng: parsed.lng };
  } catch {
    return null;
  }
}

function setHomeLocation(lat, lng) {
  lsSet(getHomeKey(), JSON.stringify({ lat, lng }));
}

function resolveHomeLocation() {
  if (CONFIG.SPACE) {
    const spaceHome = getHomeLocation();
    if (spaceHome) return spaceHome;
  }
  const globalRaw = lsGet(CONFIG.HOME_KEY);
  if (globalRaw) {
    try {
      const parsed = JSON.parse(globalRaw);
      if (typeof parsed.lat === 'number' && typeof parsed.lng === 'number') return { lat: parsed.lat, lng: parsed.lng };
    } catch {}
  }
  return { lat: CONFIG.DEFAULT_LAT, lng: CONFIG.DEFAULT_LNG };
}

function viewportAround(lat, lng) {
  return {
    n: lat + CONFIG.INIT_VIEWPORT_SPAN,
    s: lat - CONFIG.INIT_VIEWPORT_SPAN,
    e: lng + CONFIG.INIT_VIEWPORT_SPAN,
    w: lng - CONFIG.INIT_VIEWPORT_SPAN
  };
}

function getHomeShareLink(slug) {
  const key = CONFIG.HOME_KEY + ':' + slug;
  let home = null;
  try {
    const raw = lsGet(key);
    if (raw) { const p = JSON.parse(raw); if (typeof p.lat === 'number' && typeof p.lng === 'number') home = p; }
  } catch {}
  if (!home) {
    try {
      const raw = lsGet(CONFIG.HOME_KEY);
      if (raw) { const p = JSON.parse(raw); if (typeof p.lat === 'number' && typeof p.lng === 'number') home = p; }
    } catch {}
  }
  if (home) {
    return `${location.origin}/s/${slug}?lat=${home.lat.toFixed(CONFIG.HOME_LINK_PRECISION)}&lng=${home.lng.toFixed(CONFIG.HOME_LINK_PRECISION)}`;
  }
  return `${location.origin}/s/${slug}`;
}

let _setHomeMode = false;
let _setHomeHiddenEls = [];
let _setHomeCallback = null;
let _setHomeMarker = null;
let _setHomeCircle = null;
let _setHomeUI = null;
let _setHomeMapClickRef = null;
let _setHomeSearchRef = null;

function createLocationSearch({ container, onSelect, placeholder }) {
  const wrapper = document.createElement('div');
  wrapper.className = 'location-search';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'location-search-input';
  input.placeholder = placeholder || 'Search place\u2026';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const dropdown = document.createElement('div');
  dropdown.className = 'location-search-dropdown';
  wrapper.appendChild(input);
  wrapper.appendChild(dropdown);
  container.appendChild(wrapper);

  let debounce = null;
  let abortCtrl = null;

  input.addEventListener('input', () => {
    if (debounce) clearTimeout(debounce);
    if (abortCtrl) abortCtrl.abort();
    const q = input.value.trim();
    if (q.length < 2) { dropdown.textContent = ''; dropdown.classList.remove('visible'); return; }
    debounce = setTimeout(async () => {
      abortCtrl = new AbortController();
      try {
        const res = await fetch(`${CONFIG.NOMINATIM_URL}?format=json&q=${encodeURIComponent(q)}&limit=5`, { signal: abortCtrl.signal });
        if (!res.ok) return;
        const data = await res.json();
        dropdown.textContent = '';
        if (!data.length) { dropdown.classList.remove('visible'); return; }
        data.forEach(r => {
          const item = document.createElement('div');
          item.className = 'location-search-item';
          item.textContent = r.display_name;
          item.addEventListener('mousedown', e => {
            e.preventDefault();
            const lat = parseFloat(r.lat);
            const lng = parseFloat(r.lon);
            input.value = r.display_name.split(',')[0];
            dropdown.classList.remove('visible');
            onSelect({ lat, lng, name: r.display_name });
          });
          dropdown.appendChild(item);
        });
        dropdown.classList.add('visible');
      } catch (err) {
        if (err.name !== 'AbortError') console.warn('[nominatim]', err);
      }
    }, 400);
  });

  input.addEventListener('blur', () => { setTimeout(() => dropdown.classList.remove('visible'), 200); });
  input.addEventListener('focus', () => { if (dropdown.children.length) dropdown.classList.add('visible'); });

  return { wrapper, input, cleanup() { if (debounce) clearTimeout(debounce); if (abortCtrl) abortCtrl.abort(); } };
}

function enterSetHomeMode(options) {
  options = options || {};
  if (_setHomeMode) return;
  _setHomeMode = true;
  _setHomeCallback = options.callback || null;
  _setHomeHiddenEls = [];

  const loading = document.getElementById('loading');
  const welcome = document.getElementById('welcome');
  const spinner = document.getElementById('loading-spinner-screen');

  if (welcome && !welcome.classList.contains('hidden')) {
    _setHomeHiddenEls.push(welcome);
    _setHomeHiddenEls.push(loading);
    welcome.classList.add('hidden');
    loading.classList.add('hidden');
    if (spinner) spinner.classList.add('hidden');
  }
  if (document.body.classList.contains('menu-open')) {
    document.body.classList.remove('menu-open');
  }
  document.body.classList.add('set-home-mode');

  const app = document.getElementById('app');
  const ui = document.createElement('div');
  ui.className = 'set-home-ui';
  ui.innerHTML = '<div class="set-home-search-bar"></div><div class="set-home-actions"><button class="set-home-cancel" type="button">Cancel</button><button class="set-home-confirm" type="button" disabled>Set Home</button></div>';
  app.appendChild(ui);
  _setHomeUI = ui;

  const searchBar = ui.querySelector('.set-home-search-bar');
  const confirmBtn = ui.querySelector('.set-home-confirm');
  const cancelBtn = ui.querySelector('.set-home-cancel');

  let selectedLat = options.preselectedLat || null;
  let selectedLng = options.preselectedLng || null;

  _setHomeSearchRef = createLocationSearch({
    container: searchBar,
    placeholder: 'Search place\u2026',
    onSelect({ lat, lng }) {
      selectedLat = lat;
      selectedLng = lng;
      confirmBtn.disabled = false;
      _updateSetHomeMarker(lat, lng);
      if (typeof map !== 'undefined') map.setView([lat, lng], CONFIG.DEFAULT_ZOOM, { animate: true });
    }
  });

  function _updateSetHomeMarker(lat, lng) {
    if (typeof map === 'undefined') return;
    if (!_setHomeMarker) {
      const icon = L.divIcon({
        className: 'home-pin-wrapper',
        html: '<div class="home-pin"></div>',
        iconSize: [24, 24],
        iconAnchor: [12, 12]
      });
      _setHomeMarker = L.marker([lat, lng], { icon, draggable: true, zIndexOffset: 2000 }).addTo(map);
      _setHomeMarker.on('dragend', () => {
        const pos = _setHomeMarker.getLatLng();
        selectedLat = pos.lat;
        selectedLng = pos.lng;
        _updateSetHomeCircle(pos.lat, pos.lng);
      });
    } else {
      _setHomeMarker.setLatLng([lat, lng]);
    }
    _updateSetHomeCircle(lat, lng);
  }

  function _updateSetHomeCircle(lat, lng) {
    if (typeof map === 'undefined') return;
    if (!_setHomeCircle) {
      _setHomeCircle = L.circle([lat, lng], {
        radius: CONFIG.HOME_RADIUS_M,
        color: '#888',
        weight: 1,
        dashArray: '4 4',
        fillColor: '#888',
        fillOpacity: 0.08,
        interactive: false
      }).addTo(map);
    } else {
      _setHomeCircle.setLatLng([lat, lng]);
    }
  }

  if (selectedLat !== null && selectedLng !== null) {
    _updateSetHomeMarker(selectedLat, selectedLng);
    confirmBtn.disabled = false;
    if (typeof map !== 'undefined') map.setView([selectedLat, selectedLng], CONFIG.DEFAULT_ZOOM, { animate: true });
  }

  _setHomeMapClickRef = function (e) {
    selectedLat = e.latlng.lat;
    selectedLng = e.latlng.lng;
    confirmBtn.disabled = false;
    _updateSetHomeMarker(selectedLat, selectedLng);
  };
  if (typeof map !== 'undefined') map.on('click', _setHomeMapClickRef);

  confirmBtn.addEventListener('click', () => {
    if (selectedLat === null || selectedLng === null) return;
    exitSetHomeMode(selectedLat, selectedLng);
  });

  cancelBtn.addEventListener('click', () => {
    exitSetHomeMode(null, null);
  });

  document.addEventListener('keydown', _onSetHomeEsc);
}

function _onSetHomeEsc(e) {
  if (e.key === 'Escape' && _setHomeMode) exitSetHomeMode(null, null);
}

function exitSetHomeMode(lat, lng) {
  _setHomeMode = false;
  document.removeEventListener('keydown', _onSetHomeEsc);

  if (_setHomeMarker) { if (typeof map !== 'undefined' && map.hasLayer(_setHomeMarker)) map.removeLayer(_setHomeMarker); _setHomeMarker = null; }
  if (_setHomeCircle) { if (typeof map !== 'undefined' && map.hasLayer(_setHomeCircle)) map.removeLayer(_setHomeCircle); _setHomeCircle = null; }
  if (_setHomeMapClickRef) { if (typeof map !== 'undefined') map.off('click', _setHomeMapClickRef); _setHomeMapClickRef = null; }
  if (_setHomeSearchRef) { _setHomeSearchRef.cleanup(); _setHomeSearchRef = null; }
  if (_setHomeUI) { _setHomeUI.remove(); _setHomeUI = null; }

  document.body.classList.remove('set-home-mode');

  for (const el of _setHomeHiddenEls) {
    el.classList.remove('hidden');
  }
  _setHomeHiddenEls = [];

  if (lat !== null && lng !== null) {
    setHomeLocation(lat, lng);
    showToast('Home set');
  }

  if (_setHomeCallback) {
    const cb = _setHomeCallback;
    _setHomeCallback = null;
    cb(lat, lng);
  }
}

function createHomePicker({ container, onPickOnMap, onSelect }) {
  let _lat = null;
  let _lng = null;

  const wrapper = document.createElement('div');
  wrapper.className = 'home-picker';

  const searchContainer = document.createElement('div');
  searchContainer.className = 'home-picker-search';
  wrapper.appendChild(searchContainer);

  const btns = document.createElement('div');
  btns.className = 'home-picker-btns';
  const pickBtn = document.createElement('button');
  pickBtn.type = 'button';
  pickBtn.className = 'home-picker-btn';
  pickBtn.textContent = 'Pick on map';
  btns.appendChild(pickBtn);
  wrapper.appendChild(btns);

  const nameEl = document.createElement('div');
  nameEl.className = 'home-picker-name';
  wrapper.appendChild(nameEl);

  container.appendChild(wrapper);

  const searchRef = createLocationSearch({
    container: searchContainer,
    placeholder: 'Search place\u2026',
    onSelect({ lat, lng, name }) {
      _lat = lat;
      _lng = lng;
      nameEl.textContent = name.split(',').slice(0, 2).join(',');
      nameEl.classList.add('visible');
      if (onSelect) onSelect({ lat, lng, name });
    }
  });

  pickBtn.addEventListener('click', () => {
    if (onPickOnMap) onPickOnMap({ getLatLon });
  });

  function getLatLon() {
    return { lat: _lat, lng: _lng };
  }

  function cleanup() {
    searchRef.cleanup();
    wrapper.remove();
  }

  function setNameText(text) {
    nameEl.textContent = text;
    nameEl.classList.add('visible');
  }

  return { getLatLon, setNameText, cleanup, el: wrapper };
}

function navigateTo(url) {
  if (typeof disconnectWebSocket === 'function') disconnectWebSocket();
  location.href = url;
}

function handleJoin(val) {
  const slug = parseSpaceSlug(val);
  if (slug) {
    navigateTo(`/s/${slug}`);
  } else {
    showToast('Invalid space code or link');
  }
}

async function requestGeoAndProceed(timeout) {
  showSpinnerScreen('Waiting for location\u2026');
  const result = await getGeolocation(timeout);
  if (result.status === 'granted') {
    const lat = result.lat || CONFIG.DEFAULT_LAT;
    const lng = result.lng || CONFIG.DEFAULT_LNG;
    const vb = viewportAround(lat, lng);
    await proceedToMap(result, loadViewport(vb, CONFIG.DEFAULT_ZOOM));
  } else {
    const center = resolveHomeLocation();
    const vb = viewportAround(center.lat, center.lng);
    if (result.status === 'denied') lsSet(GEO_PREF_KEY, 'denied');
    else lsRemove(GEO_PREF_KEY);
    await proceedToMap(result, loadViewport(vb, CONFIG.DEFAULT_ZOOM));
  }
}

function showCreateSpaceConfirmModal() {
  const existing = document.getElementById('create-space-modal');
  if (existing) existing.remove();

  const geoPref = lsGet(GEO_PREF_KEY);
  const needsGeoPref = !geoPref;
  const locationGranted = geoPref === 'granted';

  const overlay = document.createElement('div');
  overlay.id = 'create-space-modal';
  overlay.innerHTML = `
    <div class="modal-box create-space-box">
      <h2>Create a Space</h2>
      <div class="create-space-text">
        <p>A Space is a private area on the map — only people with the link can paint there. It's a safe way for friends, family, and especially children to create art together without interference.</p>
        <p>As the creator, you get extra controls: protect artwork from being overwritten, extend how long it lasts, and erase unwanted pixels.</p>
        <p>The Space link is the only way in. Share it only with people you want to paint with — anyone with the link can join. If the link gets out, simply abandon this Space and create a new one.</p>
      </div>
      ${needsGeoPref ? `
      <label class="create-space-check-label create-space-geo-label">
        <input type="checkbox" id="create-space-geo" checked />
        <span>Enable location<span class="create-space-geo-hint">Center the map on you</span></span>
      </label>
      ` : ''}
      <div id="create-space-home" class="create-space-home">
        ${locationGranted || needsGeoPref ? `
        <label class="create-space-check-label create-space-home-check-label">
          <input type="checkbox" id="create-space-home-check" />
          <span>Use my location as home area<span class="create-space-geo-hint">Others see ~1km area, not your exact position</span></span>
        </label>
        ` : ''}
        <div id="create-space-home-manual" class="create-space-home-manual"></div>
        <div id="create-space-home-geo-status" class="create-space-home-geo-status hidden"></div>
      </div>
      <div id="create-space-error" class="hidden"></div>
      <div class="create-space-buttons">
        <button class="create-space-cancel" id="create-space-cancel">Cancel</button>
        <button class="btn-primary create-space-go" id="create-space-go">Create Space</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const manualEl = document.getElementById('create-space-home-manual');
  const homeCheck = document.getElementById('create-space-home-check');
  const geoStatusEl = document.getElementById('create-space-home-geo-status');
  const geoCheckbox = document.getElementById('create-space-geo');

  let homeLat = null;
  let homeLng = null;

  const picker = createHomePicker({
    container: manualEl,
    onPickOnMap({ getLatLon }) {
      const { lat, lng } = getLatLon();
      enterSetHomeMode({
        preselectedLat: lat,
        preselectedLng: lng,
        callback(lat, lng) {
          homeLat = lat;
          homeLng = lng;
          picker.setNameText(`${lat.toFixed(1)}, ${lng.toFixed(1)}`);
        }
      });
    }
  });

  function updateHomeCheckVisibility() {
    if (!homeCheck) return;
    const show = geoCheckbox ? geoCheckbox.checked : locationGranted;
    homeCheck.closest('label').classList.toggle('hidden', !show);
    if (!show && homeCheck.checked) {
      homeCheck.checked = false;
      handleHomeUncheck();
    }
  }

  function handleHomeCheck() {
    manualEl.classList.add('hidden');
    geoStatusEl.classList.remove('hidden');
    geoStatusEl.textContent = 'Locating\u2026';

    getGeolocation(CONFIG.GEO_DEFAULT_TIMEOUT).then(result => {
      if (!document.getElementById('create-space-modal')) return;
      if (result.status === 'granted') {
        homeLat = result.lat;
        homeLng = result.lng;
        geoStatusEl.textContent = `\u2713 ${result.lat.toFixed(1)}, ${result.lng.toFixed(1)}`;
      } else {
        homeCheck.checked = false;
        handleHomeUncheck();
        showToast('Couldn\u2019t get location');
      }
    });
  }

  function handleHomeUncheck() {
    manualEl.classList.remove('hidden');
    geoStatusEl.classList.add('hidden');
    homeLat = null;
    homeLng = null;
  }

  if (homeCheck) {
    homeCheck.addEventListener('change', () => {
      if (homeCheck.checked) {
        handleHomeCheck();
      } else {
        handleHomeUncheck();
      }
    });
  }

  if (geoCheckbox) {
    geoCheckbox.addEventListener('change', updateHomeCheckVisibility);
  }

  updateHomeCheckVisibility();

  document.getElementById('create-space-cancel').addEventListener('click', () => {
    picker.cleanup();
    overlay.remove();
  });

  document.getElementById('create-space-go').addEventListener('click', async () => {
    const goBtn = document.getElementById('create-space-go');
    const cancelBtn = document.getElementById('create-space-cancel');
    const errEl = document.getElementById('create-space-error');
    goBtn.disabled = true;
    goBtn.textContent = 'Creating\u2026';
    cancelBtn.disabled = true;

    try {
      const res = await fetch(`${CONFIG.API_URL}/spaces`, { method: 'POST' });
      if (!res.ok) throw new Error(res.status);
      const { slug, key } = await res.json();
      if (geoCheckbox) {
        lsSet(GEO_PREF_KEY, geoCheckbox.checked ? 'granted' : 'skipped');
      }
      const { lat, lng } = picker.getLatLon();
      if (homeLat !== null && homeLng !== null) {
        setHomeLocation(homeLat, homeLng);
      } else if (lat !== null && lng !== null) {
        setHomeLocation(lat, lng);
      }
      picker.cleanup();
      overlay.remove();
      if (key) {
        showSpaceKeyModal(slug, key);
      } else {
        navigateTo(`/s/${slug}`);
      }
    } catch {
      errEl.textContent = 'Could not create space \u2014 check your internet connection.';
      errEl.classList.remove('hidden');
      goBtn.disabled = false;
      goBtn.textContent = 'Create Space';
      cancelBtn.disabled = false;
    }
  });
}

function showSpaceKeyModal(slug, key) {
  const existing = document.getElementById('space-key-modal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'space-key-modal';
  const spaceLink = getHomeShareLink(slug);  overlay.innerHTML = `
    <div class="modal-box space-key-box">
      <h2>Space Created!</h2>
      <div class="space-key-field">
        <label>Link</label>
        <input type="text" readonly value="${spaceLink}" id="space-key-link" />
        <button class="space-key-copy-btn" data-copy="link">Copy</button>
      </div>
      <div class="space-key-field">
        <label>Key</label>
        <input type="text" readonly value="${key}" id="space-key-value" />
        <button class="space-key-copy-btn" data-copy="key">Copy</button>
      </div>
      <div class="space-key-warning">
        Save this key — it <strong>cannot be recovered</strong> if lost. You'll need it to manage your space (protect, erase, inspect).
      </div>
      <div class="space-key-actions">
        <button id="space-key-download">Download Key File</button>
      </div>
      <label class="space-key-checkbox">
        <input type="checkbox" id="space-key-confirm" />
        I have saved my admin key (or I don't need it)
      </label>
      <button class="btn-primary space-key-continue" id="space-key-go" disabled>Continue to Space</button>
    </div>
  `;
  document.body.appendChild(overlay);

  const confirmBox = document.getElementById('space-key-confirm');
  const goBtn = document.getElementById('space-key-go');

  confirmBox.addEventListener('change', () => {
    goBtn.disabled = !confirmBox.checked;
  });

  overlay.querySelectorAll('.space-key-copy-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.copy === 'key'
        ? document.getElementById('space-key-value')
        : document.getElementById('space-key-link');
      navigator.clipboard.writeText(target.value).then(() => {
        btn.textContent = 'Copied!';
        btn.classList.add('copied');
      }).catch(() => {
        target.select();
        document.execCommand('copy');
        btn.textContent = 'Copied!';
        btn.classList.add('copied');
      });
    });
  });

  document.getElementById('space-key-download').addEventListener('click', () => {
    const content = [
      'Pixhood Space Admin Key',
      '=======================',
      `Space: ${slug}`,
      `Link:   ${spaceLink}`,
      `Key:    ${key}`,
      '',
      'Keep this file safe. This key cannot be recovered if lost.'
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pixhood-space-${slug}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  goBtn.addEventListener('click', () => {
    if (goBtn.disabled) return;
    storeSpaceKey(slug, key);
    navigateTo(`/s/${slug}`);
  });
}

function getSelectedColor() {
  return selectedColor;
}

function selectColor(color) {
  selectedColor = color;
  lsSet(SELECTED_COLOR_KEY, color);
  document.querySelectorAll('.swatch').forEach(s => {
    s.classList.toggle('selected', s.dataset.color === color);
  });
}

function initColorPicker() {
  const palette = document.getElementById('palette');
  palette.textContent = '';

  const undoTile = document.createElement('div');
  undoTile.className = 'swatch swatch-tool swatch-undo disabled';
  undoTile.dataset.color = '__undo__';
  undoTile.title = 'Undo';
  undoTile.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h6a4 4 0 0 1 4 4"/><path d="M6 5L3 8l3 3"/></svg>';
  undoTile.addEventListener('click', () => handleUndoTap());
  palette.appendChild(undoTile);

  const eraseTile = document.createElement('div');
  eraseTile.className = 'swatch swatch-tool swatch-erase';
  eraseTile.dataset.color = CONFIG.ERASE_COLOR;
  eraseTile.title = 'Erase';
  eraseTile.addEventListener('click', () => selectColor(CONFIG.ERASE_COLOR));
  palette.appendChild(eraseTile);

  CONFIG.PALETTE.forEach(color => {
    const swatch = document.createElement('div');
    swatch.className = 'swatch';
    swatch.style.backgroundColor = color;
    swatch.dataset.color = color;
    swatch.title = color;
    swatch.addEventListener('click', () => selectColor(color));
    palette.appendChild(swatch);
  });

  const stored = lsGet(SELECTED_COLOR_KEY);
  if (stored) selectedColor = stored;
  if (!CONFIG.PALETTE.includes(selectedColor) && selectedColor !== CONFIG.ERASE_COLOR) {
    selectedColor = CONFIG.DEFAULT_COLOR;
  }
  selectColor(selectedColor);
}

function recordPaint(lat, lng) {
  _paintLog.push({ lat, lng });
  if (_paintLog.length > MAX_PAINT_LOG) _paintLog.shift();
  updateUndoButtonState();
}

function getViewportUndoCount() {
  const vb = typeof getViewportBounds === 'function' ? getViewportBounds() : null;
  if (!vb || _paintLog.length === 0) return 0;
  let count = 0;
  for (let i = _paintLog.length - 1; i >= 0; i--) {
    const p = _paintLog[i];
    if (p.lat >= vb.s && p.lat <= vb.n && p.lng >= vb.w && p.lng <= vb.e) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

function updateUndoButtonState() {
  const btn = document.querySelector('.swatch-undo');
  if (!btn) return;
  btn.classList.toggle('disabled', getViewportUndoCount() === 0);
}

function handleUndoTap() {
  const available = getViewportUndoCount();
  if (available === 0) return;

  _undoCount++;
  const undoBtn = document.querySelector('.swatch-undo');
  if (undoBtn) {
    undoBtn.classList.remove('undo-flash');
    void undoBtn.offsetWidth;
    undoBtn.classList.add('undo-flash');
    undoBtn.addEventListener('animationend', () => undoBtn.classList.remove('undo-flash'), { once: true });
  }
  if (!_undoToastItem) {
    _undoToastItem = _createToastItem();
    _undoToastItem.classList.add('toast-undo');
  }
  _undoToastItem.textContent = `Undo ${Math.min(_undoCount, available)}`;
  if (_undoTimer) clearTimeout(_undoTimer);
  _undoTimer = setTimeout(() => {
    const count = Math.min(_undoCount, getViewportUndoCount());
    if (count > 0) {
      flashMap();
      sendUndoPaint(count);
      _paintLog.splice(-count);
    }
    _dismissToastItem(_undoToastItem);
    _undoToastItem = null;
    _undoCount = 0;
    _undoTimer = null;
    updateUndoButtonState();
  }, CONFIG.UNDO_DEBOUNCE_MS);
}

function flashMap() {
  const el = document.getElementById('map-flash');
  if (!el) return;
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
  el.addEventListener('animationend', () => el.classList.remove('flash'), { once: true });
}

function _createToastItem() {
  const container = document.getElementById('toast-container');
  const item = document.createElement('div');
  item.className = 'toast-item';
  container.appendChild(item);
  requestAnimationFrame(() => requestAnimationFrame(() => item.classList.add('visible')));
  return item;
}

function showToast(msg) {
  const container = document.getElementById('toast-container');
  const existing = Array.from(container.querySelectorAll('.toast-item')).find(
    el => el.textContent === msg && !el.classList.contains('has-action')
  );
  if (existing) {
    clearTimeout(existing._dismissTimer);
    existing._dismissTimer = setTimeout(() => {
      existing.classList.remove('visible');
      setTimeout(() => existing.remove(), 300);
    }, CONFIG.TOAST_DURATION);
    return;
  }
  const item = _createToastItem();
  item.textContent = msg;
  item._dismissTimer = setTimeout(() => {
    item.classList.remove('visible');
    setTimeout(() => item.remove(), 300);
  }, CONFIG.TOAST_DURATION);
}

function hideToast() {
  const container = document.getElementById('toast-container');
  container.querySelectorAll('.toast-item').forEach(item => {
    if (item._dismissTimer) clearTimeout(item._dismissTimer);
    item.classList.remove('visible', 'has-action');
    setTimeout(() => item.remove(), 300);
  });
}

function _dismissToastItem(item) {
  if (!item) return;
  if (item._dismissTimer) clearTimeout(item._dismissTimer);
  item.classList.remove('visible');
  setTimeout(() => item.remove(), 300);
}

function showActionToast(msg, actionLabel, onAction, dismissLabel, onDismiss) {
  const toast = _createToastItem();
  toast.classList.add('has-action');

  const message = document.createElement('span');
  message.className = 'toast-message';
  message.textContent = msg;

  const actionBtn = document.createElement('button');
  actionBtn.className = 'toast-action';
  actionBtn.type = 'button';
  actionBtn.textContent = actionLabel;
  actionBtn.addEventListener('click', async () => {
    try {
      await onAction();
    } catch (err) {
      console.warn('Toast action failed:', err);
    }
  });

  const dismissBtn = document.createElement('button');
  dismissBtn.className = 'toast-dismiss';
  dismissBtn.type = 'button';
  dismissBtn.textContent = dismissLabel;
  dismissBtn.addEventListener('click', () => {
    _dismissToastItem(toast);
    if (onDismiss) onDismiss();
  });

  toast.appendChild(message);
  toast.appendChild(actionBtn);
  toast.appendChild(dismissBtn);
  return toast;
}

function readPWAState() {
  const defaults = {
    dismissCount: 0,
    nextEligibleAt: 0,
    nativePromptAttempts: 0,
    installed: false
  };
  try {
    const raw = lsGet(PWA_STATE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      dismissCount: Number(parsed.dismissCount) || 0,
      nextEligibleAt: Number(parsed.nextEligibleAt) || 0,
      nativePromptAttempts: Number(parsed.nativePromptAttempts) || 0,
      installed: parsed.installed === true
    };
  } catch {
    return defaults;
  }
}

function writePWAState(state) {
  lsSet(PWA_STATE_KEY, JSON.stringify(state));
}

function showWelcomeError(msg) {
  const el = document.getElementById('welcome-error');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
}

function hideWelcomeError() {
  const el = document.getElementById('welcome-error');
  if (!el) return;
  el.classList.add('hidden');
}

function showLocationBanner(msg) {
  const banner = document.getElementById('location-banner');
  const text = banner.querySelector('.banner-text');
  text.textContent = msg;
  banner.classList.add('visible');
}

function hideLocationBanner() {
  document.getElementById('location-banner').classList.remove('visible');
}

function showSpinnerScreen(text) {
  document.getElementById('welcome').classList.add('hidden');
  document.getElementById('loading-spinner-screen').classList.remove('hidden');
  document.getElementById('loading-text').textContent = text;
  document.getElementById('loading-slow-hint').textContent = '';
}

function scheduleSlowHint() {
  clearSlowHint();
  slowHintTimer = setTimeout(() => {
    const hint = document.getElementById('loading-slow-hint');
    if (hint) hint.textContent = 'This can take a few seconds after inactivity\u2026';
  }, CONFIG.SLOW_HINT_DELAY);
}

function clearSlowHint() {
  if (slowHintTimer) {
    clearTimeout(slowHintTimer);
    slowHintTimer = null;
  }
}

function hideOverlay() {
  clearSlowHint();
  document.getElementById('loading').classList.add('hidden');
}

async function getGeolocation(timeout, opts) {
  if (!navigator.geolocation) {
    return { status: 'unavailable' };
  }

  const forceFresh = opts && opts.forceFresh;

  const storedGeo = (() => {
    try {
      const raw = lsGet(LAST_GEO_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed.lat !== 'number' || typeof parsed.lng !== 'number') return null;
      const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0;
      return { lat: parsed.lat, lng: parsed.lng, savedAt };
    } catch {
      return null;
    }
  })();

  let permState = 'unknown';
  try {
    const result = await navigator.permissions.query({ name: 'geolocation' });
    permState = result.state;
    console.info('[geo] permission state:', permState);
    if (permState === 'denied') {
      return { status: 'denied' };
    }

  } catch {
  }

  const enableHighAccuracy = true;

  const requestPosition = opts => {
    // there is an ongoing Chromium bug that causes geolocation requests with enableHighAccuracy: false to never resolve
    const t0 = Date.now();
    return new Promise(resolve => {
      navigator.geolocation.getCurrentPosition(
        pos => {
          console.info('[geo] acquired in', Date.now() - t0, 'ms');
          resolve({ status: 'granted', lat: pos.coords.latitude, lng: pos.coords.longitude });
        },
        err => {
          const map = { 1: 'denied', 2: 'unavailable', 3: 'timeout' };
          console.warn('[geo] failed after', Date.now() - t0, 'ms —', err.code, err.message);
          resolve({ status: map[err.code] || 'error' });
        },
        opts
      );
    });
  };

  if (!forceFresh) {
    const fastCached = await requestPosition({
      timeout: CONFIG.GEO_FAST_TIMEOUT,
      enableHighAccuracy,
      maximumAge: GEO_MAX_AGE_MS
    });
    if (fastCached.status === 'granted') {
      return fastCached;
    }

    const storedFreshEnough = storedGeo && (Date.now() - storedGeo.savedAt) < GEO_MAX_AGE_MS;
    if (storedFreshEnough) {
      console.info('[geo] using last known stored position (fallback)');
      return { status: 'granted', lat: storedGeo.lat, lng: storedGeo.lng };
    }
  }

  const requestedTimeout = timeout ?? CONFIG.GEO_DEFAULT_TIMEOUT;
  const mainTimeout = permState === 'granted'
    ? Math.min(requestedTimeout, CONFIG.GEO_GRANTED_TIMEOUT)
    : requestedTimeout;
  const fresh = await requestPosition({
    timeout: mainTimeout,
    enableHighAccuracy,
    maximumAge: 0
  });
  return fresh;

}

function handleLocationResult(result) {
  const lat = result.lat || CONFIG.DEFAULT_LAT;
  const lng = result.lng || CONFIG.DEFAULT_LNG;

  switch (result.status) {
    case 'granted':
      showUserPosition(lat, lng);
      lsSet(LAST_GEO_KEY, JSON.stringify({ lat, lng, savedAt: Date.now() }));
      lsSet(GEO_PREF_KEY, 'granted');
      if (!lsGet(CONFIG.HOME_KEY)) {
        lsSet(CONFIG.HOME_KEY, JSON.stringify({ lat, lng }));
      }
      break;
    case 'skipped':
      if (getHomeLocation()) {
        showLocationBanner('Tap the locate button in the bottom-right corner to use your exact location.');
      } else {
        showLocationBanner('Painting in Berlin. Tap the locate button in the bottom-right corner to use your location.');
      }
      break;
    case 'denied':
      showLocationBanner('Location blocked — check browser settings to paint where you are.');
      lsSet(GEO_PREF_KEY, 'denied');
      break;
    case 'unavailable':
      showToast('Location unavailable — showing Berlin');
      lsSet(GEO_PREF_KEY, 'skipped');
      break;
    case 'timeout':
      showLocationBanner('Location timed out — tap the locate button to retry.');
      lsRemove(GEO_PREF_KEY);
      break;
    default:
      showToast('Location error — showing Berlin');
  }

  return { lat, lng };
}

function onWSPixel(data) {
  if (data.hasChildren === false) {
    removeChildren(data.id);
  }

  renderPixel(data);
  renderProtectedBorders();
  renderTtlExtendedBorders();
}

async function onRegionsChanged() {
  await fetchProtectedRegions();
  renderProtectedBorders();
}

function onWSChild(data, msgType) {
  if (msgType === CONFIG.WS_TYPE_CLEAR_CHILDREN) {
    if (data.parentId) removeChildren(data.parentId);
    return;
  }

  if (!data.childPixel) return;

  const parentId = data.parentId;
  const child = data.childPixel;
  const subBounds = subTileBounds(parentId, child.subX, child.subY);

  const childData = { subX: child.subX, subY: child.subY, color: child.color };
  if (!childrenCache[parentId]) childrenCache[parentId] = [];
  const idx = childrenCache[parentId].findIndex(c => c.subX === child.subX && c.subY === child.subY);
  if (idx >= 0) {
    childrenCache[parentId][idx] = childData;
  } else {
    childrenCache[parentId].push(childData);
  }

  renderChildPixel(parentId, child.id || subTileKey(parentId, child.subX, child.subY), subBounds, child.color);
  updateParentDisplay(parentId);
}

function onWSDelete(data) {
  removePixel(data.id);
}

function onPaintError(reason, count, retryAfter, entry) {
  if (entry) {
    revertOptimisticPaint(entry);
  }

  if (reason === 'rate_limited') {
    showToast(`Slow down! Try again in ${retryAfter || 30}s`);
  } else if (reason === 'blocked') {
    showToast('Painting suspended — your session was flagged');
    scheduleViewportRefresh();
  } else if (reason === 'protected') {
    showToast('This area is protected');
  } else if (reason === 'timeout') {
    showToast('Paint may not have saved — server slow to respond');
  } else if (reason === 'no_viewport') {
    showToast('Connecting \u2014 try again in a moment');
  } else if (reason === 'disconnect') {
    showToast(`${count} paint(s) didn\u2019t save \u2014 reconnecting`);
    scheduleViewportRefresh();
  } else if (reason === 'no_connection') {
    showToast('Not connected \u2014 try again');
  } else {
    showToast('Paint failed to save');
  }
}

function onWSBlocked() {
  showToast('Your paints were reverted due to suspicious activity');
  scheduleViewportRefresh();
}

async function refreshViewport(force) {
  const vb = getViewportBounds();
  if (!vb) return;
  const zoom = getCurrentZoom();

  if (!force && !needsRefetch(vb)) {
    updateBoundaryVisualization();
    return;
  }

  try {
    const pixels = await loadViewport(vb, zoom);
    await renderPixels(pixels);
    sendViewport(vb);
    updateBoundaryVisualization();
  } catch (err) {
    console.error('Viewport refresh failed:', err);
    showToast('Could not refresh \u2014 check connection');
  }
}

function scheduleViewportRefresh() {
  if (_refreshTimer) clearTimeout(_refreshTimer);
  _refreshTimer = setTimeout(refreshViewport, CONFIG.VIEWPORT_DEBOUNCE_MS);
}

async function proceedToMap(geoResult, pixelsPromise) {
  if (_mapReady) {
    handleLocationResult(geoResult);
    hideOverlay();
    return;
  }
  _mapReady = true;
  let lat = geoResult.lat || CONFIG.DEFAULT_LAT;
  let lng = geoResult.lng || CONFIG.DEFAULT_LNG;
  if (CONFIG.SPACE) {
    const spaceHome = getHomeLocation();
    if (spaceHome && !geoResult.lat) {
      lat = spaceHome.lat;
      lng = spaceHome.lng;
    }
  }
  initMap(lat, lng);
  const topbar = document.getElementById('topbar');
  if (topbar) document.documentElement.style.setProperty('--topbar-h', topbar.offsetHeight + 'px');
  handleLocationResult(geoResult);

  showSpinnerScreen('Loading pixels\u2026');
  scheduleSlowHint();

  // Start the WS in parallel with the pixel fetch so it is already open when
  // the map becomes interactive (avoids "Not connected" on an early tap
  // when the WS is still CONNECTING after a reload).
  setViewportReadyCallback(() => getViewportBounds());

  const wsReady = Promise.race([
    new Promise(resolve => {
      connectWebSocket(onWSPixel, onWSChild, onWSDelete, onPaintError, onWSBlocked, (status) => {
        if (status === 'disconnected') {
          showToast('Connection lost — reconnecting\u2026');
        } else if (status === 'connected') {
          if (!_hasConnectedOnce) {
            _hasConnectedOnce = true;
            resolve();
          } else if (map) {
            refreshViewport(true);
          }
        }
      }, onRegionsChanged);
    }),
    new Promise(resolve => setTimeout(resolve, 10000)) // don't hang if WS never connects
  ]).catch(() => {});

  try {
    const [pixels] = await Promise.all([pixelsPromise, wsReady]);
    await renderPixels(pixels);
    updateBoundaryVisualization();
  } catch (err) {
    console.error('Failed to load pixels:', err);
    showToast('Could not load pixels — check server');
  }

  const vb = getViewportBounds();
  sendViewport(vb);

  let _wsViewportTimer = null;
  function syncViewportWS() {
    if (_wsViewportTimer) clearTimeout(_wsViewportTimer);
    _wsViewportTimer = setTimeout(() => {
      const b = getViewportBounds();
      if (b) sendViewport(b);
    }, CONFIG.VIEWPORT_WS_DEBOUNCE_MS || 50);
  }

  map.on('moveend', () => {
    syncViewportWS();
    scheduleViewportRefresh();
    updateUndoButtonState();
  });
  map.on('zoomend', () => {
    syncViewportWS();
    scheduleViewportRefresh();
    updateUndoButtonState();
  });

  // PWA install CTA: delayed, then shown after brief inactivity
  initPWAInstallPrompt(map);

  hideOverlay();
}

function initSpaceUI() {
  document.getElementById('btn-create-space').addEventListener('click', () => {
    showCreateSpaceConfirmModal();
  });

  document.getElementById('btn-join-space').addEventListener('click', () => {
    document.getElementById('welcome-space-buttons').classList.add('hidden');
    document.getElementById('join-space-form').classList.remove('hidden');
    document.getElementById('join-space-input').focus();
  });

  document.getElementById('btn-join-go').addEventListener('click', () => {
    handleJoin(document.getElementById('join-space-input').value.trim());
  });

  document.getElementById('btn-join-back').addEventListener('click', () => {
    document.getElementById('join-space-form').classList.add('hidden');
    document.getElementById('welcome-space-buttons').classList.remove('hidden');
  });

  document.getElementById('join-space-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('btn-join-go').click();
  });
}

function parseSpaceSlug(val) {
  try {
    const url = new URL(val);
    const m = url.pathname.match(/^\/s\/([a-zA-Z0-9]{12})$/);
    return m ? m[1] : null;
  } catch {}
  if (/^[a-zA-Z0-9]{12}$/.test(val)) return val;
  return null;
}

function initSpaceIndicator() {
  const section = document.getElementById('menu-space-section');
  const slug = document.getElementById('menu-space-slug');
  const btn = document.getElementById('menu-btn-copy-space');
  const manageBtn = document.getElementById('menu-btn-manage-space');
  slug.textContent = CONFIG.SPACE;
  section.classList.remove('hidden');
  btn.addEventListener('click', () => {
    const url = getHomeShareLink(CONFIG.SPACE);
    navigator.clipboard.writeText(url).then(() => showToast('Link copied')).catch(() => {
      showToast(url);
    });
  });
  if (getStoredSpaceKey(CONFIG.SPACE) && manageBtn) {
    manageBtn.classList.remove('hidden');
    manageBtn.addEventListener('click', () => {
      document.body.classList.remove('menu-open');
      if (typeof window.openSpaceAdminPanel === 'function') {
        window.openSpaceAdminPanel();
      } else {
        loadAdmin();
      }
    });
  }
  const leaveBtn = document.getElementById('menu-btn-leave-space');
  if (leaveBtn) {
    leaveBtn.addEventListener('click', () => {
      navigateTo('/');
    });
  }
}

function initMenu() {
  const menuBtn = document.getElementById('menu-btn');
  const backdrop = document.getElementById('menu-backdrop');
  const joinBtn = document.getElementById('menu-btn-join-space');
  const createBtn = document.getElementById('menu-btn-create-space');
  const joinForm = document.getElementById('menu-join-form');
  const joinInput = document.getElementById('menu-join-input');
  const joinGo = document.getElementById('menu-join-go');
  const joinBack = document.getElementById('menu-join-back');
  const installBtn = document.getElementById('menu-btn-install');
  const welcomeBtn = document.getElementById('menu-btn-welcome');
  const setHomeBtn = document.getElementById('menu-btn-set-home');

  welcomeBtn.addEventListener('click', () => {
    closeMenu();
    const loading = document.getElementById('loading');
    const welcome = document.getElementById('welcome');
    const spinner = document.getElementById('loading-spinner-screen');
    loading.classList.remove('hidden');
    welcome.classList.remove('hidden');
    spinner.classList.add('hidden');
    hideWelcomeError();
    document.getElementById('welcome-space-buttons').classList.remove('hidden');
    document.getElementById('join-space-form').classList.add('hidden');
  });

  setHomeBtn.addEventListener('click', () => {
    closeMenu();
    const home = getHomeLocation();
    enterSetHomeMode({
      preselectedLat: home ? home.lat : undefined,
      preselectedLng: home ? home.lng : undefined
    });
  });

  function openMenu() {
    document.body.classList.add('menu-open');
    joinForm.classList.add('hidden');
    joinBtn.classList.remove('hidden');
    createBtn.classList.remove('hidden');
    updateInstallVisibility();
  }

  function closeMenu() {
    document.body.classList.remove('menu-open');
    joinForm.classList.add('hidden');
    joinBtn.classList.remove('hidden');
    createBtn.classList.remove('hidden');
  }

  menuBtn.addEventListener('click', () => {
    if (document.body.classList.contains('menu-open')) closeMenu();
    else openMenu();
  });

  backdrop.addEventListener('click', closeMenu);

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.body.classList.contains('menu-open')) closeMenu();
  });

  createBtn.addEventListener('click', () => {
    closeMenu();
    showCreateSpaceConfirmModal();
  });

  joinBtn.addEventListener('click', () => {
    joinBtn.classList.add('hidden');
    createBtn.classList.add('hidden');
    joinForm.classList.remove('hidden');
    joinInput.value = '';
    joinInput.focus();
  });

  joinGo.addEventListener('click', () => {
    handleJoin(joinInput.value.trim());
  });

  joinInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') joinGo.click();
  });

  joinBack.addEventListener('click', () => {
    joinForm.classList.add('hidden');
    joinBtn.classList.remove('hidden');
    createBtn.classList.remove('hidden');
  });

  installBtn.addEventListener('click', async () => {
    if (_pwaDeferredEvent) {
      const promptEvent = _pwaDeferredEvent;
      _pwaDeferredEvent = null;
      promptEvent.prompt();
      let outcome = 'dismissed';
      try {
        const choice = await promptEvent.userChoice;
        outcome = choice && choice.outcome ? choice.outcome : 'dismissed';
      } catch {}
      if (outcome === 'accepted') {
        const s = readPWAState(); s.installed = true; writePWAState(s);
        showToast('App installed!');
        closeMenu();
      } else {
        const s = readPWAState();
        s.dismissCount += 1;
        const cooldown = PWA_RETRY_MS[Math.min(s.dismissCount - 1, PWA_RETRY_MS.length - 1)];
        s.nextEligibleAt = Date.now() + cooldown;
        writePWAState(s);
      }
    } else if (_isIOSDevice) {
      showToast('Tap Share \u2191 then "Add to Home Screen"');
      closeMenu();
    } else if (_isMacSafari) {
      showToast('In Safari: File \u203a Add to Dock');
      closeMenu();
    }
  });

  function updateInstallVisibility() {
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (isStandalone) { installBtn.classList.add('hidden'); return; }
    const pwaState = readPWAState();
    if (pwaState.installed) { installBtn.classList.add('hidden'); return; }
    if (_pwaDeferredEvent || _isIOSDevice || _isMacSafari) {
      installBtn.classList.remove('hidden');
    } else {
      installBtn.classList.add('hidden');
    }
  }
}

async function init() {
  initColorPicker();
  document.querySelector('.banner-close').addEventListener('click', hideLocationBanner);
  initSpaceUI();
  initMenu();

  if (CONFIG.SPACE) {
    initSpaceIndicator();
    document.getElementById('welcome-intro').textContent =
      "You've been invited to paint on a map in a private Space \u2014 only people with the link can see and paint here.";
    document.getElementById('welcome-divider').classList.add('hidden');
    document.getElementById('welcome-space-buttons').classList.add('hidden');

    const params = new URLSearchParams(location.search);
    const linkLat = parseFloat(params.get('lat'));
    const linkLng = parseFloat(params.get('lng'));
    if (isFinite(linkLat) && isFinite(linkLng)) {
      setHomeLocation(linkLat, linkLng);
      history.replaceState(null, '', location.pathname);
    }
  }

  const defaultCenter = resolveHomeLocation();
  const geoPromise = (async () => {
    const vb = viewportAround(defaultCenter.lat, defaultCenter.lng);
    return loadViewport(vb, CONFIG.DEFAULT_ZOOM);
  })();

  const welcome = document.getElementById('welcome');

  document.getElementById('btn-enable-geo').addEventListener('click', async () => {
    await requestGeoAndProceed(CONFIG.GEO_DEFAULT_TIMEOUT);
  });

  document.getElementById('btn-skip-geo').addEventListener('click', () => {
    welcome.classList.add('skip-mode');
    const picker = createHomePicker({
      container: welcome,
      onPickOnMap: async ({ getLatLon }) => {
        const { lat, lng } = getLatLon();
        const home = lat !== null ? { lat, lng } : defaultCenter;
        if (lat !== null) setHomeLocation(lat, lng);
        lsSet(GEO_PREF_KEY, 'skipped');
        const vb = viewportAround(home.lat, home.lng);
        await proceedToMap({ status: 'skipped', lat: home.lat, lng: home.lng }, loadViewport(vb, CONFIG.DEFAULT_ZOOM));
        enterSetHomeMode({
          preselectedLat: home.lat,
          preselectedLng: home.lng,
          callback(lat, lng) { setHomeLocation(lat, lng); }
        });
      },
      onSelect: async ({ lat, lng }) => {
        setHomeLocation(lat, lng);
        lsSet(GEO_PREF_KEY, 'skipped');
        const vb = viewportAround(lat, lng);
        await proceedToMap({ status: 'skipped', lat, lng }, loadViewport(vb, CONFIG.DEFAULT_ZOOM));
      }
    });
    welcome._skipPicker = picker;

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'home-picker-default';
    backBtn.textContent = '\u2190 Back';
    backBtn.addEventListener('click', () => {
      welcome.classList.remove('skip-mode');
      picker.cleanup();
      welcome._skipPicker = null;
    });
    picker.el.append(backBtn);

    const refNode = welcome.querySelector('#welcome-error');
    if (refNode) welcome.insertBefore(picker.el, refNode);

    const searchInput = picker.el.querySelector('.location-search-input');
    if (searchInput) searchInput.focus();
  });

  const pref = lsGet(GEO_PREF_KEY);

  if (pref === 'granted') {
    let permState = 'granted';
    try {
      const result = await navigator.permissions.query({ name: 'geolocation' });
      permState = result.state;
    } catch {
    }

    if (permState === 'denied') {
      lsSet(GEO_PREF_KEY, 'denied');
      await proceedToMap({ status: 'denied' }, geoPromise);
      return;
    }

    await requestGeoAndProceed(CONFIG.GEO_GRANTED_TIMEOUT);
    return;
  }

  if (pref === 'skipped') {
    const home = getHomeLocation();
    if (home) {
      const vb = viewportAround(home.lat, home.lng);
      await proceedToMap({ status: 'skipped', lat: home.lat, lng: home.lng }, loadViewport(vb, CONFIG.DEFAULT_ZOOM));
    } else {
      await proceedToMap({ status: 'skipped' }, geoPromise);
    }
    return;
  }

  if (pref === 'denied') {
    await proceedToMap({ status: 'denied' }, geoPromise);
    return;
  }

}

async function initPWAInstallPrompt(map) {
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isStandalone || !('serviceWorker' in navigator)) return;

  lsRemove('pwaPrompted');

  if (navigator.getInstalledRelatedApps) {
    const apps = await navigator.getInstalledRelatedApps();
    if (apps.some(a => a.platform === 'webapp')) {
      const s = readPWAState(); s.installed = true; writePWAState(s);
      return;
    }
  }

  let pwaState = readPWAState();
  if (pwaState.installed) return;

  const INITIAL_DELAY = 18000;
  const INACTIVITY_DELAY = 3000;
  let initialTimer = null;
  let inactivityTimer = null;
  let listenersActive = false;
  let promptWindowOpen = false;
  let promptShownThisSession = false;
  let pwaToastItem = null;

  const MSG_INSTALL_NATIVE = 'Install Pixhood for faster launch and fullscreen mode.';
  const MSG_INSTALL_IOS    = 'On iOS: tap Share, then "Add to Home Screen"';
  const MSG_INSTALL_MAC    = 'On Mac: in Safari, File › Add to Dock';
  const MSG_HOW_IOS        = 'Tap the Share ↑ button, then "Add to Home Screen"';
  const MSG_HOW_MAC        = 'In Safari: File › Add to Dock, or use the Share button';

  function cleanupSession() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
    detachInactivityListeners();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.removeEventListener('appinstalled', onAppInstalled);
  }

  function isEligibleNow() {
    return Date.now() >= (pwaState.nextEligibleAt || 0);
  }

  function registerDismiss() {
    pwaState.dismissCount += 1;
    const cooldown = PWA_RETRY_MS[Math.min(pwaState.dismissCount - 1, PWA_RETRY_MS.length - 1)];
    pwaState.nextEligibleAt = Date.now() + cooldown;
    writePWAState(pwaState);
  }

  function registerInstalled() {
    pwaState.installed = true;
    pwaState.nextEligibleAt = 0;
    writePWAState(pwaState);
    _dismissToastItem(pwaToastItem);
    pwaToastItem = null;
  }

  function detachInactivityListeners() {
    if (!listenersActive) return;
    map.off('moveend', onInactivity);
    map.off('zoomend', onInactivity);
    map.off('click', onInactivity);
    listenersActive = false;
  }

  function showInstallCta() {
    if (promptShownThisSession || !promptWindowOpen || pwaState.installed || !isEligibleNow()) {
      return;
    }

    if (!_pwaDeferredEvent && !_isIOSDevice && !_isMacSafari) {
      return;
    }

    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }

    detachInactivityListeners();
    promptShownThisSession = true;

    let message, actionLabel, onAction;

    if (_pwaDeferredEvent) {
      message = MSG_INSTALL_NATIVE;
      actionLabel = 'Install';
      onAction = async () => {
        const promptEvent = _pwaDeferredEvent;
        _pwaDeferredEvent = null;

        pwaState.nativePromptAttempts += 1;
        writePWAState(pwaState);

        promptEvent.prompt();
        let outcome = 'dismissed';
        try {
          const choice = await promptEvent.userChoice;
          outcome = choice && choice.outcome ? choice.outcome : 'dismissed';
        } catch {
        }

        if (outcome === 'accepted') {
          registerInstalled();
        } else {
          registerDismiss();
          _dismissToastItem(pwaToastItem);
          pwaToastItem = null;
        }

        cleanupSession();
      };
    } else if (_isIOSDevice) {
      message = MSG_INSTALL_IOS;
      actionLabel = 'How';
      onAction = async () => { showToast(MSG_HOW_IOS); cleanupSession(); };
    } else {
      message = MSG_INSTALL_MAC;
      actionLabel = 'How';
      onAction = async () => { showToast(MSG_HOW_MAC); cleanupSession(); };
    }

    hideLocationBanner();
    pwaToastItem = showActionToast(message, actionLabel, onAction, 'Later', () => {
      registerDismiss();
      cleanupSession();
    });
  }

  function onInactivity() {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
      promptWindowOpen = true;
      showInstallCta();
    }, INACTIVITY_DELAY);
  }

  function onBeforeInstallPrompt(event) {
    event.preventDefault();
    _pwaDeferredEvent = event;
    if (promptWindowOpen) {
      showInstallCta();
    }
  }

  function onAppInstalled() {
    registerInstalled();
    cleanupSession();
  }

  function startInitialTimer() {
    if (initialTimer) clearTimeout(initialTimer);
    promptWindowOpen = false;
    initialTimer = setTimeout(() => {
      if (!listenersActive) {
        map.on('moveend', onInactivity);
        map.on('zoomend', onInactivity);
        map.on('click', onInactivity);
        listenersActive = true;
      }
      onInactivity();
    }, INITIAL_DELAY);
  }

  function onVisibilityChange() {
    if (document.hidden) {
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
      promptWindowOpen = false;
      detachInactivityListeners();
      return;
    }

    startInitialTimer();
  }

  window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  window.addEventListener('appinstalled', onAppInstalled);

  startInitialTimer();

  document.addEventListener('visibilitychange', onVisibilityChange);
}

document.addEventListener('DOMContentLoaded', init);
