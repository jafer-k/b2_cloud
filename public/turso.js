(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) {
        continue;
      }
      if (k === 'class') {
        node.className = v;
      } else if (k === 'text') {
        node.textContent = v;
      } else if (k === 'style') {
        node.style.cssText = v;
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children) {
      if (c == null) {
        continue;
      }
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  function toast(message, type = '') {
    const node = $('#toast');
    if (!node) {
      return;
    }
    node.textContent = message;
    node.dataset.type = type;
    node.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('is-visible'), 1800);
  }

  function setStatus(name, text) {
    const node = $('#status');
    if (!node) {
      return;
    }
    node.dataset.state = name;
    const t = $('#statusText');
    if (t) {
      t.textContent = text;
    }
  }

  function setFooter(left, right) {
    if (left != null) {
      const n = $('#footLeft');
      if (n) {
        n.textContent = left;
      }
    }
    if (right != null) {
      const n = $('#footRight');
      if (n) {
        n.textContent = right;
      }
    }
  }

  function formatDate(value) {
    if (value === null || value === undefined || value === '') {
      return value;
    }
    let ms;
    if (value instanceof Date) {
      ms = value.getTime();
    } else if (typeof value === 'number') {
      ms = value < 1e12 ? value * 1000 : value;
    } else if (typeof value === 'string') {
      const n = Number(value);
      if (Number.isFinite(n) && value.trim() !== '') {
        ms = n < 1e12 ? n * 1000 : n;
      } else {
        ms = Date.parse(value);
      }
    } else {
      return value;
    }
    if (!Number.isFinite(ms)) {
      return value;
    }
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) {
      return value;
    }
    return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')}, ${d.getUTCFullYear()}`;
  }

  function formatBytes(value, { decimals = 1, base = 1024 } = {}) {
    if (value === null || value === undefined || value === '') {
      return value;
    }
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) {
      return value;
    }
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(n);
    if (abs < base) {
      return `${sign}${Math.round(abs)} B`;
    }
    const units = base === 1024
      ? ['KiB', 'MiB', 'GiB', 'TiB']
      : ['KB', 'MB', 'GB', 'TB'];
    let v = abs / base;
    let i = 0;
    while (v >= base && i < units.length - 1) {
      v /= base;
      i++;
    }
    const fixed = v.toFixed(decimals);
    const trimmed = fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
    return `${sign}${trimmed} ${units[i]}`;
  }

  function formatCount(value, decimals = 1) {
    if (value === null || value === undefined || value === '') {
      return value;
    }
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) {
      return value;
    }
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(n);
    const trim = (s) => s.endsWith('.0') ? s.slice(0, -2) : s;
    if (abs < 1000) {
      return `${sign}${Math.round(abs)}`;
    }
    const units = [
      { size: 1e12, suffix: 'T' },
      { size: 1e9, suffix: 'B' },
      { size: 1e6, suffix: 'M' },
      { size: 1e3, suffix: 'K' },
    ];
    let i = units.findIndex(u => abs >= u.size);
    let scaled = abs / units[i].size;
    if (Number(scaled.toFixed(decimals)) >= 1000 && i > 0) {
      i -= 1;
      scaled = abs / units[i].size;
    }
    return `${sign}${trim(scaled.toFixed(decimals))}${units[i].suffix}`;
  }

  function formatterForColumn(col) {
    if (!col) {
      return null;
    }
    const explicit = CELL_FORMATTERS[col];
    if (explicit) {
      return explicit;
    }
    if (col.endsWith('_at') || col.endsWith('_date') || col.startsWith('date_') || col.endsWith('_time') || col.endsWith('_timestamp')) {
      return formatDate;
    }
    if (col.endsWith('_size') || col.endsWith('_bytes')) {
      return formatBytes;
    }
    if (col.endsWith('_count') || col.endsWith('_likes') || col === 'likes' || col === 'views' || col === 'downloads') {
      return formatCount;
    }
    return null;
  }

  const API_BASE = 'https://b2cloud-ten.vercel.app/api/drizzle';
  const TURSO_KEY_STORAGE = 'drizzle_api_key';

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const LIMIT_OPTIONS = [
    { value: 100, label: '100' },
    { value: 500, label: '500' },
    { value: 1000, label: '1,000' },
    { value: 5000, label: '5,000' },
    { value: -1, label: 'All' },
  ];

  const CELL_FORMATTERS = {
    created_at: formatDate,
    date_posted: formatDate,
    video_date: formatDate,
    image_date: formatDate,
    audited_at: formatDate,
    file_size: (v) => formatBytes(v, { base: 1000 }),
    likes: formatCount,
  };
  
  const state = {
  tables: [],
  views: [],
  activeTable: null,
  activeView: null,
  limits: { tables: 1000, views: 1000 },
  loaded: { tables: false, views: false, schema: false },
  pendingDownload: null,
};

  const turso = {
    apiKey: '',
    state: 'disconnected',
    error: '',
  };

  let activeDropdown = null;
  let pendingAutoLoad = false;
  let toastTimer;
  let modalText = '';

  function setTursoState(nextState, error = '') {
    turso.state = nextState;
    turso.error = error;

    const bodyClass = nextState === 'connected'
      ? 'connected'
      : nextState === 'connecting'
        ? 'connecting'
        : 'disconnected';

    document.body.classList.remove('disconnected', 'connecting', 'connected');
    document.body.classList.add(bodyClass);

    const btn = $('#btnTurso');
    if (btn) {
      btn.dataset.state = nextState;
      btn.title =
        nextState === 'connected'
          ? 'Connected to Turso · click to manage'
          : nextState === 'connecting'
            ? 'Connecting…'
            : nextState === 'error'
              ? 'Connection error · click to retry'
              : 'Connect to Turso';
    }
  }

  function maskKey(key) {
    if (!key) {
      return '—';
    }
    if (key.length <= 8) {
      return '••••••••';
    }
    return key.slice(0, 4) + '••••' + key.slice(-4);
  }

  function showTursoError(msg) {
    const node = $('#tursoError');
    if (!node) {
      return;
    }
    node.textContent = msg || 'Connection failed';
    node.hidden = false;
  }

  function hideTursoError() {
    const node = $('#tursoError');
    if (!node) {
      return;
    }
    node.textContent = '';
    node.hidden = true;
  }

  function setTursoBusy(busy) {
    const form = $('#tursoForm');
    if (form) {
      form.classList.toggle('is-busy', busy);
    }
    const key = $('#tursoKey');
    if (key) {
      key.disabled = busy;
    }
    const rev = $('#tursoReveal');
    if (rev) {
      rev.disabled = busy;
    }
    const con = $('#tursoConnect');
    if (con) {
      con.disabled = busy;
    }
    const dis = $('#tursoDisconnect');
    if (dis) {
      dis.disabled = busy;
    }
    const spn = $('#tursoSpinner');
    if (spn) {
      spn.hidden = !busy;
    }
    const txt = $('#tursoConnectText');
    if (txt) {
      txt.textContent = busy ? 'Connecting…' : 'Connect';
    }
  }

  async function tursoVerify(key) {
    const r = await fetch(`${API_BASE}?action=tables&counts=0`, {
      headers: { 'X-API-Key': key },
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${r.status}`);
    }
    return r.json();
  }

  const api = {
    async get(action, params = {}) {
      const qs = new URLSearchParams({ action, ...params }).toString();
      const r = await fetch(`${API_BASE}?${qs}`, {
        headers: { 'X-API-Key': turso.apiKey },
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${r.status}`);
      }
      return r.json();
    },
    async post(payload) {
      const r = await fetch(API_BASE, {
        method: 'POST',
        headers: {
          'X-API-Key': turso.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${r.status}`);
      }
      return r.json();
    },
    async tables(opts = {}) {
      const d = await this.get('tables', opts);
      return (d.tables || []).map(x => ({ name: x.name, count: x.rowCount ?? 0 }));
    },
    async views(opts = {}) {
      const d = await this.get('views', opts);
      return (d.views || []).map(x => ({ name: x.name, count: x.rowCount ?? 0 }));
    },
    async rows(name, limit, offset = 0) {
      const d = await this.get('rows', { name, limit, offset });
      const cols = d.columns || [];
      const rows = (d.rows || []).map(r => cols.map(c => r[c]));
      return { ...d, rows };
    },
    async columns(name) {
      const d = await this.get('columns', { name });
      return d.columns || [];
    },
    async ddl() {
      return this.get('ddl');
    },
    async query(sql, params = []) {
      const d = await this.post({ action: 'query', sql, params });
      const cols = d.columns || [];
      const rows = (d.rows || []).map(r => cols.map(c => r[c]));
      return { ...d, rows };
    },
  };

  function renderCell(td, v) {
    const fmt = formatterForColumn(td.dataset.col);
    if (fmt && v !== null && v !== undefined) {
      v = fmt(v);
    }

    if (v === null || v === undefined) {
      td.classList.add('cell--null');
      td.textContent = 'NULL';
      return;
    }
    if (typeof v === 'number') {
      td.classList.add('cell--num');
      td.textContent = String(v);
      return;
    }
    if (typeof v === 'boolean') {
      td.classList.add('cell--bool');
      td.textContent = v ? 'true' : 'false';
      return;
    }

    const str = String(v);
    if (str === '') {
      td.classList.add('cell--empty');
      td.textContent = '""';
      return;
    }

    const t = str.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try {
        JSON.parse(t);
        td.classList.add('cell--json');
      } catch {}
    }

    const span = el('span', { class: 'cell-text' });
    const MAX = 500;
    span.textContent = str.length > MAX ? str.slice(0, MAX) + '…' : str;
    td.appendChild(span);
    td.title = str;
  }

  function buildGridTable(sourceName, columns, rows, types, onRowClick, onCellClick) {
    const table = el('table', { class: 'grid' });
    const thead = el('thead');
    const headRow = el('tr');
    headRow.appendChild(el('th', { text: '#' }));

    for (const col of columns) {
      const th = el('th');
      th.dataset.col = col;
      th.appendChild(el('span', { text: col }));
      if (types[col]) {
        th.appendChild(el('span', { class: 'col-type', text: types[col] }));
      }
      headRow.appendChild(th);
    }

    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    const frag = document.createDocumentFragment();

    rows.forEach((row, i) => {
      const tr = el('tr');
      const idx = el('td', { text: String(i + 1) });
      idx.addEventListener('click', () => onRowClick(sourceName, columns, row, i + 1));
      tr.appendChild(idx);

      for (let c = 0; c < columns.length; c++) {
        const td = el('td');
        td.dataset.col = columns[c];
        renderCell(td, row[c]);
        td.addEventListener('click', () => onCellClick(`${sourceName}.${columns[c]}`, row[c], i + 1));
        tr.appendChild(td);
      }

      frag.appendChild(tr);
    });

    tbody.appendChild(frag);
    table.appendChild(tbody);
    return table;
  }

  function paintGrid({ barEl, gridEl, sourceName, columns, rows, types, limitControl }) {
    if (activeDropdown) {
      activeDropdown.close();
      activeDropdown = null;
    }

    barEl.innerHTML = '';
    barEl.append(
      el('strong', { text: sourceName }),
      el('span', { text: `${rows.length} row${rows.length === 1 ? '' : 's'} · ${columns.length} col${columns.length === 1 ? '' : 's'}` }),
      el('span', { class: 'grow' })
    );

    if (limitControl) {
      barEl.appendChild(limitControl.el);
    }

    gridEl.innerHTML = '';
    if (!rows.length) {
      gridEl.appendChild(el('div', { class: 'grid-empty', text: 'No rows.' }));
      return;
    }

    gridEl.appendChild(buildGridTable(
      sourceName, columns, rows, types,
      openRowModal,
      (label, v, idx) => openValueModal(`${label} · row ${idx}`, v)
    ));
  }

  function caretSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'dropdown__caret');
    svg.setAttribute('viewBox', '0 0 10 10');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M2.5 4l2.5 2.5 2.5-2.5');
    svg.appendChild(p);
    return svg;
  }
  
  function createDropdown({ value, options, onChange, label }) {
  const root = el('div', { class: 'dropdown' });
  const trigger = el('button', {
    class: 'dropdown__trigger',
    type: 'button',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
  });
  
  if (label) {
    trigger.appendChild(el('span', { class: 'dropdown__label', text: label }));
  }
  
  const valueEl = el('span', { class: 'dropdown__value' });
  trigger.appendChild(valueEl);
  trigger.appendChild(caretSvg());
  root.appendChild(trigger);
  
  let current = value;
  let menu = null;
  let highlighted = -1;
  
  const dd = { el: root, getValue: () => current, setValue, close };
  
  function renderValue() {
  const opt = options.find(o => o.value === current);
  valueEl.textContent = opt ? opt.label : (current == null ? '(select)' : String(current));
  
  let iconEl = trigger.querySelector('.dropdown__icon');
  if (opt && opt.icon) {
    if (!iconEl) {
      iconEl = el('i', { class: 'dropdown__icon', 'aria-hidden': 'true' });
      trigger.insertBefore(iconEl, valueEl);
    }
    iconEl.className = 'dropdown__icon ' + opt.icon;
  } else if (iconEl) {
    iconEl.remove();
  }
  
  let subEl = trigger.querySelector('.dropdown__sub');
  if (opt && opt.sub != null) {
    if (!subEl) {
      subEl = el('span', { class: 'dropdown__sub' });
      trigger.insertBefore(subEl, trigger.querySelector('.dropdown__caret'));
    }
    subEl.textContent = opt.sub;
  } else if (subEl) {
    subEl.remove();
  }
}
  
  function close() {
    if (!menu) {
      return;
    }
    menu.remove();
    menu = null;
    highlighted = -1;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onDocDown, true);
    document.removeEventListener('keydown', onDocKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', close);
    if (activeDropdown === dd) {
      activeDropdown = null;
    }
  }
  
  function onDocDown(e) {
    if (!menu) {
      return;
    }
    if (menu.contains(e.target) || trigger.contains(e.target)) {
      return;
    }
    close();
  }
  
  function onDocKey(e) {
    if (!menu) {
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      trigger.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      highlighted = Math.min(highlighted + 1, options.length - 1);
      highlight();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      highlighted = Math.max(highlighted - 1, 0);
      highlight();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (highlighted >= 0) {
        select(options[highlighted].value);
      }
      close();
      trigger.focus();
    }
  }
  
  function onScroll(e) {
    if (menu && menu.contains(e.target)) {
      return;
    }
    close();
  }
  
  function highlight() {
    if (!menu) {
      return;
    }
    Array.from(menu.children).forEach((li, i) => li.classList.toggle('is-highlighted', i === highlighted));
    if (menu.children[highlighted]) {
      menu.children[highlighted].scrollIntoView({ block: 'nearest' });
    }
  }
  
  function select(v) {
    if (v === current) {
      return;
    }
    current = v;
    renderValue();
    if (onChange) {
      onChange(v);
    }
  }
  
  function setValue(v) {
    current = v;
    renderValue();
  }
  
  function position() {
    const r = trigger.getBoundingClientRect();
    const mh = menu.offsetHeight;
    const spaceBelow = window.innerHeight - r.bottom - 8;
    const spaceAbove = r.top - 8;
    const top = (spaceBelow >= mh || spaceBelow >= spaceAbove) ?
      r.bottom + 3 :
      Math.max(8, r.top - mh - 3);
    const mw = menu.offsetWidth;
    let left = r.left;
    if (left + mw > window.innerWidth - 8) {
      left = window.innerWidth - mw - 8;
    }
    if (left < 8) {
      left = 8;
    }
    menu.style.top = top + 'px';
    menu.style.left = left + 'px';
  }
  
  function open() {
    if (menu) {
      return;
    }
    menu = el('ul', { class: 'dropdown__menu', role: 'listbox', 'aria-label': label || 'Options' });
    
    options.forEach((opt, i) => {
  const li = el('li', {
    class: 'dropdown__item',
    role: 'option',
    'aria-selected': String(opt.value === current),
  });
  
  if (opt.icon) {
    li.appendChild(el('i', { class: 'dropdown__icon ' + opt.icon, 'aria-hidden': 'true' }));
  }
  
  li.appendChild(el('span', { text: opt.label }));
  
  if (opt.sub) {
    li.appendChild(el('span', { class: 'dropdown__item-sub', text: opt.sub }));
  }
  
  li.addEventListener('click', () => {
    select(opt.value);
    close();
    trigger.focus();
  });
  li.addEventListener('mouseenter', () => {
    highlighted = i;
    highlight();
  });
  menu.appendChild(li);
});
    document.body.appendChild(menu);
    position();
    
    trigger.setAttribute('aria-expanded', 'true');
    highlighted = options.findIndex(o => o.value === current);
    highlight();
    
    document.addEventListener('mousedown', onDocDown, true);
    document.addEventListener('keydown', onDocKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    activeDropdown = dd;
  }
  
  trigger.addEventListener('click', () => menu ? close() : open());
  trigger.addEventListener('keydown', (e) => {
    if (!menu && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      open();
    }
  });
  
  renderValue();
  return dd;
}
  

  function buildLimitControl(scope, reload) {
    return createDropdown({
      label: 'limit',
      value: state.limits[scope],
      options: LIMIT_OPTIONS,
      onChange: (v) => {
        state.limits[scope] = v;
        reload();
      },
    });
  }

  async function loadTable(name) {
    state.activeTable = name;
    if (turso.state !== 'connected') {
      renderNotConnected();
      return;
    }
    try {
      const limit = state.limits.tables;
      const data = await api.rows(name, limit === -1 ? 5000 : limit, 0);

      let types = {};
      try {
        const cols = await api.columns(name);
        types = Object.fromEntries(cols.map(c => [c.name, (c.type || '').toLowerCase()]));
      } catch {}

      renderObjectPicker($('#tableList'), state.tables, name, loadTable, 'table');
      const limitControl = buildLimitControl('tables', () => loadTable(name));
      paintGrid({
        barEl: $('#tableBar'),
        gridEl: $('#tableGrid'),
        sourceName: name,
        columns: data.columns,
        rows: data.rows,
        types,
        limitControl,
      });
    } catch (e) {
      toast(`Load failed: ${e.message}`, 'error');
    }
  }

  async function loadView(name) {
    state.activeView = name;
    if (turso.state !== 'connected') {
      renderNotConnected();
      return;
    }
    try {
      const limit = state.limits.views;
      const data = await api.rows(name, limit === -1 ? 5000 : limit, 0);
      renderObjectPicker($('#viewList'), state.views, name, loadView, 'view');
      const limitControl = buildLimitControl('views', () => loadView(name));
      paintGrid({
        barEl: $('#viewBar'),
        gridEl: $('#viewGrid'),
        sourceName: name,
        columns: data.columns,
        rows: data.rows,
        types: {},
        limitControl,
      });
    } catch (e) {
      toast(`Load failed: ${e.message}`, 'error');
    }
  }

  function renderObjectPicker(container, items, activeName, onSelect, label) {
  if (activeDropdown) {
    activeDropdown.close();
    activeDropdown = null;
  }
  container.innerHTML = '';
  if (!items.length) {
    container.appendChild(el('span', { class: 'hint', text: 'none' }));
    return;
  }
  
  const iconClass = label === 'table' ?
    'fa-solid fa-table-cells' :
    'fa-solid fa-eye';
  
  const options = items.map(it => ({
    value: it.name,
    label: it.name,
    sub: it.count != null ? String(it.count) : undefined,
    icon: iconClass,
  }));
  
  const dd = createDropdown({ label, value: activeName, options, onChange: onSelect });
  container.appendChild(dd.el);
}

  function renderConnectedPlaceholder() {
    const loadBtn = () => el('button', {
      class: 'btn btn--primary btn--xs',
      type: 'button',
      style: 'margin-top: 8px;',
      onclick: () => loadCatalog(),
    }, 'Load tables & views');

    ['#tableGrid', '#viewGrid', '#schemaWrap'].forEach(sel => {
      const n = $(sel);
      if (n) {
        n.innerHTML = '';
        n.appendChild(el('div', { class: 'grid-empty' },
          el('div', { text: 'Connected. No data loaded yet.' }),
          loadBtn()
        ));
      }
    });

    ['#tableList', '#viewList'].forEach(sel => {
      const n = $(sel);
      if (n) {
        n.innerHTML = '';
        n.appendChild(el('span', { class: 'hint', text: 'not loaded' }));
      }
    });

    ['#tableBar', '#viewBar'].forEach(sel => {
      const n = $(sel);
      if (n) {
        n.innerHTML = '';
        n.appendChild(el('span', { class: 'hint', text: 'click Load to fetch' }));
      }
    });
  }

  function renderNotConnected() {
    const msg = 'Not connected — click Turso in the header to enter your API key.';

    ['#tableList', '#viewList'].forEach(sel => {
      const n = $(sel);
      if (n) {
        n.innerHTML = '';
      }
    });

    ['#tableBar', '#viewBar'].forEach(sel => {
      const n = $(sel);
      if (n) {
        n.innerHTML = '';
        n.appendChild(el('span', { class: 'hint', text: msg }));
      }
    });

    ['#tableGrid', '#viewGrid', '#schemaWrap'].forEach(sel => {
      const n = $(sel);
      if (n) {
        n.innerHTML = '';
        n.appendChild(el('div', { class: 'grid-empty', text: msg }));
      }
    });

    const sr = $('#sqlResults');
    if (sr) {
      sr.innerHTML = '';
    }
  }

  function openModal(title, text) {
    const t = $('#modalTitle');
    if (t) {
      t.textContent = title;
    }
    const body = $('#modalBody');
    if (body) {
      body.textContent = text;
    }
    modalText = text;
    const m = $('#modal');
    if (m) {
      m.classList.add('is-open');
      m.setAttribute('aria-hidden', 'false');
    }
  }

  function closeModal() {
    const m = $('#modal');
    if (!m || !m.classList.contains('is-open')) {
      return;
    }
    m.classList.remove('is-open');
    m.setAttribute('aria-hidden', 'true');
  }

  function openValueModal(label, value) {
    let text;

    if (value === null || value === undefined) {
      text = 'NULL';
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      text = String(value);
    } else if (typeof value === 'string') {
      const t = value.trim();
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try {
          text = JSON.stringify(JSON.parse(t), null, 2);
        } catch {
          text = value;
        }
      } else {
        text = value;
      }
    } else {
      text = String(value);
    }

    const col = label.includes('.') ? label.split('.').pop() : '';
    const fmt = col ? CELL_FORMATTERS[col] : null;
    if (fmt && value !== null && value !== undefined && typeof value !== 'object') {
      const formatted = fmt(value);
      if (String(formatted) !== String(value)) {
        text += `\n\nformatted: ${formatted}`;
      }
    }

    openModal(label, text);
  }

  function openRowModal(source, columns, row, index) {
    const obj = { _source: source, _row: index };
    columns.forEach((c, i) => {
      obj[c] = row[i];
    });
    openModal(`${source} · row ${index}`, JSON.stringify(obj, null, 2));
  }

  async function copyModal() {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(modalText || '');
      } else {
        const ta = document.createElement('textarea');
        ta.value = modalText || '';
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast('Copied to clipboard', 'ok');
    } catch {
      toast('Copy failed', 'error');
    }
  }

  function openTursoModal({ autoLoad = false } = {}) {
    pendingAutoLoad = autoLoad;

    if (autoLoad) {
      const stored = localStorage.getItem(TURSO_KEY_STORAGE);
      if (stored) {
        main();
        return;
      }
    }

    const modal = $('#tursoModal');
    if (!modal) {
      return;
    }
    modal.classList.add('is-open');
    modal.setAttribute('aria-hidden', 'false');

    const connected = turso.state === 'connected';

    const intro = $('#tursoIntro');
    if (intro) {
      intro.innerHTML = connected
        ? `Connected as <code>${maskKey(turso.apiKey)}</code>. Sign out to return to the login form.`
        : `Enter the API key your server checks in the <code>X-API-Key</code> header. Stored only in this browser.`;
    }

    const field = $('#tursoField');
    const connectBtn = $('#tursoConnect');
    const disconBtn = $('#tursoDisconnect');
    const cancelBtn = $('#tursoCancel');

    if (field) {
      field.hidden = connected;
    }
    if (connectBtn) {
      connectBtn.hidden = connected;
    }
    if (disconBtn) {
      disconBtn.hidden = !connected;
    }
    if (cancelBtn) {
      cancelBtn.textContent = connected ? 'Close' : 'Cancel';
    }

    hideTursoError();

    const keyInput = $('#tursoKey');
    if (connected) {
      if (keyInput) {
        keyInput.value = '';
      }
    } else {
      setTimeout(() => {
        if (keyInput) {
          keyInput.focus();
        }
      }, 50);
    }
  }

  function closeTursoModal() {
    const modal = $('#tursoModal');
    if (!modal || !modal.classList.contains('is-open')) {
      return;
    }
    modal.classList.remove('is-open');
    modal.setAttribute('aria-hidden', 'true');
    const btn = $('#btnTurso');
    if (btn) {
      btn.focus();
    }
  }

  function switchTab(name) {
    $$('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
    $$('.panel').forEach(p => p.classList.toggle('is-active', p.id === `panel-${name}`));
  }

  function renderSqlResults(results, resultSets, dt, modified = 0) {
    if (resultSets.length === 0) {
      results.appendChild(el('div', {
        class: 'results-empty',
        text: `Statement executed. ${modified} row${modified === 1 ? '' : 's'} affected.`,
      }));
      return;
    }

    resultSets.forEach((r, i) => {
      const block = el('div', { class: 'result-block' });
      const head = el('div', { class: 'result-block__head' },
        el('span', { class: 'tag', text: `#${i + 1}` }),
        el('strong', { text: 'result' }),
        el('span', { text: `${r.values.length} row${r.values.length === 1 ? '' : 's'} · ${r.columns.length} col${r.columns.length === 1 ? '' : 's'}` }),
        el('span', { class: 'grow' }),
        el('span', { text: `${dt.toFixed(1)}ms` })
      );

      const grid = el('div', { class: 'result-grid' });
      grid.appendChild(buildGridTable(
        'result', r.columns, r.values, {},
        (src, cols, row, idx) => openRowModal(src, cols, row, idx),
        (label, v, idx) => openValueModal(`${label} · row ${idx}`, v)
      ));

      block.appendChild(head);
      block.appendChild(grid);
      results.appendChild(block);
    });
  }

  async function runSQL() {
    const input = $('#sqlInput');
    const status = $('#sqlStatus');
    const results = $('#sqlResults');
    if (!input || !status || !results) {
      return;
    }
    const sql = input.value.trim();
    if (!sql) {
      return;
    }

    if (turso.state !== 'connected') {
      results.innerHTML = '';
      results.appendChild(el('div', {
        class: 'results-empty results-empty--err',
        text: 'Not connected. Click Turso in the header to enter your API key.',
      }));
      return;
    }

    status.className = 'hint mono';
    status.textContent = 'running…';
    results.innerHTML = '';

    try {
      const t0 = performance.now();
      const data = await api.query(sql);
      const dt = performance.now() - t0;
      const resultSets = (data.rows.length || data.columns.length)
        ? [{ columns: data.columns, values: data.rows }]
        : [];
      renderSqlResults(results, resultSets, dt, data.rowsAffected || 0);
      status.textContent = `${dt.toFixed(1)}ms · ${data.rows.length} rows`;
      status.classList.add('is-ok');
      setFooter(null, `${data.rows.length} row${data.rows.length === 1 ? '' : 's'}`);
    } catch (e) {
      results.appendChild(el('div', { class: 'results-empty results-empty--err', text: e.message }));
      status.textContent = 'error';
      status.classList.add('is-err');
      toast('SQL error', 'error');
    }
  }

  async function renderSchema() {
    const wrap = $('#schemaWrap');
    if (!wrap) {
      return;
    }

    if (turso.state !== 'connected') {
      wrap.innerHTML = '';
      wrap.appendChild(el('div', {
        class: 'grid-empty',
        text: 'Not connected — click Turso in the header to enter your API key.',
      }));
      return;
    }

    try {
      const ddl = await api.ddl();
      wrap.innerHTML = '';
      wrap.className = 'schema-wrap';

      const groups = [
        { title: 'Tables', items: ddl.tables || [] },
        { title: 'Indexes', items: ddl.indexes || [] },
        { title: 'Views', items: ddl.views || [] },
      ];

      for (const g of groups) {
        if (!g.items.length) {
          continue;
        }
        const sqlText = g.items.map(x => x.sql + ';').join('\n\n');
        const group = el('div', { class: 'schema-group' });
        const head = el('div', { class: 'schema-group__head' },
          el('span', { text: g.title }),
          el('span', { class: 'grow' }),
          el('button', {
            class: 'btn btn--ghost btn--xs',
            type: 'button',
            onclick: () => navigator.clipboard?.writeText(sqlText).then(
              () => toast(`Copied ${g.title}`, 'ok'),
              () => toast('Copy failed', 'error'),
            ),
          }, 'Copy')
        );
        group.appendChild(head);
        group.appendChild(el('div', { class: 'schema-group__body', text: sqlText }));
        wrap.appendChild(group);
      }
    } catch (e) {
      wrap.innerHTML = '';
      wrap.appendChild(el('div', {
        class: 'results-empty results-empty--err',
        text: `Schema load failed: ${e.message}`,
      }));
    }
  }

  async function loadCatalog() {
    if (turso.state !== 'connected') {
      toast('Not connected', 'error');
      return;
    }

    if (state.loaded.tables && state.loaded.views && state.loaded.schema) {
      toast('Already loaded. Use Refresh to re-fetch.', '');
      return;
    }

    setFooter('turso', 'loading catalog…');

    try {
      const [tables, views] = await Promise.all([
        api.tables({ counts: 1 }),
        api.views({ counts: 1 }),
      ]);

      state.tables = tables;
      state.views = views;
      state.loaded.tables = true;
      state.loaded.views = true;

      renderObjectPicker($('#tableList'), state.tables, state.activeTable, loadTable, 'table');
      renderObjectPicker($('#viewList'), state.views, state.activeView, loadView, 'view');

      const tgrid = $('#tableGrid');
      if (tgrid) {
        tgrid.innerHTML = '';
        tgrid.appendChild(el('div', { class: 'grid-empty', text: 'Pick a table from the picker above.' }));
      }
      const vgrid = $('#viewGrid');
      if (vgrid) {
        vgrid.innerHTML = '';
        vgrid.appendChild(el('div', { class: 'grid-empty', text: 'Pick a view from the picker above.' }));
      }

      const tbar = $('#tableBar');
      if (tbar) {
        tbar.innerHTML = '';
        tbar.appendChild(el('span', { class: 'hint', text: `${tables.length} tables available · pick one` }));
      }
      const vbar = $('#viewBar');
      if (vbar) {
        vbar.innerHTML = '';
        vbar.appendChild(el('span', { class: 'hint', text: `${views.length} views available · pick one` }));
      }

      await renderSchema();
      state.loaded.schema = true;

      setFooter(`turso · ${tables.length} tables · ${views.length} views`, 'ready');
      toast('Catalog loaded. Pick a table or view.', 'ok');
    } catch (e) {
      toast(`Load failed: ${e.message}`, 'error');
      setFooter('turso', 'load failed');
    }
  }
  
  let sqlJsLoaderPromise = null;

function loadSqlJs() {
  if (typeof initSqlJs === 'function') {
    return Promise.resolve();
  }
  if (sqlJsLoaderPromise) {
    return sqlJsLoaderPromise;
  }
  sqlJsLoaderPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/sql-wasm.js';
    script.onload = () => resolve();
    script.onerror = () => {
      sqlJsLoaderPromise = null;
      reject(new Error('Failed to load sql.js from CDN'));
    };
    document.head.appendChild(script);
  });
  return sqlJsLoaderPromise;
}

async function runMigration() {
  if (turso.state !== 'connected') {
    toast('Not connected — sign in via Turso first', 'error');
    return;
  }
  
  const statsEl = $('#migrateStats');
  const progressWrap = $('#migrateProgress');
  const progressFill = $('#migrateProgressFill');
  const progressText = $('#migrateProgressText');
  const logEl = $('#migrateLog');
  const btnMigrate = $('#btnMigrate');
  const btnDownload = $('#btnDownload');
  
  if (!statsEl || !logEl || !btnMigrate || !btnDownload) {
    return;
  }
  
  if (state.pendingDownload) {
    try {
      state.pendingDownload.close();
    } catch {}
    state.pendingDownload = null;
  }
  
  logEl.innerHTML = '';
  btnMigrate.disabled = true;
  btnDownload.disabled = true;
  progressWrap.hidden = false;
  
  const log = (msg, type = '') => {
    logEl.appendChild(el('div', {
      class: 'migrate__log-line' + (type ? ' is-' + type : ''),
      text: msg,
    }));
    logEl.scrollTop = logEl.scrollHeight;
  };
  
  const setProgress = (pct, text) => {
    progressFill.style.width = Math.min(100, Math.max(0, pct)) + '%';
    progressText.textContent = text;
  };
  
  let browserDb = null;
  
  try {
    setProgress(2, 'Loading sql.js…');
    log('Loading sql.js engine…');
    await loadSqlJs();
    if (typeof initSqlJs !== 'function') {
      throw new Error('sql.js loaded but initSqlJs is not a function');
    }
    
    const SQL = await initSqlJs({
      locateFile: (file) => `https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/${file}`,
    });
    browserDb = new SQL.Database();
    browserDb.run('PRAGMA foreign_keys = OFF;');
    log('✓ Engine ready', 'ok');
    
    setProgress(5, 'Fetching schema…');
    log('Fetching schema (tables, indexes, views)…');
    const ddl = await api.ddl();
    const tables = ddl.tables || [];
    const indexes = ddl.indexes || [];
    const views = ddl.views || [];
    log(`✓ ${tables.length} tables · ${indexes.length} indexes · ${views.length} views`, 'ok');
    
    setProgress(8, 'Fetching row counts…');
    log('Fetching row counts…');
    const counts = await api.tables({ counts: 1 });
    const countMap = new Map(counts.map(t => [t.name, t.count ?? 0]));
    const plan = tables.map(t => ({ name: t.name, count: countMap.get(t.name) ?? 0 }));
    const totalRows = plan.reduce((s, t) => s + t.count, 0);
    log(`✓ ${totalRows} total rows to copy`, 'ok');
    
    setProgress(10, 'Creating tables…');
    log('Creating tables…');
    for (const t of tables) {
      try {
        browserDb.run(t.sql);
        log(`  ✓ ${t.name}`, 'ok');
      } catch (e) {
        log(`  ! ${t.name}: ${e.message}`, 'warn');
      }
    }
    
    log('Copying rows…');
    const PAGE_SIZE = 5000;
    let copied = 0;
    
    for (let ti = 0; ti < plan.length; ti++) {
      const table = plan[ti];
      if (table.count === 0) {
        log(`  ✓ ${table.name}: 0 rows`, 'ok');
        continue;
      }
      
      let offset = 0;
      let tableCopied = 0;
      
      while (true) {
        const data = await api.rows(table.name, PAGE_SIZE, offset);
        if (!data.rows.length) {
          break;
        }
        if (!data.columns.length) {
          break;
        }
        
        const colList = data.columns.map(c => `"${String(c).replace(/"/g, '""')}"`).join(', ');
        const placeholders = data.columns.map(() => '?').join(', ');
        const stmt = browserDb.prepare(
          `INSERT INTO "${table.name.replace(/"/g, '""')}" (${colList}) VALUES (${placeholders})`
        );
        
        try {
          for (const row of data.rows) {
            const params = row.map(v => {
              if (v === null || v === undefined) {
                return null;
              }
              if (typeof v === 'boolean') {
                return v ? 1 : 0;
              }
              if (typeof v === 'number' || typeof v === 'string') {
                return v;
              }
              if (v instanceof Uint8Array) {
                return v;
              }
              if (v instanceof ArrayBuffer) {
                return new Uint8Array(v);
              }
              return String(v);
            });
            stmt.run(params);
          }
        } finally {
          stmt.free();
        }
        
        tableCopied += data.rows.length;
        copied += data.rows.length;
        offset += data.rows.length;
        
        const pct = 10 + Math.floor((copied / Math.max(totalRows, 1)) * 70);
        setProgress(pct, `Copying rows: ${copied}/${totalRows}`);
        
        if (data.rows.length < PAGE_SIZE) {
          break;
        }
      }
      
      log(`  ✓ ${table.name}: ${tableCopied} rows`, 'ok');
    }
    
    setProgress(82, 'Creating indexes…');
    log('Creating indexes…');
    for (const idx of indexes) {
      try {
        browserDb.run(idx.sql);
        log(`  ✓ ${idx.name}`, 'ok');
      } catch (e) {
        log(`  ! ${idx.name}: ${e.message}`, 'warn');
      }
    }
    
    setProgress(90, 'Creating views…');
    log('Creating views…');
    for (const v of views) {
      try {
        browserDb.run(v.sql);
        log(`  ✓ ${v.name}`, 'ok');
      } catch (e) {
        log(`  ! ${v.name}: ${e.message}`, 'warn');
      }
    }
    
    browserDb.run('PRAGMA foreign_keys = ON;');
    
    setProgress(100, `Done — ${copied} rows ready`);
    log(`✓ Migration complete — ${copied} rows across ${plan.length} tables`, 'ok');
    log('Click Download .sqlite to save the file.', 'ok');
    
    statsEl.textContent =
      `${plan.length} tables · ${indexes.length} indexes · ${views.length} views · ${copied} rows`;
    
    state.pendingDownload = browserDb;
    browserDb = null;
    btnDownload.disabled = false;
    toast(`Migration complete — ${copied} rows`, 'ok');
  } catch (e) {
    log(`✗ Migration failed: ${e.message}`, 'err');
    setProgress(0, 'Failed: ' + e.message);
    toast('Migration failed', 'error');
    if (browserDb) {
      try {
        browserDb.close();
      } catch {}
    }
  } finally {
    btnMigrate.disabled = false;
  }
}

function downloadSqlite() {
  if (!state.pendingDownload) {
    toast('Run migration first', 'error');
    return;
  }
  try {
    const data = state.pendingDownload.export();
    const blob = new Blob([data], { type: 'application/x-sqlite3' });
    const url = URL.createObjectURL(blob);
    const ts = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = url;
    a.download = `turso-export-${ts}.sqlite`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    const kb = (data.length / 1024).toFixed(1);
    toast(`Downloaded ${kb} KB`, 'ok');
  } catch (e) {
    toast('Download failed: ' + e.message, 'error');
  }
}

  async function tursoConnect(key) {
    hideTursoError();
    setTursoBusy(true);
    closeTursoModal();

    const bt = $('#boot .boot__text');
    if (bt) {
      bt.textContent = 'Verifying key…';
    }

    setTursoState('connecting');
    setStatus('warn', 'connecting');

    try {
      await tursoVerify(key);
    } catch (e) {
      turso.apiKey = '';
      localStorage.removeItem(TURSO_KEY_STORAGE);
      setTursoState('error', e.message);
      setStatus('err', 'auth error');
      renderNotConnected();
      setTursoBusy(false);
      setTimeout(() => {
        openTursoModal();
        showTursoError(e.message);
      }, 120);
      return;
    }

    turso.apiKey = key;
    localStorage.setItem(TURSO_KEY_STORAGE, key);
    state.loaded = { tables: false, views: false, schema: false };
    state.tables = [];
    state.views = [];
    state.activeTable = null;
    state.activeView = null;

    setTursoState('connected');
    setStatus('ok', 'connected');

    if (pendingAutoLoad) {
      await loadCatalog();
      toast('Connected. Catalog loaded.', 'ok');
    } else {
      renderConnectedPlaceholder();
      setFooter('turso', 'no data loaded');
      toast('Connected. Click Load to fetch data.', 'ok');
    }

    pendingAutoLoad = false;
    setTursoBusy(false);
  }

  function tursoSignOut() {
    turso.apiKey = '';
    localStorage.removeItem(TURSO_KEY_STORAGE);
    state.tables = [];
    state.views = [];
    state.loaded = { tables: false, views: false, schema: false };
    state.activeTable = null;
    state.activeView = null;
    
    if (state.pendingDownload) {
  try {
    state.pendingDownload.close();
  } catch {}
  state.pendingDownload = null;
}
const dl = $('#btnDownload');
if (dl) {
  dl.disabled = true;
}
const statsEl = $('#migrateStats');
if (statsEl) {
  statsEl.textContent = '— not run —';
}
    
    setTursoState('disconnected');
    setStatus('warn', 'no key');
    setFooter('turso', 'not connected');
    renderNotConnected();
    closeTursoModal();
    setTimeout(() => openTursoModal(), 120);
    toast('Signed out', '');
  }

  function wireEvents() {
    $$('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

    const btnRun = $('#btnRun');
    if (btnRun) {
      btnRun.addEventListener('click', runSQL);
    }

    const btnClearSql = $('#btnClearSql');
    if (btnClearSql) {
      btnClearSql.addEventListener('click', () => {
        const input = $('#sqlInput');
        if (input) {
          input.value = '';
        }
        const results = $('#sqlResults');
        if (results) {
          results.innerHTML = '';
        }
        const status = $('#sqlStatus');
        if (status) {
          status.className = 'hint mono';
          status.textContent = 'idle';
        }
      });
    }

    const sqlInput = $('#sqlInput');
    if (sqlInput) {
      sqlInput.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          runSQL();
        }
      });
    }

    const modalClose = $('#modalClose');
    if (modalClose) {
      modalClose.addEventListener('click', closeModal);
    }

    const modal = $('#modal');
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target.dataset.close === '1') {
          closeModal();
        }
      });
    }

    const modalCopy = $('#modalCopy');
    if (modalCopy) {
      modalCopy.addEventListener('click', copyModal);
    }

    const btnTurso = $('#btnTurso');
    if (btnTurso) {
      btnTurso.addEventListener('click', () => openTursoModal());
    }

    const tursoClose = $('#tursoClose');
    if (tursoClose) {
      tursoClose.addEventListener('click', closeTursoModal);
    }

    const tursoCancel = $('#tursoCancel');
    if (tursoCancel) {
      tursoCancel.addEventListener('click', closeTursoModal);
    }

    const tursoDisconnect = $('#tursoDisconnect');
    if (tursoDisconnect) {
      tursoDisconnect.addEventListener('click', tursoSignOut);
    }

    const tursoModal = $('#tursoModal');
    if (tursoModal) {
      tursoModal.addEventListener('click', (e) => {
        if (e.target.dataset.close === '1') {
          closeTursoModal();
        }
      });
    }

    const tursoForm = $('#tursoForm');
    if (tursoForm) {
      tursoForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = $('#tursoKey');
        const key = input ? input.value.trim() : '';
        if (!key) {
          showTursoError('API key is required');
          return;
        }
        tursoConnect(key);
      });
    }

    const tursoReveal = $('#tursoReveal');
    if (tursoReveal) {
      tursoReveal.addEventListener('click', () => {
        const inp = $('#tursoKey');
        if (!inp) {
          return;
        }
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        tursoReveal.textContent = show ? 'Hide' : 'Show';
        inp.focus();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeModal();
        closeTursoModal();
      }
    });

    const btnReset = $('#btnReset');
    if (btnReset) {
      btnReset.addEventListener('click', async () => {
        if (turso.state !== 'connected') {
          openTursoModal();
          return;
        }
        state.loaded = { tables: false, views: false, schema: false };
        await loadCatalog();
        if (state.activeTable) {
          await loadTable(state.activeTable);
        }
        if (state.activeView) {
          await loadView(state.activeView);
        }
      });
    }

    const splashConnect = $('#splashConnect');
    if (splashConnect) {
      splashConnect.addEventListener('click', () => openTursoModal({ autoLoad: true }));
    }
    
    const btnMigrate = $('#btnMigrate');
if (btnMigrate) {
  btnMigrate.addEventListener('click', runMigration);
}

const btnDownload = $('#btnDownload');
if (btnDownload) {
  btnDownload.addEventListener('click', downloadSqlite);
}

  }

  async function main() {
  const stored = localStorage.getItem(TURSO_KEY_STORAGE);
  if (!stored) {
    return;
  }
  
  setTursoState('connecting');
  setStatus('warn', 'connecting');
  
  try {
    await tursoVerify(stored);
  } catch (e) {
    localStorage.removeItem(TURSO_KEY_STORAGE);
    setTursoState('error', e.message);
    setStatus('err', 'auth error');
    renderNotConnected();
    setTimeout(() => {
      openTursoModal();
      showTursoError(e.message);
    }, 120);
    return;
  }
  
  turso.apiKey = stored;
  state.loaded = { tables: false, views: false, schema: false };
  state.tables = [];
  state.views = [];
  state.activeTable = null;
  state.activeView = null;
  
  setTursoState('connected');
  setStatus('ok', 'connected');
  
  if (pendingAutoLoad) {
    await loadCatalog();
    toast('Connected. Catalog loaded.', 'ok');
  } else {
    renderConnectedPlaceholder();
    setFooter('turso', 'no data loaded');
  }
  
  pendingAutoLoad = false;
}

  document.addEventListener('DOMContentLoaded', () => {
    wireEvents();
    setTursoState('disconnected');
  });
})();
