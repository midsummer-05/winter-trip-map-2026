(() => {
  'use strict';

  const AMAP_TILE = 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';
  const TYPE_LABEL = {
    start: '出发', sight: '景点', food: '餐饮', shopping: '购物', stay: '住宿',
    transit: '交通', flight: '航班', optional: '备选', other: '其他',
  };
  const TYPE_ORDER = ['sight', 'food', 'shopping', 'stay', 'transit', 'optional', 'other', 'start'];
  const STATIC_MODE = Boolean(window.__TRAVEL_STATIC__);
  const STATIC_PEOPLE_KEY = 'travel-map-static-people-v1';
  const BUDGET_CATS = [
    { key: 'transport', label: '车费' },
    { key: 'lodging', label: '住宿' },
    { key: 'food', label: '伙食' },
    { key: 'tickets', label: '门票' },
  ];
  const MAX_PEOPLE = 12;
  const PACKING_KEY = 'travel-map-packing-checked-v1';
  const TODO_KEY = 'travel-map-todo-checked-v1';

  const state = {
    trip: null,
    revision: 0,
    updatedAt: null,
    filter: 'all',
    selectedStopId: null,
    saving: false,
    dragging: false,
    pendingRemote: null,
    sse: null,
    draggingStopId: null,
    pickingPoint: false,
  };

  let map = null;
  let tileLayer = null;
  let routeLayer = null;
  let clusterLayer = null;
  const markerById = new Map();
  let checklistEditing = null;

  const $ = (id) => document.getElementById(id);
  const sidePanel = $('sidePanel');
  const dayTabs = $('dayTabs');
  const mapBudget = $('mapBudget');
  const syncIndicator = $('syncIndicator');
  const syncText = $('syncText');
  const stopDialog = $('stopDialog');
  const budgetDialog = $('budgetDialog');
  const memoDialog = $('memoDialog');
  const packingDialog = $('packingDialog');
  const giftsDialog = $('giftsDialog');

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESC[ch]);
  }
  function cloneData(value) {
    return JSON.parse(JSON.stringify(value));
  }
  function fmtNum(n) {
    return Math.round(Number(n) || 0).toLocaleString('zh-CN');
  }
  function fmtRange(min, max) {
    return Number(min) === Number(max) ? '¥' + fmtNum(min) : '¥' + fmtNum(min) + '–' + fmtNum(max);
  }
  function clampPeople(value) {
    const n = Math.round(Number(value) || 2);
    return Math.max(1, Math.min(MAX_PEOPLE, n));
  }
  function budgetForDay(day) {
    const people = clampPeople(day.people);
    const base = day.budget || {};
    const baseFood = { min: Number(base.food && base.food.min) || 0, max: Number(base.food && base.food.max) || 0 };
    const baseTickets = { min: Number(base.tickets && base.tickets.min) || 0, max: Number(base.tickets && base.tickets.max) || 0 };
    if (!day.split) {
      // Older backup files have only the 2-person budget. Keep a sensible
      // fallback: shared transport and lodging scale with the party size.
      const factor = 2 / people;
      const scale = (r) => ({ min: Math.round(((Number(r && r.min) || 0) * factor)), max: Math.round(((Number(r && r.max) || 0) * factor)) });
      return { transport: scale(base.transport), lodging: scale(base.lodging), food: baseFood, tickets: baseTickets };
    }
    const t = day.split.transport || {};
    const l = day.split.lodging || {};
    const p = t.personal || { min: 0, max: 0 };
    const v = t.vehicle || { min: 0, max: 0 };
    const cars = Math.ceil(people / Math.max(1, Number(t.seats) || 4));
    const personalMin = Number(p.min) || 0, personalMax = Number(p.max) || 0;
    const vehicleMin = Number(v.min) || 0, vehicleMax = Number(v.max) || 0;
    let transportMin, transportMax;
    if (t.mode === 'choose') {
      transportMin = Math.min(personalMin, (vehicleMin * cars) / people);
      transportMax = Math.max(personalMax, (vehicleMax * cars) / people);
    } else {
      transportMin = personalMin + (vehicleMin * cars) / people;
      transportMax = personalMax + (vehicleMax * cars) / people;
    }
    const rooms = Math.ceil(people / Math.max(1, Number(l.peoplePerRoom) || 2));
    const room = l.perRoom || { min: 0, max: 0 };
    return {
      transport: { min: Math.round(transportMin), max: Math.round(transportMax) },
      lodging: { min: Math.round(((Number(room.min) || 0) * rooms) / people), max: Math.round(((Number(room.max) || 0) * rooms) / people) },
      food: baseFood,
      tickets: baseTickets,
    };
  }
  function rebaseDaySplit(day, oldBudget, newBudget) {
    if (!day.split) return;
    const t = day.split.transport;
    const l = day.split.lodging;
    if (!t || !l) return;
    for (const bound of ['min', 'max']) {
      const oldT = Number(oldBudget.transport[bound]) || 0;
      const newT = Number(newBudget.transport[bound]) || 0;
      if (t.mode === 'choose' || oldT === 0) {
        t.mode = 'add';
        t.personal[bound] = 0;
        t.vehicle[bound] = newT * 2;
      } else {
        const scaled = Math.round(((Number(t.personal[bound]) || 0) * newT) / oldT);
        t.personal[bound] = Math.min(newT, scaled);
        t.vehicle[bound] = Math.max(0, 2 * (newT - t.personal[bound]));
      }
      // A lodging budget is shown per person at two sharing; the room rate is
      // the underlying unit and is recalculated by rooms when people changes.
      l.perRoom[bound] = (Number(newBudget.lodging[bound]) || 0) * 2;
    }
  }
  function starHtml(n) {
    const v = Math.min(5, Math.max(1, Math.round(Number(n) || 3)));
    return '<span class="stars" aria-label="' + v + ' 分，满分 5 分">' + '★'.repeat(v) + '<span class="stars-dim">' + '☆'.repeat(5 - v) + '</span></span>';
  }
  function starText(n) {
    const v = Math.min(5, Math.max(1, Math.round(Number(n) || 3)));
    return '★'.repeat(v) + '☆'.repeat(5 - v);
  }
  function findDayById(dayId) {
    return state.trip ? state.trip.days.find((day) => day.id === dayId) || null : null;
  }
  function findStop(stopId) {
    if (!state.trip || !stopId) return null;
    for (const day of state.trip.days) {
      const index = day.stops.findIndex((stop) => stop.id === stopId);
      if (index !== -1) return { day, stop: day.stops[index], index };
    }
    return null;
  }
  function visibleDays() {
    if (!state.trip) return [];
    return state.filter === 'all' ? state.trip.days : state.trip.days.filter((day) => day.id === state.filter);
  }
  function sumDayBudget(day) {
    const budget = budgetForDay(day);
    let min = 0, max = 0;
    for (const cat of BUDGET_CATS) {
      min += Number(budget[cat.key].min) || 0;
      max += Number(budget[cat.key].max) || 0;
    }
    return { min, max };
  }
  function sumDaysBudget(days) {
    const total = { transport: { min: 0, max: 0 }, lodging: { min: 0, max: 0 }, food: { min: 0, max: 0 }, tickets: { min: 0, max: 0 } };
    for (const day of days) {
      const budget = budgetForDay(day);
      for (const cat of BUDGET_CATS) {
        total[cat.key].min += Number(budget[cat.key].min) || 0;
        total[cat.key].max += Number(budget[cat.key].max) || 0;
      }
    }
    total.all = { min: 0, max: 0 };
    for (const cat of BUDGET_CATS) {
      total.all.min += total[cat.key].min;
      total.all.max += total[cat.key].max;
    }
    return total;
  }
  function newStopId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return 'stop-' + window.crypto.randomUUID();
    return 'stop-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }
  function isDialogOpen() {
    return Boolean(document.querySelector('dialog[open]'));
  }
  function setSync(mode, text) {
    syncIndicator.dataset.state = mode;
    const defaults = { loading: '连接中…', saved: '已同步', saving: '保存中…', offline: '连接中断 · 点此重试' };
    if (mode === 'saved' && !text) {
      let timeText = '';
      if (state.updatedAt) {
        const d = new Date(state.updatedAt);
        if (!Number.isNaN(d.getTime())) timeText = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      }
      text = '已同步' + (timeText ? ' · ' + timeText : '');
    }
    syncText.textContent = text || defaults[mode] || '';
  }
  function showToast(message, tone = 'info') {
    const stack = $('toastStack');
    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.tone = tone;
    el.textContent = message;
    stack.appendChild(el);
    while (stack.children.length > 4) stack.removeChild(stack.firstElementChild);
    window.setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 4800);
  }

  function initMap() {
    if (!window.L) {
      showMapAlert('地图组件加载失败，请刷新页面重试。');
      return;
    }
    map = L.map('map', {
      zoomControl: false,
      attributionControl: true,
      minZoom: 3,
      maxZoom: 18,
      worldCopyJump: false,
      zoomSnap: 0.5,
      wheelPxPerZoomLevel: 115,
    });
    L.control.zoom({ position: 'bottomright', zoomInTitle: '放大', zoomOutTitle: '缩小' }).addTo(map);
    addTileLayer();
    routeLayer = L.layerGroup().addTo(map);
    clusterLayer = L.markerClusterGroup({
      showCoverageOnHover: false,
      zoomToBoundsOnClick: true,
      spiderfyOnMaxZoom: true,
      removeOutsideVisibleBounds: true,
      // Leaflet.markercluster's animated removal races with rebuilding the
      // filtered marker set after a save. Synchronous clustering is more
      // robust here; Leaflet's own map zoom animations still run.
      animate: false,
      maxClusterRadius: 46,
      spiderfyDistanceMultiplier: 1.35,
      iconCreateFunction(cluster) {
        const children = cluster.getAllChildMarkers();
        const colors = new Set(children.map((m) => m.options.dayColor || '#102a43'));
        const color = colors.size === 1 ? [...colors][0] : '#102a43';
        const clusterBadges = (children.some((m) => m.options.isRouteStart) ? '<i class="route-badge start" aria-hidden="true">起</i>' : '') +
          (children.some((m) => m.options.isRouteEnd) ? '<i class="route-badge end" aria-hidden="true">终</i>' : '');
        return L.divIcon({
          className: 'trip-cluster',
          html: '<div class="trip-cluster-inner" style="--cluster-color:' + esc(color) + '">' + cluster.getChildCount() + clusterBadges + '</div>',
          iconSize: L.point(48, 48),
          iconAnchor: L.point(24, 24),
        });
      },
    });
    clusterLayer.addTo(map);
    map.setView([35.2, 113.5], 4, { animate: false });
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => { if (map) window.setTimeout(() => map.invalidateSize(), 30); });
      ro.observe($('map'));
    }
  }

  let tileErrorCount = 0;
  function addTileLayer() {
    if (!map) return;
    if (tileLayer) map.removeLayer(tileLayer);
    tileErrorCount = 0;
    tileLayer = L.tileLayer(AMAP_TILE, {
      subdomains: ['1', '2', '3', '4'],
      minZoom: 3,
      maxZoom: 18,
      attribution: '底图 © 高德地图',
      crossOrigin: false,
    });
    tileLayer.on('tileload', () => { if (tileErrorCount > 0) tileErrorCount = Math.max(0, tileErrorCount - 1); });
    tileLayer.on('tileerror', () => {
      tileErrorCount += 1;
      if (tileErrorCount >= 4) showMapAlert('底图加载异常，请检查网络后重试。', true);
    });
    tileLayer.addTo(map);
  }
  function showMapAlert(text, show = true) {
    const el = $('mapAlert');
    $('mapAlertText').textContent = text;
    el.hidden = !show;
  }

  async function fetchJSON(url, options) {
    const res = await fetch(url, { cache: 'no-store', ...(options || {}) });
    let payload = null;
    try { payload = await res.json(); } catch { /* non JSON error */ }
    if (!res.ok) {
      const err = new Error((payload && payload.message) || ('请求失败（HTTP ' + res.status + '）'));
      err.status = res.status;
      err.payload = payload;
      throw err;
    }
    return payload;
  }

  function applyServerPayload(payload) {
    if (!payload || !payload.data) return;
    sortTripStops(payload.data);
    state.trip = payload.data;
    state.revision = payload.revision;
    state.updatedAt = payload.updatedAt;
    if (state.filter !== 'all' && !findDayById(state.filter)) state.filter = 'all';
    if (state.selectedStopId && !findStop(state.selectedStopId)) state.selectedStopId = null;
  }

  function sortTripStops(trip) {
    for (const day of trip.days) {
      const ordered = day.stops.map((stop, index) => ({
        stop, index, time: parseTimeStart(stop.time),
      }));
      ordered.sort((a, b) => {
        const ta = a.time === null ? Number.POSITIVE_INFINITY : a.time;
        const tb = b.time === null ? Number.POSITIVE_INFINITY : b.time;
        return ta === tb ? a.index - b.index : ta - tb;
      });
      day.stops = ordered.map((item) => item.stop);
    }
  }

  function readStaticPeople() {
    try {
      const parsed = JSON.parse(window.localStorage.getItem(STATIC_PEOPLE_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  }
  function applyStaticPeople() {
    const saved = readStaticPeople();
    for (const day of state.trip.days) {
      if (Number.isInteger(saved[day.id])) day.people = clampPeople(saved[day.id]);
    }
  }
  function storeStaticPeople(dayId, people) {
    try {
      const saved = readStaticPeople();
      saved[dayId] = people;
      window.localStorage.setItem(STATIC_PEOPLE_KEY, JSON.stringify(saved));
    } catch { /* storage can be disabled */ }
  }

  async function loadInitial() {
    setSync('loading');
    if (STATIC_MODE) {
      const snapshot = window.__TRAVEL_STATIC__;
      applyServerPayload({ revision: snapshot.sourceRevision, updatedAt: snapshot.updatedAt, data: snapshot.data });
      applyStaticPeople();
      renderEverything({ fit: true, preserveScroll: false });
      setSync('saved', '只读展示');
      return true;
    }
    try {
      const payload = await fetchJSON('/api/trip');
      applyServerPayload(payload);
      renderEverything({ fit: true, preserveScroll: false });
      setSync('saved');
      connectSSE();
      return true;
    } catch (err) {
      setSync('offline');
      renderLoadError(err);
      return false;
    }
  }

  function renderLoadError(err) {
    sidePanel.innerHTML = '<div class="load-error"><strong>暂时无法读取行程</strong><br>请确认电脑上的共享服务正在运行，并与电脑连接同一网络。<br><small>' + esc(err && err.message ? err.message : '网络连接失败') + '</small><br><button type="button" id="retryLoad">重试</button></div>';
    const btn = $('retryLoad');
    if (btn) btn.addEventListener('click', async () => { sidePanel.innerHTML = '<div class="loading-card">正在重新读取共享行程…</div>'; await loadInitial(); });
  }

  function connectSSE() {
    if (STATIC_MODE) return;
    if (state.sse || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events');
    state.sse = es;
    es.addEventListener('hello', () => { if (!state.saving) setSync('saved'); });
    es.addEventListener('trip-updated', (event) => {
      let info;
      try { info = JSON.parse(event.data); } catch { return; }
      if (!info || info.revision <= state.revision) return;
      state.pendingRemote = info;
      maybeApplyRemote();
    });
    es.onopen = () => { if (!state.saving) setSync('saved'); };
    es.onerror = () => {
      // EventSource reconnects automatically; polling below is the safety net.
      if (!state.saving) setSync('offline');
    };
  }

  async function refreshFromServer(options = {}) {
    const { notify = false } = options;
    if (STATIC_MODE) return false;
    if (state.saving) return false;
    try {
      const payload = await fetchJSON('/api/trip');
      if (payload.revision !== state.revision) {
        applyServerPayload(payload);
        state.pendingRemote = null;
        renderEverything({ fit: false, preserveScroll: true });
        if (notify) showToast('已同步另一台设备的修改。', 'info');
      } else {
        state.pendingRemote = null;
      }
      setSync('saved');
      return true;
    } catch (err) {
      setSync('offline');
      if (notify) showToast('同步失败：' + (err.message || '网络不可用'), 'error');
      return false;
    }
  }

  function maybeApplyRemote() {
    if (!state.pendingRemote) return;
    if (state.pendingRemote.revision <= state.revision) { state.pendingRemote = null; return; }
    if (state.saving || state.dragging || isDialogOpen()) return;
    refreshFromServer({ notify: true });
  }

  async function saveData(nextData, options = {}) {
    const { successMessage = '', selectStopId = null, filterAfter = null, fitAfter = false } = options;
    if (STATIC_MODE) {
      showToast('这是 GitHub Pages 只读展示版，不会修改行程或预算数据。', 'info');
      return false;
    }
    sortTripStops(nextData);
    if (state.saving) {
      showToast('正在保存，请稍候…', 'info');
      return false;
    }
    state.saving = true;
    setSync('saving');
    try {
      const payload = await fetchJSON('/api/trip', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRevision: state.revision, data: nextData }),
      });
      state.saving = false;
      applyServerPayload(payload);
      if (selectStopId) state.selectedStopId = selectStopId;
      if (filterAfter && (filterAfter === 'all' || findDayById(filterAfter))) state.filter = filterAfter;
      if (state.pendingRemote && state.pendingRemote.revision <= state.revision) state.pendingRemote = null;
      renderEverything({ fit: fitAfter, preserveScroll: true });
      setSync('saved');
      if (successMessage) showToast(successMessage, 'success');
      return true;
    } catch (err) {
      state.saving = false;
      if (err.status === 409 && err.payload && err.payload.current) {
        applyServerPayload(err.payload.current);
        state.pendingRemote = null;
        renderEverything({ fit: false, preserveScroll: true });
        setSync('saved');
        showToast('另一台设备刚刚更新了行程，已载入最新版本；请重新完成刚才的修改。', 'error');
      } else {
        setSync('offline');
        showToast('保存失败：' + (err.message || '网络异常') + '。你的这次修改尚未保存，请重试。', 'error');
        if (state.draggingStopId) {
          renderMap();
        }
      }
      state.draggingStopId = null;
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  function renderEverything({ fit = false, preserveScroll = true } = {}) {
    if (!state.trip) return;
    const scrollTop = sidePanel.scrollTop;
    renderTabs();
    renderMap();
    renderSidebar();
    sidePanel.scrollTop = preserveScroll ? scrollTop : 0;
    if (fit) fitToFilter(false);
  }

  function renderTabs() {
    if (!state.trip) return;
    const allCount = state.trip.days.reduce((n, day) => n + day.stops.length, 0);
    const parts = [];
    parts.push('<button type="button" class="day-tab" role="tab" data-filter="all" aria-selected="' + (state.filter === 'all') + '" style="--tab-color:#102a43"><span>全程</span><span class="tab-count">' + allCount + '</span></button>');
    for (const day of state.trip.days) {
      parts.push('<button type="button" class="day-tab" role="tab" data-filter="' + esc(day.id) + '" aria-selected="' + (state.filter === day.id) + '" title="' + esc(day.label + ' · ' + day.title) + '" style="--tab-color:' + esc(day.color) + '"><span>' + esc(day.short) + '</span><span class="tab-count">' + day.stops.length + '</span></button>');
    }
    dayTabs.innerHTML = parts.join('');
    const current = state.filter === 'all' ? null : findDayById(state.filter);
    const total = current ? sumDayBudget(current) : sumDaysBudget(state.trip.days).all;
    mapBudget.innerHTML = '<span class="mb-label">' + (current ? esc(current.short) + ' · 人均' : '全程 · 人均') + '</span><b>' + fmtRange(total.min, total.max) + '</b>';
    mapBudget.title = '按各日选择的分摊人数估算的当地费用，不含机票及购物；每日预算可在右侧修改。';
  }

  function popupHtml(day, stop, groupEntries) {
    const play = stop.play;
    const groupHtml = groupEntries && groupEntries.length > 1
      ? '<div class="popup-group"><b>同一位置的 ' + groupEntries.length + ' 条记录</b>' + groupEntries.map((entry) => '<span>' + esc(entry.day.short) + ' ' + esc(entry.stop.time) + ' · ' + esc(entry.stop.place) + '</span>').join('') + '</div>'
      : '';
    return '<div class="popup-card" style="--c:' + esc(day.color) + '">' +
      '<div class="popup-meta"><span class="popup-day">' + esc(day.short) + ' ' + esc(day.weekday) + '</span><span>' + esc(stop.time) + '</span><span class="popup-type">' + esc(TYPE_LABEL[stop.type] || '其他') + '</span></div>' +
      '<div class="popup-title">' + esc(stop.place) + '</div>' +
      '<p class="popup-note">' + esc(stop.note || '') + '</p>' +
      (stop.costNote ? '<div class="popup-budget"><b>预算注记</b>　' + esc(stop.costNote) + '</div>' : '') +
      (play ? '<div class="popup-play"><b>可玩性</b>　好玩 ' + starText(play.fun) + ' · 方便 ' + starText(play.ease) + '<br>' + esc(play.booking || '') + '</div>' : '') +
      groupHtml +
      (STATIC_MODE ? '' : '<div class="popup-actions"><button type="button" class="popup-edit-btn" data-popup-edit-stop="' + esc(stop.id) + '">编辑这一站</button></div>') +
      '</div>';
  }

  function makeFlightArc(from, to) {
    const p1 = L.CRS.EPSG3857.latLngToPoint(L.latLng(from.lat, from.lng), 0);
    const p2 = L.CRS.EPSG3857.latLngToPoint(L.latLng(to.lat, to.lng), 0);
    const dx = p2.x - p1.x, dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy);
    if (!len) return { points: [[from.lat, from.lng], [to.lat, to.lng]], mid: { lat: from.lat, lng: from.lng } };
    const nx = -dy / len, ny = dx / len;
    const curve = -len * 0.16;
    const cx = (p1.x + p2.x) / 2 + nx * curve;
    const cy = (p1.y + p2.y) / 2 + ny * curve;
    const points = [];
    let mid = null;
    for (let i = 0; i <= 30; i += 1) {
      const t = i / 30;
      const u = 1 - t;
      const x = u * u * p1.x + 2 * u * t * cx + t * t * p2.x;
      const y = u * u * p1.y + 2 * u * t * cy + t * t * p2.y;
      const ll = L.CRS.EPSG3857.pointToLatLng(L.point(x, y), 0);
      points.push([ll.lat, ll.lng]);
      if (i === 15) mid = { lat: ll.lat, lng: ll.lng };
    }
    return { points, mid };
  }

  function addPolyline(latlngs, options) {
    if (!latlngs || latlngs.length < 2) return;
    L.polyline(latlngs, { interactive: false, ...options }).addTo(routeLayer);
  }

  function renderMap() {
    if (!map || !state.trip || !clusterLayer || !routeLayer) return;
    clusterLayer.clearLayers();
    routeLayer.clearLayers();
    markerById.clear();

    const visible = visibleDays();
    const groups = new Map();
    for (const day of visible) {
      let firstGroup = null;
      let lastGroup = null;
      for (let i = 0; i < day.stops.length; i += 1) {
        const stop = day.stops[i];
        if (stop.kind === 'flight' || !Number.isFinite(stop.lat) || !Number.isFinite(stop.lng)) continue;
        const key = stop.lat.toFixed(4) + ',' + stop.lng.toFixed(4);
        let group = groups.get(key);
        if (!group) {
          group = { lat: stop.lat, lng: stop.lng, entries: [] };
          groups.set(key, group);
        }
        group.entries.push({ day, stop, order: i + 1 });
        // Optional "what if" entries stay on the map but are not the daily route endpoint.
        if (stop.type !== 'optional' && parseTimeStart(stop.time) !== null) {
          if (!firstGroup) firstGroup = group;
          lastGroup = group;
        }
      }
      if (firstGroup) firstGroup.isStart = true;
      if (lastGroup) lastGroup.isEnd = true;
    }

    // One marker per physical location across all visible days. Multiple
    // visits keep their timeline cards; the marker popup lists every visit.
    for (const group of groups.values()) {
      const primary = group.entries[0];
      const day = primary.day;
      const stop = primary.stop;
      const badges = (group.isStart ? '<i class="route-badge start" aria-hidden="true">起</i>' : '') +
        (group.isEnd ? '<i class="route-badge end" aria-hidden="true">终</i>' : '');
      const icon = L.divIcon({
        className: 'trip-marker-wrap',
        html: '<div class="trip-marker" style="--c:' + esc(day.color) + '"><span>' + primary.order + '</span>' + badges + '</div>',
        iconSize: [32, 32],
        iconAnchor: [16, 16],
        popupAnchor: [0, -14],
      });
      const titleParts = group.entries.map((entry) => entry.stop.time + ' · ' + entry.stop.place).join(' / ');
      const marker = L.marker([group.lat, group.lng], {
        icon,
        draggable: !STATIC_MODE,
        keyboard: true,
        title: (titleParts.length > 160 ? titleParts.slice(0, 160) + '…' : titleParts) + (group.entries.length > 1 ? '（同位置 ' + group.entries.length + ' 条记录）' : ''),
        alt: stop.place,
        riseOnHover: true,
      });
      marker.options.dayColor = day.color;
      marker.options.stopId = stop.id;
      marker.options.stopIds = group.entries.map((entry) => entry.stop.id);
      marker.options.isRouteStart = Boolean(group.isStart);
      marker.options.isRouteEnd = Boolean(group.isEnd);
      marker.bindPopup(popupHtml(day, stop, group.entries), { className: 'trip-popup', maxWidth: 320, minWidth: 236, autoPanPadding: [22, 22] });
      marker.on('click', () => setSelectedStop(stop.id, true));
      marker.on('dragstart', () => {
        state.dragging = true;
        state.draggingStopId = stop.id;
        marker.closePopup();
      });
      marker.on('dragend', async (event) => {
        state.dragging = false;
        await handleMarkerGroupDrag(group.entries.map((entry) => entry.stop.id), event.target.getLatLng());
      });
      for (const entry of group.entries) markerById.set(entry.stop.id, marker);
      clusterLayer.addLayer(marker);
      const el = marker.getElement();
      if (el && group.entries.some((entry) => entry.stop.id === state.selectedStopId)) el.classList.add('is-selected');
    }

    for (const day of visible) {
      let previous = null;
      for (let i = 0; i < day.stops.length; i += 1) {
        const stop = day.stops[i];
        let startPoint = null, endPoint = null;
        if (stop.kind === 'flight') {
          if (!stop.flightFrom || !stop.flightTo) continue;
          const arc = makeFlightArc(stop.flightFrom, stop.flightTo);
          startPoint = [stop.flightFrom.lat, stop.flightFrom.lng];
          endPoint = [stop.flightTo.lat, stop.flightTo.lng];
          addPolyline(arc.points, { color: '#ffffff', weight: 5.4, opacity: 0.6 });
          addPolyline(arc.points, { color: day.color, weight: 2.3, opacity: 0.9, dashArray: '3 8', lineCap: 'round' });
          const icon = L.divIcon({
            className: 'trip-marker-wrap',
            html: '<div class="trip-marker plane" style="--c:' + esc(day.color) + '"><span>✈</span></div>',
            iconSize: [32, 32],
            iconAnchor: [16, 16],
            popupAnchor: [0, -14],
          });
          const marker = L.marker([arc.mid.lat, arc.mid.lng], {
            icon,
            draggable: !STATIC_MODE,
            keyboard: true,
            title: stop.time + ' · ' + stop.place,
            alt: stop.place,
            riseOnHover: true,
          });
          marker.options.dayColor = day.color;
          marker.options.stopId = stop.id;
          marker.bindPopup(popupHtml(day, stop), { className: 'trip-popup', maxWidth: 320, minWidth: 236, autoPanPadding: [22, 22] });
          marker.on('click', () => setSelectedStop(stop.id, true));
          marker.on('dragstart', () => {
            state.dragging = true;
            state.draggingStopId = stop.id;
            marker.closePopup();
          });
          marker.on('dragend', async (event) => {
            state.dragging = false;
            await handleMarkerDrag(stop.id, event.target.getLatLng());
          });
          markerById.set(stop.id, marker);
          clusterLayer.addLayer(marker);
          const el = marker.getElement();
          if (el && state.selectedStopId === stop.id) el.classList.add('is-selected');
        } else {
          if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lng)) continue;
          startPoint = [stop.lat, stop.lng];
          endPoint = startPoint;
        }
        if (previous && previous.point && startPoint) {
          const optional = /【/.test(previous.stop.place) || /【/.test(stop.place) || previous.stop.type === 'optional' || stop.type === 'optional';
          const lineOpts = { color: day.color, weight: 2.2, opacity: optional ? 0.5 : 0.8, lineCap: 'round', dashArray: optional ? '4 7' : null };
          addPolyline([previous.point, startPoint], { color: '#ffffff', weight: 5.2, opacity: 0.55 });
          addPolyline([previous.point, startPoint], lineOpts);
        }
        previous = endPoint ? { point: endPoint, stop } : previous;
      }
    }
    applyMarkerSelection(state.selectedStopId);
  }

  function applyMarkerSelection(stopId) {
    const selected = markerById.get(stopId);
    for (const marker of new Set(markerById.values())) {
      const el = marker.getElement();
      if (el) el.classList.toggle('is-selected', marker === selected);
    }
  }

  function fitToFilter(animate = false) {
    if (!map || !state.trip) return;
    const latlngs = [];
    for (const day of visibleDays()) {
      for (const stop of day.stops) {
        if (stop.kind === 'flight') {
          if (stop.flightFrom) latlngs.push([stop.flightFrom.lat, stop.flightFrom.lng]);
          if (stop.flightTo) latlngs.push([stop.flightTo.lat, stop.flightTo.lng]);
        } else if (Number.isFinite(stop.lat) && Number.isFinite(stop.lng)) {
          latlngs.push([stop.lat, stop.lng]);
        }
      }
    }
    if (!latlngs.length) return;
    const bounds = L.latLngBounds(latlngs);
    map.fitBounds(bounds, {
      paddingTopLeft: [28, 28],
      paddingBottomRight: [28, 28],
      maxZoom: state.filter === 'all' ? 6 : 13,
      animate,
    });
  }

  function overviewHtml() {
    const meta = state.trip.meta || {};
    const total = sumDaysBudget(state.trip.days);
    const breakdown = BUDGET_CATS.map((cat) =>
      '<div class="budget-mini"><span>' + cat.label + '</span><b>' + fmtRange(total[cat.key].min, total[cat.key].max) + '</b></div>'
    ).join('');
    const addDay = state.filter === 'all' ? state.trip.days[0].id : state.filter;
    return '<section class="overview-card">' +
      '<div class="overview-head">' +
        '<div><div class="overview-label" title="按各日所选分摊人数合计">2026.12.25—12.30 · 全程人均预算（估）</div><div class="overview-total">' + fmtRange(total.all.min, total.all.max) + '<small>/人</small></div></div>' +
        (STATIC_MODE ? '' : '<div class="overview-actions"><button type="button" class="obtn primary" data-action="add-stop" data-day-id="' + esc(addDay) + '">＋ 新增站点</button></div>') +
      '</div>' +
      '<div class="overview-breakdown">' + breakdown + '</div>' +
      '<p class="overview-note">' + esc(meta.budgetBasis || '') + '</p>' +
      '<div class="overview-foot"><span>' + (STATIC_MODE ? 'GitHub Pages 只读展示 · 分摊人数可本机切换' : '每天可切换分摊人数 · 修改自动保存并实时同步') + '</span><span>核验 ' + esc(meta.verified || '') + '</span></div>' +
      '</section>';
  }

  function playHtml(play) {
    if (!play) return '';
    const tags = Array.isArray(play.tags) ? play.tags.filter(Boolean) : [];
    const rows = [];
    if (play.booking) rows.push('<div class="play-row"><span class="plabel">票务</span><span>' + esc(play.booking) + '</span></div>');
    if (play.access) rows.push('<div class="play-row"><span class="plabel">交通</span><span>' + esc(play.access) + '</span></div>');
    if (play.conflict) rows.push('<div class="play-row"><span class="plabel">冲突</span><span>' + esc(play.conflict) + '</span></div>');
    return '<div class="play-block">' +
      '<div class="play-head"><span class="play-title">可玩性</span><span class="metric">好玩 ' + starHtml(play.fun) + '</span><span class="metric">方便 ' + starHtml(play.ease) + '</span></div>' +
      (tags.length ? '<div class="play-tags">' + tags.map((t) => '<span class="play-tag">' + esc(t) + '</span>').join('') + '</div>' : '') +
      (rows.length ? '<div class="play-lines">' + rows.join('') + '</div>' : '') +
      (play.verdict ? '<p class="play-verdict">' + esc(play.verdict) + '</p>' : '') +
      '</div>';
  }

  function stopHtml(day, stop, index, total) {
    const isFirst = index === 0;
    const isLast = index === total - 1;
    const type = TYPE_LABEL[stop.type] ? stop.type : (stop.kind === 'flight' ? 'flight' : 'other');
    const selected = state.selectedStopId === stop.id;
    const actionButtons = STATIC_MODE ? '' : '<span class="stop-actions">' +
      '<button type="button" class="icon-btn" data-action="move-up" data-stop-id="' + esc(stop.id) + '" aria-label="上移：' + esc(stop.place) + '" title="上移"' + (isFirst ? ' disabled' : '') + '>↑</button>' +
      '<button type="button" class="icon-btn" data-action="move-down" data-stop-id="' + esc(stop.id) + '" aria-label="下移：' + esc(stop.place) + '" title="下移"' + (isLast ? ' disabled' : '') + '>↓</button>' +
      '<button type="button" class="icon-btn" data-action="edit-stop" data-stop-id="' + esc(stop.id) + '" aria-label="编辑：' + esc(stop.place) + '" title="编辑">✎</button>' +
      '<button type="button" class="icon-btn danger is-text" data-action="delete-stop" data-stop-id="' + esc(stop.id) + '" aria-label="删除：' + esc(stop.place) + '" title="删除">删</button>' +
      '</span>';
    return '<article class="stop-card' + (selected ? ' selected' : '') + '" data-stop-id="' + esc(stop.id) + '" style="--accent:' + esc(day.color) + '">' +
      '<div class="stop-head">' +
        '<span class="stop-num">' + (index + 1) + '</span>' +
        '<span class="stop-time">' + esc(stop.time) + '</span>' +
        '<span class="type-badge">' + esc(TYPE_LABEL[type]) + '</span>' +
        actionButtons +
      '</div>' +
      '<h3 class="stop-place">' + esc(stop.place) + '</h3>' +
      '<p class="stop-note">' + esc(stop.note || '') + '</p>' +
      (stop.costNote ? '<div class="cost-line"><span class="cost-mark">¥</span>' + esc(stop.costNote) + '</div>' : '') +
      playHtml(stop.play) +
      '</article>';
  }

  function dayCardHtml(day) {
    const people = clampPeople(day.people);
    const budget = budgetForDay(day);
    const total = sumDayBudget(day);
    const budgetCells = BUDGET_CATS.map((cat) => {
      const b = budget[cat.key] || { min: 0, max: 0 };
      return '<div class="budget-cell ' + cat.key + '"><span class="budget-label">' + cat.label + '</span><span class="budget-value">' + fmtRange(b.min, b.max) + '</span></div>';
    }).join('');
    const peopleOptions = Array.from({ length: MAX_PEOPLE }, (_, i) => i + 1)
      .map((n) => '<option value="' + n + '"' + (n === people ? ' selected' : '') + '>' + n + '</option>').join('');
    let splitFact = '';
    if (people !== 2 && day.split) {
      const parts = [];
      const rooms = Math.ceil(people / Math.max(1, Number(day.split.lodging && day.split.lodging.peoplePerRoom) || 2));
      if (rooms > 0 && day.budget.lodging.max > 0) parts.push('住宿 ' + rooms + ' 间房');
      const t = day.split.transport || {};
      const hasVehicle = (Number(t.vehicle && t.vehicle.min) || 0) > 0 || (Number(t.vehicle && t.vehicle.max) || 0) > 0;
      if (hasVehicle) {
        const cars = Math.ceil(people / Math.max(1, Number(t.seats) || 4));
        parts.push('打车/包车 ' + cars + ' 辆');
      }
      if (parts.length) splitFact = '<p class="split-fact">已按 ' + people + ' 人估算：' + esc(parts.join(' · ')) + '；伙食、门票与按人交通不变。</p>';
    }
    return '<section class="day-card" data-day-id="' + esc(day.id) + '" style="--accent:' + esc(day.color) + '">' +
      '<div class="day-head">' +
        '<div class="day-chip" aria-hidden="true"><span class="day-chip-short">' + esc(day.short) + '</span><span class="day-chip-weekday">' + esc(day.weekday) + '</span></div>' +
        '<div class="day-heading"><h2 class="day-name">' + esc(day.title) + '</h2><p class="day-theme">' + esc(day.theme) + '</p></div>' +
        '<div class="day-side"><span class="day-total-label">当日人均（' + people + ' 人分摊）</span><span class="day-total">' + fmtRange(total.min, total.max) + '</span>' +
        (STATIC_MODE ? '' : '<div class="day-tools"><button type="button" class="text-btn" data-action="edit-budget" data-day-id="' + esc(day.id) + '">编辑预算</button><button type="button" class="text-btn" data-action="add-stop" data-day-id="' + esc(day.id) + '">＋ 加一站</button></div>') +
        '</div>' +
      '</div>' +
      '<div class="budget-grid" aria-label="当日人均预算">' + budgetCells + '</div>' +
      '<div class="budget-meta"><span class="split-inline">每人 · 按 <select class="split-select" data-split-day="' + esc(day.id) + '" aria-label="选择 ' + esc(day.short) + ' 的预算分摊人数" title="选择当天分摊人数（1–12 人）">' + peopleOptions + '</select> 人同行分摊房费/车费</span><span>不含机票</span></div>' +
      splitFact +
      (day.budgetNote ? '<p class="budget-note">' + esc(day.budgetNote) + '</p>' : '') +
      (day.tips ? '<div class="day-tip"><b>路线约束</b>' + esc(day.tips) + '</div>' : '') +
      '<div class="stop-list">' +
        (day.stops.length ? day.stops.map((stop, index) => stopHtml(day, stop, index, day.stops.length)).join('') : '<div class="empty-day">这一天还没有行程，点“＋ 加一站”开始安排。</div>') +
      '</div>' +
      '</section>';
  }

  function renderSidebar() {
    if (!state.trip) return;
    const days = visibleDays();
    sidePanel.innerHTML = overviewHtml() + '<div class="day-list">' + days.map(dayCardHtml).join('') + '</div>';
  }

  function setSelectedStop(stopId, scrollCard = false) {
    state.selectedStopId = stopId;
    for (const card of sidePanel.querySelectorAll('.stop-card')) {
      card.classList.toggle('selected', card.dataset.stopId === stopId);
    }
    applyMarkerSelection(stopId);
    if (scrollCard) {
      const card = [...sidePanel.querySelectorAll('.stop-card')].find((el) => el.dataset.stopId === stopId);
      if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function focusStopOnMap(stopId, options = {}) {
    const marker = markerById.get(stopId);
    if (!marker) return;
    setSelectedStop(stopId, false);
    if (options.scrollMap && window.innerWidth <= 900) {
      document.querySelector('.map-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    const open = () => {
      // Let markercluster finish its zoom animation before opening the popup.
      // Calling panTo/openPopup synchronously from its callback leaves the
      // cluster group processing a move it no longer owns and throws in some
      // Leaflet.markercluster versions.
      window.setTimeout(() => {
        if (markerById.get(stopId) !== marker) return;
        try { marker.openPopup(); } catch { /* popup can be blocked by a rebuild */ }
      }, 60);
    };
    if (clusterLayer && typeof clusterLayer.zoomToShowLayer === 'function') {
      try { clusterLayer.zoomToShowLayer(marker, open); return; } catch { /* fall through */ }
    }
    open();
  }

  function switchFilter(filterId) {
    if (state.saving || state.dragging) return;
    if (filterId !== 'all' && !findDayById(filterId)) return;
    if (state.pickingPoint) clearPointPickUi();
    state.filter = filterId;
    state.selectedStopId = null;
    if (map) map.closePopup();
    renderEverything({ fit: true, preserveScroll: false });
  }

  // ---------------------------------------------------------------------------
  // Editing
  // ---------------------------------------------------------------------------
  function parseTimeStart(text) {
    const match = String(text || '').match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) return null;
    return hour * 60 + minute;
  }
  function fallbackStopPoint(day, timeText) {
    if (day) {
      // A new stop has no geocoder. Put it near the stop with the closest
      // start time, not at the last stop of the day (which is often a distant
      // late-night hotel or flight destination).
      const target = parseTimeStart(timeText);
      if (target !== null) {
        let best = null;
        let bestDiff = Infinity;
        for (const stop of day.stops) {
          if (stop.kind !== 'place' || !Number.isFinite(stop.lat) || !Number.isFinite(stop.lng)) continue;
          const start = parseTimeStart(stop.time);
          if (start === null) continue;
          const diff = Math.abs(start - target);
          if (diff < bestDiff) { best = stop; bestDiff = diff; }
        }
        if (best) return { lat: best.lat, lng: best.lng };
      }
      for (let i = day.stops.length - 1; i >= 0; i -= 1) {
        const stop = day.stops[i];
        if (stop.kind === 'place' && Number.isFinite(stop.lat) && Number.isFinite(stop.lng)) return { lat: stop.lat, lng: stop.lng };
        if (stop.kind === 'flight' && stop.flightTo && Number.isFinite(stop.flightTo.lat)) return { lat: stop.flightTo.lat, lng: stop.flightTo.lng };
      }
    }
    return { lat: 35.2, lng: 113.5 };
  }

  function clearPointPickUi() {
    state.pickingPoint = false;
    document.body.classList.remove('picking-point');
    const help = $('mapHelp');
    if (help && help.dataset && help.dataset.pickOriginal) {
      help.textContent = help.dataset.pickOriginal;
      delete help.dataset.pickOriginal;
    }
  }
  function readStopPointInputs() {
    const latText = $('stopLat').value.trim();
    const lngText = $('stopLng').value.trim();
    if (!latText && !lngText) return null;
    const lat = Number(latText);
    const lng = Number(lngText);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -85 || lat > 85 || lng < -180 || lng > 180) return { invalid: true };
    return { lat, lng };
  }
  function updateStopPointNote() {
    const point = readStopPointInputs();
    if (point && !point.invalid) {
      $('stopLocationNote').textContent = '地图位置（GCJ-02）：' + point.lat.toFixed(4) + ', ' + point.lng.toFixed(4) + '。保存后生效。';
    }
  }
  function beginPointPick() {
    if (!map) return;
    const help = $('mapHelp');
    if (help) {
      if (!help.dataset.pickOriginal) help.dataset.pickOriginal = help.textContent;
      help.textContent = '正在选点：点击地图上要放置的位置（按 Esc 取消）';
    }
    map.closePopup();
    stopDialog.close();
    state.pickingPoint = true;
    document.body.classList.add('picking-point');
    if (window.innerWidth <= 900) document.querySelector('.map-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    showToast('请在地图上点击准确位置；按 Esc 取消。', 'info');
  }

  function fillDateSelect(selected) {
    const sel = $('stopDate');
    sel.innerHTML = state.trip.days.map((day) => '<option value="' + esc(day.id) + '">' + esc(day.label + ' · ' + day.title) + '</option>').join('');
    sel.value = selected;
  }

  function openStopDialog(stopId = null, dayId = null) {
    if (!state.trip) return;
    const info = stopId ? findStop(stopId) : null;
    if (stopId && !info) return;
    if (map) map.closePopup();
    clearPointPickUi();
    const day = info ? info.day : (findDayById(dayId) || (state.filter !== 'all' ? findDayById(state.filter) : state.trip.days[0]));
    const stop = info ? info.stop : null;
    const isFlight = Boolean(stop && stop.kind === 'flight');
    $('stopId').value = stop ? stop.id : '';
    $('stopEditDayId').value = stop ? info.day.id : '';
    fillDateSelect(day.id);
    $('stopTime').value = stop ? stop.time : '';
    $('stopPlace').value = stop ? stop.place : '';
    $('stopNote').value = stop ? stop.note : '';
    $('stopCostNote').value = stop && stop.costNote ? stop.costNote : '';
    $('stopDialogKicker').textContent = info ? '编辑行程' : '新增行程';
    $('stopDialogTitle').textContent = info ? '编辑这一站' : '新增一个站点';
    const typeSel = $('stopType');
    if (isFlight) {
      typeSel.innerHTML = '<option value="flight">航班</option>';
      typeSel.value = 'flight';
      typeSel.disabled = true;
    } else {
      typeSel.disabled = false;
      typeSel.innerHTML = TYPE_ORDER.map((t) => '<option value="' + t + '">' + TYPE_LABEL[t] + '</option>').join('');
      const currentType = stop && TYPE_LABEL[stop.type] && stop.type !== 'flight' ? stop.type : 'sight';
      typeSel.value = currentType;
    }
    const noteEl = $('stopLocationNote');
    const editorEl = $('stopPointEditor');
    if (isFlight) {
      noteEl.textContent = '拖动地图上的 ✈ 标记可整体平移航班弧线；两端的机场文字只是说明，不会移动端点和弧线。';
      editorEl.hidden = true;
      $('stopLat').value = '';
      $('stopLng').value = '';
    } else if (stop) {
      editorEl.hidden = false;
      $('stopLat').value = stop.lat.toFixed(6);
      $('stopLng').value = stop.lng.toFixed(6);
      noteEl.textContent = '已定位（GCJ-02）：' + stop.lat.toFixed(3) + ', ' + stop.lng.toFixed(3) + '。改地点文字不会自动移动；可修改坐标或点「在地图上选点」。';
    } else {
      editorEl.hidden = false;
      $('stopLat').value = '';
      $('stopLng').value = '';
      noteEl.textContent = '新站点默认按时间放在相近站点附近；点「在地图上选点」可精确定位，保存后也能拖动标记。';
    }
    const play = stop && stop.play ? stop.play : null;
    $('playDetails').open = Boolean(play) || (!info && (typeSel.value === 'sight' || typeSel.value === 'food'));
    $('playFun').value = String(play && play.fun ? play.fun : 3);
    $('playEase').value = String(play && play.ease ? play.ease : 3);
    $('playTags').value = play && Array.isArray(play.tags) ? play.tags.join('、') : '';
    $('playBooking').value = play && play.booking ? play.booking : '';
    $('playAccess').value = play && play.access ? play.access : '';
    $('playConflict').value = play && play.conflict ? play.conflict : '';
    $('playVerdict').value = play && play.verdict ? play.verdict : '';
    $('playClear').checked = false;
    $('stopError').hidden = true;
    $('stopError').textContent = '';
    $('stopAddHint').hidden = Boolean(info);
    $('stopSaveBtn').disabled = false;
    $('stopSaveBtn').textContent = '保存';
    $('stopSaveBtn').dataset.busy = '';
    if (!stopDialog.open) stopDialog.showModal();
    window.setTimeout(() => { if (stopDialog.open) $('stopPlace').focus(); }, 20);
  }

  function readPlayFromForm() {
    if ($('playClear').checked) return null;
    const tags = $('playTags').value.split(/[，,、]/).map((s) => s.trim()).filter(Boolean);
    const fun = Math.min(5, Math.max(1, Number($('playFun').value) || 3));
    const ease = Math.min(5, Math.max(1, Number($('playEase').value) || 3));
    const booking = $('playBooking').value.trim();
    const access = $('playAccess').value.trim();
    const conflict = $('playConflict').value.trim();
    const verdict = $('playVerdict').value.trim();
    if (!tags.length && !booking && !access && !conflict && !verdict) return null;
    return { fun, ease, tags, booking, access, conflict, verdict };
  }

  function setButtonBusy(button, busy, busyText, normalText) {
    button.disabled = Boolean(busy);
    button.textContent = busy ? busyText : normalText;
    button.dataset.busy = busy ? '1' : '';
  }

  async function submitStopForm(event) {
    event.preventDefault();
    if (state.saving) return;
    const errorEl = $('stopError');
    const showError = (message) => { errorEl.textContent = message; errorEl.hidden = false; };
    errorEl.hidden = true;
    const stopId = $('stopId').value;
    const info = stopId ? findStop(stopId) : null;
    if (stopId && !info) { showError('这个站点可能已被另一台设备删除，请关闭后重试。'); return; }
    const time = $('stopTime').value.trim();
    const place = $('stopPlace').value.trim();
    const note = $('stopNote').value.trim();
    const costNote = $('stopCostNote').value.trim();
    const targetDayId = $('stopDate').value;
    const targetDay = findDayById(targetDayId);
    if (!time || !place) { showError('请填写时间和地点或路线。'); return; }
    if (!targetDay) { showError('日期无效，请重新选择。'); return; }
    const isFlight = Boolean(info && info.stop.kind === 'flight');
    const type = isFlight ? 'flight' : ($('stopType').value || 'other');
    if (!isFlight && !TYPE_LABEL[type]) { showError('类型无效。'); return; }
    const play = isFlight ? null : readPlayFromForm();
    let chosenPoint = null;
    let usedAutoPoint = false;
    if (!isFlight) {
      const pointInput = readStopPointInputs();
      if (pointInput && pointInput.invalid) { showError('纬度/经度格式无效：纬度填 -85~85，经度填 -180~180。'); return; }
      if (pointInput) chosenPoint = pointInput;
      else if (info) chosenPoint = { lat: info.stop.lat, lng: info.stop.lng };
      else { chosenPoint = fallbackStopPoint(targetDay, time); usedAutoPoint = true; }
    }
    const next = cloneData(state.trip);
    let savedStop;
    let mappedPoint = false;
    if (info) {
      savedStop = { ...info.stop, time, place, note, costNote };
      if (!isFlight) {
        savedStop.type = type;
        if (play) savedStop.play = play; else delete savedStop.play;
        if (chosenPoint && (Math.abs(savedStop.lat - chosenPoint.lat) > 1e-9 || Math.abs(savedStop.lng - chosenPoint.lng) > 1e-9)) mappedPoint = true;
        if (chosenPoint) { savedStop.lat = chosenPoint.lat; savedStop.lng = chosenPoint.lng; }
      }
      if (info.day.id === targetDayId) {
        const target = next.days.find((d) => d.id === targetDayId);
        target.stops[info.index] = savedStop;
      } else {
        const oldDay = next.days.find((d) => d.id === info.day.id);
        oldDay.stops.splice(info.index, 1);
        const target = next.days.find((d) => d.id === targetDayId);
        target.stops.push(savedStop);
      }
    } else {
      const point = chosenPoint || fallbackStopPoint(targetDay, time);
      savedStop = {
        id: newStopId(), time, place, note, kind: 'place', lat: point.lat, lng: point.lng,
        type, costNote, ...(play ? { play } : {}),
      };
      next.days.find((d) => d.id === targetDayId).stops.push(savedStop);
    }
    const newFilter = state.filter !== 'all' && state.filter !== targetDayId ? targetDayId : null;
    const placeChanged = Boolean(info && !isFlight && info.stop.place !== place);
    let successMessage;
    if (info) {
      successMessage = placeChanged && !mappedPoint ? '文字已更新；地图位置仍是旧坐标。如需移动，请点「编辑」后使用「在地图上选点」。' : '修改已保存并同步。';
    } else {
      successMessage = usedAutoPoint ? '站点已新增；位置暂按时间相近站点放置，请点「编辑」→「在地图上选点」或拖动标记调整。' : '站点已新增；已保存你指定的地图位置。';
    }
    setButtonBusy($('stopSaveBtn'), true, '保存中…', '保存');
    const ok = await saveData(next, {
      successMessage,
      selectStopId: savedStop.id,
      filterAfter: newFilter,
      fitAfter: Boolean(newFilter) || !info || mappedPoint,
    });
    setButtonBusy($('stopSaveBtn'), false, '保存中…', '保存');
    if (ok) {
      stopDialog.close();
      // Select the saved card and bring it into view in the list. Do not force
      // a zoom from inside a just-finished save; a later click/tap can do that.
      setSelectedStop(savedStop.id, true);
    }
  }

  function openBudgetDialog(dayId) {
    const day = findDayById(dayId);
    if (!day) return;
    $('budgetDayId').value = day.id;
    $('budgetDialogTitle').textContent = day.short + ' ' + day.weekday + ' · 编辑 2 人基准预算';
    for (const cat of BUDGET_CATS) {
      $('budget' + cat.key.charAt(0).toUpperCase() + cat.key.slice(1) + 'Min').value = day.budget[cat.key].min;
      $('budget' + cat.key.charAt(0).toUpperCase() + cat.key.slice(1) + 'Max').value = day.budget[cat.key].max;
    }
    $('budgetNote').value = day.budgetNote || '';
    $('budgetSplitHint').textContent = '当前选择 ' + clampPeople(day.people) + ' 人分摊；保存后会按所选人数重新计算当日总额。';
    $('budgetError').hidden = true;
    $('budgetError').textContent = '';
    $('budgetSaveBtn').disabled = false;
    $('budgetSaveBtn').textContent = '保存预算';
    if (!budgetDialog.open) budgetDialog.showModal();
  }

  async function submitBudgetForm(event) {
    event.preventDefault();
    if (state.saving) return;
    const dayId = $('budgetDayId').value;
    const day = findDayById(dayId);
    if (!day) return;
    const errorEl = $('budgetError');
    const showError = (message) => { errorEl.textContent = message; errorEl.hidden = false; };
    errorEl.hidden = true;
    const budget = {};
    for (const cat of BUDGET_CATS) {
      const cap = cat.key.charAt(0).toUpperCase() + cat.key.slice(1);
      const min = Number($('budget' + cap + 'Min').value);
      const max = Number($('budget' + cap + 'Max').value);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < 0) { showError('预算请填写不小于 0 的数字。'); return; }
      if (min > max) { showError(cat.label + '的最低价不能高于最高价。'); return; }
      budget[cat.key] = { min: Math.round(min), max: Math.round(max) };
    }
    const next = cloneData(state.trip);
    const nextDay = next.days.find((d) => d.id === dayId);
    rebaseDaySplit(nextDay, nextDay.budget, budget);
    nextDay.budget = budget;
    nextDay.budgetNote = $('budgetNote').value.trim();
    setButtonBusy($('budgetSaveBtn'), true, '保存中…', '保存预算');
    const ok = await saveData(next, { successMessage: '当日预算已更新，合计已重算。' });
    setButtonBusy($('budgetSaveBtn'), false, '保存中…', '保存预算');
    if (ok) budgetDialog.close();
  }

  async function deleteStop(stopId) {
    const info = findStop(stopId);
    if (!info) return;
    if (!window.confirm('确定删除「' + info.stop.place + '」吗？\n只会影响当前共享行程，其他设备会同步更新。')) return;
    const next = cloneData(state.trip);
    const day = next.days.find((d) => d.id === info.day.id);
    day.stops.splice(info.index, 1);
    if (state.selectedStopId === stopId) state.selectedStopId = null;
    const ok = await saveData(next, { successMessage: '已删除「' + info.stop.place + '」。' });
    if (ok) applyMarkerSelection(null);
  }

  async function moveStop(stopId, direction) {
    const info = findStop(stopId);
    if (!info) return;
    const target = info.index + direction;
    if (target < 0 || target >= info.day.stops.length) return;
    const next = cloneData(state.trip);
    const day = next.days.find((d) => d.id === info.day.id);
    const [item] = day.stops.splice(info.index, 1);
    day.stops.splice(target, 0, item);
    await saveData(next, { successMessage: direction < 0 ? '已上移，路线顺序已更新。' : '已下移，路线顺序已更新。', selectStopId: stopId });
  }

  function fireMoveStop(stopId, direction) {
    if (!state.saving) moveStop(stopId, direction);
    else showToast('正在保存，请稍候…', 'info');
  }

  async function handleMarkerDrag(stopId, latlng) {
    const info = findStop(stopId);
    if (!info) return;
    if (state.saving) { showToast('正在保存，请稍后再拖动。', 'info'); renderMap(); return; }
    const next = cloneData(state.trip);
    const target = (() => {
      for (const day of next.days) {
        const idx = day.stops.findIndex((s) => s.id === stopId);
        if (idx !== -1) return { day, idx };
      }
      return null;
    })();
    if (!target) return;
    const stop = target.day.stops[target.idx];
    if (stop.kind === 'flight') {
      const p1 = L.CRS.EPSG3857.latLngToPoint(L.latLng(stop.flightFrom.lat, stop.flightFrom.lng), 0);
      const p2 = L.CRS.EPSG3857.latLngToPoint(L.latLng(stop.flightTo.lat, stop.flightTo.lng), 0);
      const dx = p2.x - p1.x, dy = p2.y - p1.y, len = Math.hypot(dx, dy);
      const nx = -dy / (len || 1), ny = dx / (len || 1);
      const curve = -len * 0.16;
      const cx = (p1.x + p2.x) / 2 + nx * curve;
      const cy = (p1.y + p2.y) / 2 + ny * curve;
      const midPoint = L.CRS.EPSG3857.pointToLatLng(L.point((p1.x + 2 * cx + p2.x) / 4, (p1.y + 2 * cy + p2.y) / 4), 0);
      const dLat = latlng.lat - midPoint.lat;
      const dLng = latlng.lng - midPoint.lng;
      const clampLat = (v) => Math.max(-85, Math.min(85, v));
      stop.flightFrom = { lat: clampLat(stop.flightFrom.lat + dLat), lng: stop.flightFrom.lng + dLng };
      stop.flightTo = { lat: clampLat(stop.flightTo.lat + dLat), lng: stop.flightTo.lng + dLng };
    } else {
      stop.lat = latlng.lat;
      stop.lng = latlng.lng;
    }
    const ok = await saveData(next, { successMessage: stop.kind === 'flight' ? '航班弧线已调整并保存。' : '地图位置已校正并保存。', selectStopId: stopId });
    state.draggingStopId = null;
    if (!ok) renderMap();
  }

  async function handleMarkerGroupDrag(stopIds, latlng) {
    if (state.saving) { showToast('正在保存，请稍后再拖动。', 'info'); renderMap(); return; }
    const ids = new Set(stopIds);
    const next = cloneData(state.trip);
    let moved = 0;
    for (const day of next.days) {
      for (const stop of day.stops) {
        if (!ids.has(stop.id) || stop.kind === 'flight') continue;
        stop.lat = latlng.lat;
        stop.lng = latlng.lng;
        moved += 1;
      }
    }
    if (!moved) { renderMap(); return; }
    const ok = await saveData(next, {
      successMessage: moved > 1 ? '同一地点的 ' + moved + ' 条记录坐标已更新并保存。' : '地图位置已校正并保存。',
      selectStopId: stopIds[0],
    });
    state.draggingStopId = null;
    if (!ok) renderMap();
  }

  async function handleAction(action, trigger) {
    if (state.saving) { showToast('正在保存，请稍候…', 'info'); return; }
    const stopId = trigger.dataset.stopId || '';
    const dayId = trigger.dataset.dayId || '';
    if (action === 'add-stop') openStopDialog(null, dayId || undefined);
    else if (action === 'edit-stop') openStopDialog(stopId);
    else if (action === 'edit-budget') openBudgetDialog(dayId);
    else if (action === 'delete-stop') await deleteStop(stopId);
    else if (action === 'move-up') fireMoveStop(stopId, -1);
    else if (action === 'move-down') fireMoveStop(stopId, 1);
  }

  async function setDayPeople(dayId, value) {
    const day = findDayById(dayId);
    if (!day) return;
    const people = clampPeople(value);
    if (clampPeople(day.people) === people) return;
    if (STATIC_MODE) {
      const next = cloneData(state.trip);
      next.days.find((d) => d.id === dayId).people = people;
      state.trip = next;
      storeStaticPeople(dayId, people);
      renderEverything({ fit: false, preserveScroll: true });
      showToast('已按 ' + people + ' 人重算当天预算（仅本机切换，不同步到其他设备）。', 'info');
      return;
    }
    if (state.saving) {
      showToast('正在保存，请稍候…', 'info');
      renderEverything({ fit: false, preserveScroll: true });
      return;
    }
    const next = cloneData(state.trip);
    next.days.find((d) => d.id === dayId).people = people;
    const ok = await saveData(next, { successMessage: '已按 ' + people + ' 人分摊，重新计算当天预算。' });
    if (!ok) renderEverything({ fit: false, preserveScroll: true });
  }

  function loadCheckSet(storageKey) {
    try {
      const parsed = JSON.parse(window.localStorage.getItem(storageKey) || '[]');
      return new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
      return new Set();
    }
  }
  function saveCheckSet(storageKey, checked) {
    try { window.localStorage.setItem(storageKey, JSON.stringify([...checked])); } catch { /* storage can be disabled */ }
  }
  function checklistModelFor(trip, list) {
    const meta = (trip && trip.meta) || {};
    return list === 'todo' ? (meta.todo || null) : (meta.packing || null);
  }
  function checklistStorageKey(list) { return list === 'todo' ? TODO_KEY : PACKING_KEY; }
  function loadChecklistChecked(list) { return loadCheckSet(checklistStorageKey(list)); }
  function checklistItemKey(catId, itemId) { return catId + ':' + itemId; }
  function findChecklistItem(model, catId, itemId) {
    if (!model || !Array.isArray(model.categories)) return null;
    const catIndex = model.categories.findIndex((cat) => String(cat.id) === String(catId));
    if (catIndex === -1) return null;
    const cat = model.categories[catIndex];
    if (!Array.isArray(cat.items)) return null;
    const itemIndex = cat.items.findIndex((item) => String(item && item.id != null ? item.id : '') === String(itemId));
    if (itemIndex === -1) return null;
    return { catIndex, itemIndex, cat, item: cat.items[itemIndex] };
  }
  function newChecklistItemId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return 'item-' + window.crypto.randomUUID();
    return 'item-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }
  function updateChecklistProgress(list, model) {
    const progress = $(list === 'todo' ? 'todoProgress' : 'packingProgress');
    if (!progress || !model || !Array.isArray(model.categories)) return;
    const checked = loadChecklistChecked(list);
    let total = 0, done = 0;
    for (const cat of model.categories) {
      for (const item of (Array.isArray(cat.items) ? cat.items : [])) {
        total += 1;
        if (checked.has(checklistItemKey(String(cat.id), String(item && item.id != null ? item.id : '')))) done += 1;
      }
    }
    progress.textContent = (list === 'todo' ? '已确认 ' : '已准备 ') + done + ' / ' + total;
  }
  function checklistSectionsHtml(list, pack) {
    const checked = loadChecklistChecked(list);
    return pack.categories.map((cat) => {
      const catId = String(cat.id || 'cat');
      const items = Array.isArray(cat.items) ? cat.items : [];
      const rows = items.map((item, i) => {
        const id = String(item && item.id != null ? item.id : i);
        const text = typeof item === 'string' ? item : (item && item.text) || '';
        const key = checklistItemKey(catId, id);
        const editing = checklistEditing && checklistEditing.list === list && checklistEditing.catId === catId && checklistEditing.itemId === id;
        if (!STATIC_MODE && editing) {
          return '<div class="checklist-row editing">' +
            '<input class="checklist-edit-input" type="text" maxlength="240" value="' + esc(text) + '" aria-label="修改内容">' +
            '<span class="checklist-ops">' +
              '<button type="button" class="check-op primary" data-checklist-action="save-edit" data-list="' + list + '">保存</button>' +
              '<button type="button" class="check-op" data-checklist-action="cancel-edit" data-list="' + list + '">取消</button>' +
            '</span>' +
          '</div>';
        }
        return '<div class="checklist-row">' +
          '<label class="packing-item"><input type="checkbox" data-check-id="' + esc(key) + '" data-check-list="' + list + '"' + (checked.has(key) ? ' checked' : '') + '><span>' + esc(text) + '</span></label>' +
          (STATIC_MODE ? '' : '<span class="checklist-ops">' +
            '<button type="button" class="check-op" data-checklist-action="edit" data-list="' + list + '" data-cat-id="' + esc(catId) + '" data-item-id="' + esc(id) + '" title="修改文字" aria-label="修改这一项">改</button>' +
            '<button type="button" class="check-op danger" data-checklist-action="delete" data-list="' + list + '" data-cat-id="' + esc(catId) + '" data-item-id="' + esc(id) + '" title="删除这一项" aria-label="删除这一项">删</button>' +
          '</span>') +
        '</div>';
      }).join('');
      return '<section class="packing-section">' +
        '<h3>' + esc(cat.title || '') + '</h3>' +
        '<div class="packing-items">' + rows + '</div>' +
        (STATIC_MODE ? '' : '<form class="checklist-add" data-checklist-add="' + list + '" data-cat-id="' + esc(catId) + '">' +
          '<input type="text" maxlength="240" placeholder="添加到「' + esc(cat.title || '') + '」…" aria-label="添加一项">' +
          '<button type="submit" class="check-op primary" aria-label="添加到' + esc(cat.title || '') + '">＋</button>' +
        '</form>') +
        '</section>';
    }).join('');
  }
  function renderChecklistBody(list) {
    const body = $(list === 'todo' ? 'todoBody' : 'packingBody');
    if (!body) return;
    const meta = state.trip.meta || {};
    const pack = checklistModelFor(state.trip, list);
    if (!pack || !Array.isArray(pack.categories)) {
      body.innerHTML = '<p class="form-hint">' + (list === 'todo' ? '这份行程还没有注意事项清单。' : '这份行程还没有携带清单。') + '</p>';
      return;
    }
    const notes = Array.isArray(pack.notes) ? pack.notes : [];
    const intro = STATIC_MODE && list === 'todo'
      ? '可勾选的出发前注意事项：门票、预约、交通和天气。勾选只保存在当前浏览器。'
      : (pack.intro || '');
    body.innerHTML =
      '<p class="guide-intro">' + esc(intro) + '</p>' +
      '<div class="guide-progress"><strong id="' + (list === 'todo' ? 'todoProgress' : 'packingProgress') + '"></strong><span>' + (STATIC_MODE ? '勾选只保存在当前浏览器' : '勾选只保存在当前浏览器 · 「改 / 删」和底部输入框可编辑') + '</span></div>' +
      '<div class="packing-grid">' + checklistSectionsHtml(list, pack) + '</div>' +
      (notes.length ? '<div class="guide-notes"><h3>打包提醒</h3><ul>' + notes.map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul></div>' : '') +
      '<p class="guide-date">整理于 ' + esc(meta.guidesDate || meta.verified || '') + ' · ' + (STATIC_MODE ? '只读展示 · 勾选保存在本机' : '勾选保存在本机，文字修改会同步到共享行程') + '</p>';
    updateChecklistProgress(list, pack);
  }
  function openPacking() {
    checklistEditing = null;
    renderChecklistBody('packing');
    if (!packingDialog.open) packingDialog.showModal();
  }
  function openGifts() {
    const meta = state.trip.meta || {};
    const gifts = meta.gifts;
    if (!gifts || !Array.isArray(gifts.groups)) {
      $('giftsBody').innerHTML = '<p class="form-hint">这份行程还没有特产礼品推荐。</p>';
      if (!giftsDialog.open) giftsDialog.showModal();
      return;
    }
    const groups = gifts.groups.map((g, idx) => {
      const items = Array.isArray(g.items) ? g.items : [];
      return '<section class="gift-section gift-' + (idx + 1) + '">' +
        '<div class="gift-head"><h3>' + esc(g.name || '') + '</h3>' + (g.when ? '<span class="gift-when">' + esc(g.when) + '</span>' : '') + '</div>' +
        '<div class="gift-list">' + items.map((it) =>
          '<article class="gift-item">' +
            '<div class="gift-name">' + esc(it.name || '') + '</div>' +
            (it.desc ? '<p class="gift-desc">' + esc(it.desc) + '</p>' : '') +
            '<div class="gift-meta">' + (it.where ? '<span>买点：' + esc(it.where) + '</span>' : '') + (it.price ? '<span class="gift-price">' + esc(it.price) + '</span>' : '') + '</div>' +
            (it.tip ? '<p class="gift-tip">' + esc(it.tip) + '</p>' : '') +
          '</article>'
        ).join('') + '</div>' +
        '</section>';
    }).join('');
    const combos = Array.isArray(gifts.combos) ? gifts.combos : [];
    const tips = Array.isArray(gifts.tips) ? gifts.tips : [];
    $('giftsBody').innerHTML =
      '<p class="guide-intro">' + esc(gifts.intro || '') + '</p>' +
      groups +
      (combos.length ? '<section class="gift-combos-section"><h3>送礼搭配速查</h3><div class="gift-combos">' + combos.map((c) => '<div class="gift-combo"><b>' + esc(c.title || '') + '</b><span>' + esc(c.text || '') + '</span></div>').join('') + '</div></section>' : '') +
      (tips.length ? '<div class="guide-notes"><h3>购买与避坑提醒</h3><ul>' + tips.map((t) => '<li>' + esc(t) + '</li>').join('') + '</ul></div>' : '') +
      '<p class="guide-date">整理于 ' + esc(meta.guidesDate || '') + ' · 价格为参考区间，礼赠另算未计入旅行预算</p>';
    if (!giftsDialog.open) giftsDialog.showModal();
  }

  async function saveChecklistEdit(list) {
    if (!checklistEditing) return;
    const input = document.querySelector('.checklist-edit-input');
    const text = input ? input.value.trim() : '';
    if (!text) { showToast('内容不能为空。', 'info'); return; }
    if (state.saving) { showToast('正在保存，请稍候…', 'info'); return; }
    const next = cloneData(state.trip);
    const model = checklistModelFor(next, list);
    const found = findChecklistItem(model, checklistEditing.catId, checklistEditing.itemId);
    if (!found) { checklistEditing = null; renderChecklistBody(list); return; }
    if (found.item.text === text) { checklistEditing = null; renderChecklistBody(list); return; }
    found.item.text = text;
    const ok = await saveData(next, { successMessage: '已修改清单内容，并同步到所有设备。' });
    if (ok) checklistEditing = null;
    renderChecklistBody(list);
  }

  async function addChecklistItem(list, catId, text) {
    if (state.saving) { showToast('正在保存，请稍候…', 'info'); return; }
    const next = cloneData(state.trip);
    const model = checklistModelFor(next, list);
    if (!model || !Array.isArray(model.categories)) return;
    const cat = model.categories.find((c) => String(c.id) === String(catId));
    if (!cat) return;
    if (!Array.isArray(cat.items)) cat.items = [];
    cat.items.push({ id: newChecklistItemId(), text });
    const ok = await saveData(next, { successMessage: '已添加一项，并同步到所有设备。' });
    if (ok) checklistEditing = null;
    renderChecklistBody(list);
  }

  async function deleteChecklistItem(list, catId, itemId) {
    if (state.saving) { showToast('正在保存，请稍候…', 'info'); return; }
    const model = checklistModelFor(state.trip, list);
    const found = findChecklistItem(model, catId, itemId);
    if (!found) return;
    const itemText = found.item.text;
    if (!window.confirm('确定删除「' + itemText.slice(0, 36) + '」吗？')) return;
    const next = cloneData(state.trip);
    const nextModel = checklistModelFor(next, list);
    const nextCat = nextModel.categories.find((c) => String(c.id) === String(catId));
    nextCat.items.splice(found.itemIndex, 1);
    const checked = loadChecklistChecked(list);
    if (checked.delete(checklistItemKey(catId, itemId))) saveCheckSet(checklistStorageKey(list), checked);
    const ok = await saveData(next, { successMessage: '已删除一项。' });
    if (ok) checklistEditing = null;
    renderChecklistBody(list);
  }

  async function handleChecklistClick(event) {
    const btn = event.target && event.target.closest && event.target.closest('[data-checklist-action]');
    if (!btn) return;
    event.preventDefault();
    const list = btn.dataset.list === 'todo' ? 'todo' : 'packing';
    const action = btn.dataset.checklistAction;
    if (state.saving) { showToast('正在保存，请稍候…', 'info'); return; }
    if (action === 'edit') {
      checklistEditing = { list, catId: btn.dataset.catId, itemId: btn.dataset.itemId };
      renderChecklistBody(list);
      window.setTimeout(() => {
        const input = document.querySelector('.checklist-edit-input');
        if (input) { input.focus(); input.select(); }
      }, 0);
    } else if (action === 'cancel-edit') {
      checklistEditing = null;
      renderChecklistBody(list);
    } else if (action === 'save-edit') {
      await saveChecklistEdit(list);
    } else if (action === 'delete') {
      await deleteChecklistItem(list, btn.dataset.catId, btn.dataset.itemId);
    }
  }

  async function handleChecklistSubmit(event) {
    const form = event.target && event.target.closest && event.target.closest('form[data-checklist-add]');
    if (!form) return;
    event.preventDefault();
    const input = form.querySelector('input[type="text"]');
    const text = input ? input.value.trim() : '';
    if (!text) { if (input) input.focus(); return; }
    await addChecklistItem(form.dataset.checklistAdd === 'todo' ? 'todo' : 'packing', form.dataset.catId, text);
  }

  function handleChecklistChange(event) {
    const box = event.target && event.target.closest && event.target.closest('input[data-check-id]');
    if (!box) return;
    const list = box.dataset.checkList === 'todo' ? 'todo' : 'packing';
    const checked = loadChecklistChecked(list);
    if (box.checked) checked.add(box.dataset.checkId); else checked.delete(box.dataset.checkId);
    saveCheckSet(checklistStorageKey(list), checked);
    updateChecklistProgress(list, checklistModelFor(state.trip, list));
  }

  function openMemo() {
    checklistEditing = null;
    const meta = state.trip.meta || {};
    const sources = Array.isArray(meta.sources) ? meta.sources.filter((s) => Array.isArray(s) && s.length >= 2) : [];
    $('memoBody').innerHTML =
      '<div id="todoBody"></div>' +
      '<section class="memo-section"><h3>天气趋势</h3><div class="memo-weather">' + esc(meta.weather || '') + '</div></section>' +
      '<section class="memo-section"><h3>预算口径与可玩性</h3><p>' + esc(meta.budgetBasis || '') + '</p><p>' + esc(meta.playBasis || '') + '</p></section>' +
      '<section class="memo-section"><h3>信息来源</h3><div class="memo-sources">' + sources.map((s) => '<a href="' + esc(s[1]) + '" target="_blank" rel="noreferrer noopener">' + esc(s[0]) + ' ↗</a>').join('') + '</div></section>' +
      '<p class="form-hint">信息核验 ' + esc(meta.verified || '') + '；票务、开放时间与价格可能调整，出发前以官方公告为准。</p>';
    if (!memoDialog.open) memoDialog.showModal();
    renderChecklistBody('todo');
  }

  function exportTrip() {
    const payload = { format: 'travel-map-backup-v1', exportedAt: new Date().toISOString(), data: state.trip };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'travel-plan-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast('已导出当前行程与预算（JSON 备份）。', 'success');
  }

  async function importTripFile(file) {
    if (!file) return;
    if (state.saving) { showToast('正在保存，请稍候…', 'info'); return; }
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (err) {
      showToast('导入失败：文件不是合法 JSON。', 'error');
      return;
    }
    const data = parsed && parsed.data ? parsed.data : parsed;
    if (!data || !data.meta || !Array.isArray(data.days) || !data.days.length) {
      showToast('导入失败：这不是有效的旅行地图备份。', 'error');
      return;
    }
    if (!window.confirm('导入会用文件里的行程和预算覆盖当前共享数据（所有设备都会看到），继续吗？')) return;
    const ok = await saveData(data, { successMessage: '已导入并覆盖共享行程；所有设备已同步。', filterAfter: 'all', fitAfter: true });
    if (ok) {
      state.selectedStopId = null;
      renderEverything({ fit: true, preserveScroll: false });
    }
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  function bindEvents() {
    dayTabs.addEventListener('click', (event) => {
      const btn = event.target.closest('.day-tab');
      if (!btn) return;
      switchFilter(btn.dataset.filter);
    });

    sidePanel.addEventListener('click', (event) => {
      const actionEl = event.target.closest('[data-action]');
      if (actionEl && sidePanel.contains(actionEl)) {
        if (actionEl.dataset.action !== 'focus-stop') { event.preventDefault(); event.stopPropagation(); }
        if (actionEl.dataset.action === 'focus-stop') { focusStopOnMap(actionEl.dataset.stopId, { scrollMap: false }); return; }
        handleAction(actionEl.dataset.action, actionEl);
        return;
      }
      const card = event.target.closest('.stop-card');
      if (card && sidePanel.contains(card)) {
        setSelectedStop(card.dataset.stopId, true);
        focusStopOnMap(card.dataset.stopId, { scrollMap: window.innerWidth <= 900 });
      }
    });

    sidePanel.addEventListener('change', (event) => {
      const select = event.target.closest('.split-select');
      if (!select) return;
      setDayPeople(select.dataset.splitDay, select.value);
    });

    document.addEventListener('click', (event) => {
      const popupEdit = event.target.closest && event.target.closest('[data-popup-edit-stop]');
      if (popupEdit) {
        if (map) map.closePopup();
        openStopDialog(popupEdit.dataset.popupEditStop);
      }
      const close = event.target.closest && event.target.closest('[data-close-dialog]');
      if (close) {
        const dlg = close.closest('dialog');
        if (dlg) dlg.close();
      }
    });

    for (const dlg of [stopDialog, budgetDialog, memoDialog, packingDialog, giftsDialog]) {
      dlg.addEventListener('close', () => { maybeApplyRemote(); });
    }

    $('stopForm').addEventListener('submit', submitStopForm);
    $('budgetForm').addEventListener('submit', submitBudgetForm);
    $('stopPickOnMap').addEventListener('click', beginPointPick);
    $('stopLat').addEventListener('input', updateStopPointNote);
    $('stopLng').addEventListener('input', updateStopPointNote);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.pickingPoint) return;
      event.preventDefault();
      clearPointPickUi();
      updateStopPointNote();
      if (!stopDialog.open) stopDialog.showModal();
      showToast('已取消地图选点。', 'info');
    });
    if (map) {
      map.on('click', (event) => {
        if (!state.pickingPoint) return;
        clearPointPickUi();
        $('stopLat').value = event.latlng.lat.toFixed(6);
        $('stopLng').value = event.latlng.lng.toFixed(6);
        updateStopPointNote();
        if (!stopDialog.open) stopDialog.showModal();
        showToast('地图位置已选好；确认其他内容后点「保存」。', 'success');
      });
    }
    $('btnMemo').addEventListener('click', openMemo);
    $('btnPacking').addEventListener('click', openPacking);
    $('btnGifts').addEventListener('click', openGifts);
    const resetChecklist = (list) => {
      saveCheckSet(checklistStorageKey(list), new Set());
      checklistEditing = null;
      renderChecklistBody(list);
      showToast(list === 'todo' ? '已清空注意事项的勾选。' : '已清空携带清单的勾选。', 'info');
    };
    $('packingReset').addEventListener('click', () => resetChecklist('packing'));
    $('todoReset').addEventListener('click', () => resetChecklist('todo'));
    for (const root of [$('packingBody'), $('memoBody')]) {
      root.addEventListener('click', handleChecklistClick);
      root.addEventListener('submit', handleChecklistSubmit);
      root.addEventListener('change', handleChecklistChange);
    }
    if (!STATIC_MODE) {
      $('btnExport').addEventListener('click', exportTrip);
      $('btnImport').addEventListener('click', () => $('importFile').click());
      $('importFile').addEventListener('change', async (event) => {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        await importTripFile(file);
      });
    }
    $('mapRetry').addEventListener('click', () => { showMapAlert('', false); addTileLayer(); });
    syncIndicator.addEventListener('click', () => { if (!state.saving) refreshFromServer({ notify: true }); });
    window.addEventListener('online', () => { if (!state.saving) refreshFromServer({ notify: false }); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.saving && !isDialogOpen()) refreshFromServer({ notify: false }); });

    if (!STATIC_MODE) {
      window.setInterval(() => {
        if (document.hidden || state.saving || state.dragging || isDialogOpen()) return;
        refreshFromServer({ notify: false });
      }, 15000);
    }

    // On mobile, tapping a marker should bring the detail card into view; keep
    // the map context by not scrolling automatically. Closing a dialog lets a
    // pending remote update apply.
  }

  async function boot() {
    initMap();
    bindEvents();
    setSync('loading');
    if (STATIC_MODE) syncIndicator.style.cursor = 'default';
    else connectSSE();
    await loadInitial();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
