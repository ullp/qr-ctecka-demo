/* QR-Čtečka – záložka „Inventura“: terénní skenování (FR-28 … FR-33, FR-36, FR-37)
   ---------------------------------------------------------------------------
   Skenování kamerou přes `html5-qrcode` (kapitola 11.5: nativní BarcodeDetector
   používá knihovna sama, když je k dispozici), ruční zadání a HID čtečka jsou
   vždy po ruce. Sken zpracovává server (RPC `scan_code`) – rozpozná kus
   i skupinový kód (hromadná validace, FR-31). Průběh a hlášky počítá
   `app/lib/field.js` (testované v Node). */
'use strict';

(function (global) {
  var Field = global.QrField;

  var SCANNER_CDN = 'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js';

  var opts = null;
  var bound = false;
  var state = {
    inventories: [],
    inventory: null,
    items: [],
    scans: [],
    lastItem: null,
    scanner: null,
    scanning: false,
    wakeLock: null
  };

  function $(sel) { return document.querySelector(sel); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  function toast(message, ok) {
    if (opts.toast) opts.toast(message, ok);
  }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function client() { return opts.getClient(); }

  function currentUser() {
    return (opts.user && opts.user()) || {};
  }

  function invStatusLabel(status) {
    var labels = (global.QrSeznam && global.QrSeznam.INV_STATE_LABEL) || {};
    return labels[status] || status || '—';
  }

  /** Dorovná moduly závislé na vybrané inventuře (přebytek, průběh, přílohy). */
  function syncInventoryModules() {
    var id = state.inventory ? state.inventory.id : null;
    var cid = state.inventory ? state.inventory.company_id : null;

    if (global.QrPrebytek) {
      global.QrPrebytek.setInventory(id, state.inventory ? state.inventory.prefix : null);
    }
    if (global.QrLive) global.QrLive.setInventory(id);
    if (global.Foto && global.Foto.setInventory) global.Foto.setInventory(cid, id);
  }

  /* ------------------------------ přehled (FR-28) -------------------------- */

  async function load() {
    await loadInventories();
    await loadItems();
    await loadScans();
    await refreshSubmitCheck();
  }

  /* Počet kusů inventury (z embedded `items(count)` v dotazu). */
  function itemCount(inv) {
    var rows = (inv && inv.items) || [];
    return (rows[0] && Number(rows[0].count)) || 0;
  }

  async function loadInventories() {
    var select = $('#fieldInventory');
    if (!select) return;

    var result = await client().from('inventories')
      .select('id, name, status, company_id, prefix, assigned_to, started_at, created_at, entity_id, ' +
        'entities(name, kind), items(count)')
      .order('created_at', { ascending: false })
      .limit(100);

    if (result.error) {
      toast('Inventury se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    var user = currentUser();
    var visible = (result.data || []).filter(function (inv) {
      /* Majitel a účetní vidí vše; inventarizátor jen inventury přiřazené
         sobě nebo týmu (FR-28). */
      if (user.role === 'owner' || user.role === 'accountant' || user.role === 'superadmin') {
        return true;
      }
      var assigned = inv.assigned_to || [];
      return assigned.length === 0 || assigned.indexOf(user.id) !== -1;
    });

    state.inventories = visible;
    var keep = state.inventory ? state.inventory.id : null;

    select.innerHTML = visible.length
      ? visible.map(function (inv) {
          return '<option value="' + esc(inv.id) + '">' + esc(inv.name) + ' (' +
            esc(invStatusLabel(inv.status)) + ' · ' + itemCount(inv) + ' kusů)</option>';
        }).join('')
      : '<option value="">— žádná inventura k inventarizaci —</option>';

    /* Výchozí výběr: raději inventura s kusy (a ne dokončená), jinak nejnovější.
       Brání omylu, kdy se skenuje do prázdné inventury (např. kopie). */
    state.inventory = visible.filter(function (inv) { return inv.id === keep; })[0]
      || visible.filter(function (inv) {
           return itemCount(inv) > 0 && inv.status !== 'approved' && inv.status !== 'archived';
         })[0]
      || visible[0] || null;

    if (state.inventory) select.value = state.inventory.id;

    /* Přebytek na místě (FR-35) a živý přehled (FR-38, FR-40) se vážou na
       vybranou inventuru. */
    syncInventoryModules();

    renderInventoryOverview();
  }

  /* ------------------- přehled inventur (upravaFaziCline.md) ---------------- */

  function formatDate(value) {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleDateString('cs-CZ');
    } catch (error) {
      return String(value);
    }
  }

  function renderInventoryOverview() {
    var body = $('#invOverviewBody');
    if (!body) return;

    var list = state.inventories || [];
    show('#invOverviewEmpty', list.length === 0);

    body.innerHTML = list.map(function (inv) {
      var entity = inv.entities && inv.entities.name ? inv.entities.name : '—';
      var current = state.inventory && state.inventory.id === inv.id;
      var canReset = inv.status !== 'approved' && inv.status !== 'archived';

      return '<tr' + (current ? ' class="blocked"' : '') + '>' +
        '<td>' + esc(inv.name) + '</td>' +
        '<td>' + esc(invStatusLabel(inv.status)) + '</td>' +
        '<td>' + esc(formatDate(inv.created_at)) + '</td>' +
        '<td>' + esc(entity) + '</td>' +
        '<td class="row-actions">' +
          '<button class="btn ghost small" type="button" data-open="' + esc(inv.id) + '">Otevřít</button>' +
          (canReset
            ? '<button class="btn ghost small" type="button" data-reset="' + esc(inv.id) + '">Resetovat</button>'
            : '') +
        '</td></tr>';
    }).join('');

    body.querySelectorAll('button[data-open]').forEach(function (button) {
      button.addEventListener('click', function () { openInventory(button.getAttribute('data-open')); });
    });

    body.querySelectorAll('button[data-reset]').forEach(function (button) {
      button.addEventListener('click', function () {
        resetInventory(button.getAttribute('data-reset'));
      });
    });
  }

  function openInventory(id) {
    var inv = (state.inventories || []).filter(function (item) { return item.id === id; })[0];
    if (!inv) return;

    state.inventory = inv;
    var select = $('#fieldInventory');
    if (select) select.value = inv.id;

    syncInventoryModules();

    renderInventoryOverview();
    loadItems().catch(function () { /* obnova seznamu */ });
    loadScans().catch(function () { /* obnova skenů */ });
    toast('Inventura „' + inv.name + '“ otevřena.');
  }

  async function resetInventory(id) {
    var invId = id || (state.inventory && state.inventory.id);
    if (!invId) {
      toast('Vyberte inventuru k resetu.', false);
      return;
    }

    var confirmed = await opts.confirm({
      title: 'Resetovat inventuru',
      text: 'Všechny kusy se vrátí na „nevyhodnoceno“ a smažou se skeny. Akce je nevratná.',
      okLabel: 'Resetovat'
    });
    if (!confirmed) return;

    var result = await client().rpc('inventory_reset', { inv_id: invId });
    if (result.error) {
      toast('Reset se nezdařil: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    toast('Inventura resetována (' + (data.items_reset || 0) + ' kusů, ' +
      (data.scans_removed || 0) + ' skenů smazáno).');

    await loadInventories();
    await loadItems();
    await loadScans();
  }

  async function loadItems() {
    if (!state.inventory) {
      state.items = [];
      renderProgress();
      return;
    }

    var result = await client().from('items')
      .select('id, code, name, location, inv_state, tech_state, note, ' +
        'individual_only, found_mode, found_at')
      .eq('inventory_id', state.inventory.id)
      .order('name', { ascending: true })
      .order('idx', { ascending: true })
      .limit(2000);

    if (result.error) {
      toast('Majetek se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    state.items = result.data || [];

    /* FR-39: seznam kusů přednačteme, aby šel offline zobrazit název kódu. */
    if (global.QrOffline) {
      global.QrOffline.setInventory(state.inventory.id);
      global.QrOffline.cacheItems(state.inventory.id, state.items);
    }

    renderProgress();
  }

  function renderProgress() {
    var p = Field.progress(state.items);
    var fill = $('#progressFill');
    var inv = state.inventory;

    if (fill) fill.style.width = p.percent + '%';

    setText('#fieldInfo', inv
      ? '„' + inv.name + '“ • stav: ' + invStatusLabel(inv.status) + ' • ' + p.percent +
        ' % (' + p.done + ' z ' + p.total + ' kusů vyhodnoceno)' +
        ' • nalezeno ' + p.byState.found + ', nenalezeno ' + p.byState.not_found +
        ', přemístěno ' + p.byState.moved + ', přebytek ' + p.byState.surplus +
        ', nevyhodnoceno ' + p.pending +
        (p.individual ? ' • individuálně ověřeno ' + p.individualDone + '/' + p.individual : '')
      : 'Vyberte inventuru, na které chcete pracovat.');

    /* Počítadla validace QR kódů (upravaFaziCline.md). */
    setText('#valValid', p.byState.found);
    setText('#valInvalid', p.byState.not_found);
    setText('#valUnverified', p.pending);

    renderLiveItems();
  }

  /**
   * Seznam validovaných a nevalidovaných položek (upravaFaziCline.md).
   * Vykresluje se z načteného seznamu kusů, filtr volí valid/nevalid/neověřeno.
   */
  function renderLiveItems() {
    var body = $('#liveItemsBody');
    if (!body) return;

    var labels = (global.QrSeznam && global.QrSeznam.STATE_LABEL) || {};
    var MODE_LABEL = { individual: 'individuálně', group: 'skupinou' };
    var filter = ($('#liveFilter') && $('#liveFilter').value) || '';
    var items = state.items || [];

    var rows = items.filter(function (item) {
      if (filter === 'valid') return item.inv_state === 'found';
      if (filter === 'invalid') return item.inv_state === 'not_found';
      if (filter === 'pending') return item.inv_state === 'pending';
      return true;
    });

    show('#liveItemsEmpty', rows.length === 0);

    body.innerHTML = rows.slice(0, 500).map(function (item) {
      return '<tr>' +
        '<td>' + esc(item.code || '—') + '</td>' +
        '<td>' + esc(item.name) + '</td>' +
        '<td>' + esc(item.location || '—') + '</td>' +
        '<td><span class="pill ' + esc(item.inv_state) + '">' +
          esc(labels[item.inv_state] || item.inv_state) + '</span></td>' +
        '<td>' + esc(MODE_LABEL[item.found_mode] || (item.found_mode ? item.found_mode : '—')) + '</td>' +
        '</tr>';
    }).join('');
  }

  /**
   * Obnova průběhu po změně z jiného zařízení (FR-38).
   * Načítá jen počty (RPC `inventory_progress`), ne celý seznam kusů – seznam
   * o tisících kusech by se přesouval zbytečně.
   */
  async function refreshProgress() {
    if (!state.inventory) return null;

    try {
      var res = await client().rpc('inventory_progress', { inv_id: state.inventory.id });
      if (res.error) throw res.error;

      var s = (res.data && res.data.summary) || {};
      var fill = $('#progressFill');
      if (fill) fill.style.width = (s.percent || 0) + '%';

      if (res.data && res.data.status) state.inventory.status = res.data.status;

      setText('#fieldInfo', '„' + state.inventory.name + '“ • stav: ' +
        invStatusLabel(state.inventory.status) + ' • ' + (s.percent || 0) +
        ' % (' + ((s.total || 0) - (s.pending || 0)) + ' z ' + (s.total || 0) +
        ' kusů vyhodnoceno) • nalezeno ' + (s.found || 0) + ', nenalezeno ' +
        (s.not_found || 0) + ', přemístěno ' + (s.moved || 0) + ', přebytek ' +
        (s.surplus || 0) + ', nevyhodnoceno ' + (s.pending || 0) +
        (s.individual ? ' • individuálně ověřeno ' + (s.individual_done || 0) + '/' +
          s.individual : ''));

      /* Počítadla validace QR kódů (upravaFaziCline.md). */
      setText('#valValid', s.found || 0);
      setText('#valInvalid', s.not_found || 0);
      setText('#valUnverified', s.pending || 0);

      return res.data;
    } catch (error) {
      /* Průběh se nepodařilo obnovit – obrazovka zůstává použitelná. */
      return null;
    }
  }

  async function startInventory() {
    if (!state.inventory) {
      toast('Vyberte inventuru.', false);
      return;
    }

    var result = await client().rpc('inventory_start', { inv_id: state.inventory.id });
    if (result.error) {
      toast('Inventuru nelze zahájit: ' + errorMessage(result.error), false);
      return;
    }

    state.inventory.status = (result.data && result.data.status) || state.inventory.status;
    toast('Inventura zahájena (stav: ' + invStatusLabel(state.inventory.status) + ').');
    await loadInventories();
    renderProgress();
  }

  /**
   * Zajistí, že inventura přešla do stavu „QR validace" (in_progress).
   * Volá se při spuštění kamery i při skenu – „ostatní tlačítka" tak inventuru
   * posunou do QR validace (upravaFaziCline.md).
   */
  async function ensureStarted() {
    if (!state.inventory) return;

    var st = state.inventory.status;
    if (st === 'in_progress' || st === 'submitted' || st === 'approved' || st === 'archived') return;

    try {
      var res = await client().rpc('inventory_start', { inv_id: state.inventory.id });
      if (!res.error && res.data) {
        state.inventory.status = res.data.status || 'in_progress';
        renderProgress();
        renderInventoryOverview();
      }
    } catch (error) { /* stav se dorovná při dalším kroku */ }
  }

  /* --------------------------- skenování (FR-29, FR-30) -------------------- */

  function loadScannerSdk() {
    return new Promise(function (resolve, reject) {
      if (global.Html5Qrcode) return resolve(global.Html5Qrcode);

      var script = document.createElement('script');
      script.src = SCANNER_CDN;
      script.onload = function () {
        if (global.Html5Qrcode) resolve(global.Html5Qrcode);
        else reject(new Error('Knihovna pro skenování se nenačetla.'));
      };
      script.onerror = function () {
        reject(new Error('Nepodařilo se načíst knihovnu pro skenování z CDN.'));
      };
      document.head.appendChild(script);
    });
  }

  async function startCamera() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    await ensureStarted();

    try {
      var Html5Qrcode = await loadScannerSdk();
      show('#scanner', true);

      state.scanner = state.scanner || new Html5Qrcode('scanner');
      await state.scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: 260 },
        function (text) { submitCode(text, 'camera'); },
        function () { /* snímek bez QR – ignorujeme */ }
      );

      state.scanning = true;
      if ($('#btnScanStart')) $('#btnScanStart').disabled = true;
      if ($('#btnScanStop')) $('#btnScanStop').disabled = false;

      await requestWakeLock();
      toast('Kamera spuštěna – namiřte na QR kód.');
    } catch (error) {
      show('#scanner', false);
      toast('Kameru nelze spustit: ' + errorMessage(error) +
        ' Použijte ruční zadání nebo HID čtečku.', false);
    }
  }

  async function stopCamera() {
    if (state.scanner && state.scanning) {
      try { await state.scanner.stop(); } catch (error) { /* už zastaveno */ }
    }

    state.scanning = false;
    show('#scanner', false);

    if ($('#btnScanStart')) $('#btnScanStart').disabled = false;
    if ($('#btnScanStop')) $('#btnScanStop').disabled = true;

    releaseWakeLock();
  }

  /* Displej nesmí během skenování usnout (kapitola 11.5). */
  async function requestWakeLock() {
    try {
      if (global.navigator && navigator.wakeLock && !state.wakeLock) {
        state.wakeLock = await navigator.wakeLock.request('screen');
        state.wakeLock.addEventListener('release', function () { state.wakeLock = null; });
      }
    } catch (error) { /* prohlížeč nemusí API podporovat – nevadí */ }
  }

  function releaseWakeLock() {
    try {
      if (state.wakeLock) {
        state.wakeLock.release();
        state.wakeLock = null;
      }
    } catch (error) { /* ignorujeme */ }
  }

  /* ---------------------- zpracování kódu (FR-31, FR-36) ------------------- */

  async function submitCode(code, source) {
    var value = String(code == null ? '' : code).trim();
    if (!value) return;

    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    /* Ochrana: sken do inventury bez kusů (např. omylem vybraná kopie) by se
       zapsal do jiné inventury. Upozorníme a sken neprovedeme. */
    if (itemCount(state.inventory) === 0) {
      toast('Vybraná inventura („' + state.inventory.name + '“) nemá žádné kusy. ' +
        'Vyberte prosím inventuru, do které chcete skenovat.', false);
      return;
    }

    /* „Ostatní tlačítka" posunou inventuru do stavu QR validace (upravaFaziCline.md). */
    await ensureStarted();

    /* FR-39: bez připojení sken uložíme do fronty a odešle se po připojení. */
    if (global.QrOffline && global.QrOffline.isOffline()) {
      var stored = global.QrOffline.enqueueCode(value, 'offline');

      if (stored) {
        banner('warn', 'Offline: kód ' + value + ' uložen do fronty (' +
          global.QrOffline.getState().queue.length + ').');
        feedback('warn');
      } else {
        banner('warn', 'Offline: kód ' + value + ' už je ve frontě.');
      }
      return;
    }

    var result = await client().rpc('scan_code', {
      code_in: value,
      device_in: (global.navigator && navigator.userAgent)
        ? navigator.userAgent.slice(0, 120)
        : null,
      source_in: source || 'manual'
    });

    if (result.error) {
      /* FR-39: výpadek sítě (i když prohlížeč hlásí připojení) – uložíme do fronty. */
      if (global.QrOffline && /fetch|network|Failed to fetch|load failed/i.test(
        String(result.error.message || ''))) {
        global.QrOffline.enqueueCode(value, 'offline');
        banner('warn', 'Síť není dostupná: kód ' + value + ' uložen do fronty (' +
          global.QrOffline.getState().queue.length + ').');
        feedback('warn');
        return;
      }

      banner('err', 'Sken se nezdařil: ' + errorMessage(result.error));
      feedback('err');
      return;
    }

    var message = Field.scanMessage(result.data);
    banner(message.kind, message.text);
    feedback(message.kind);

    await loadItems();
    await loadScans();

    var data = result.data || {};
    if (data.result === 'found' && data.code) selectItemByCode(data.code);

    /* Neznámý kód: kus v seznamu není – nabídneme zaevidování přebytku (FR-35). */
    if (data.result === 'unknown' && global.QrPrebytek) {
      global.QrPrebytek.suggestCode(data.code || value);
    }
  }

  function banner(kind, text) {
    var el = $('#scanBanner');
    if (!el) return;

    el.textContent = text;
    el.className = 'banner ' + kind + ' flash';
    window.setTimeout(function () { el.classList.remove('flash'); }, 1000);
  }

  /* Odezva: krátký tón (Web Audio) a vibrace, kde je k dispozici (FR-36). */
  function feedback(kind) {
    try {
      if (global.navigator && navigator.vibrate) {
        navigator.vibrate(kind === 'err' ? [80, 60, 80] : (kind === 'warn' ? [60, 40, 60] : 40));
      }
    } catch (error) { /* ignorujeme */ }

    try {
      var Ctx = global.AudioContext || global.webkitAudioContext;
      if (!Ctx) return;

      state.audio = state.audio || new Ctx();
      var ctx = state.audio;
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();

      osc.frequency.value = kind === 'err' ? 220 : (kind === 'warn' ? 440 : 880);
      osc.type = 'sine';
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + (kind === 'err' ? 0.28 : 0.12));
    } catch (error) { /* zvuk není kritický */ }
  }

  function selectItemByCode(code) {
    var item = state.items.filter(function (entry) {
      return String(entry.code || '').toUpperCase() === String(code).toUpperCase();
    })[0];

    if (item) selectItem(item);
  }

  /* -------------------- stav kusu (FR-32, FR-33, FR-34) -------------------- */

  function selectItem(item) {
    state.lastItem = item;

    setText('#lastItemInfo', (item.code || '—') + ' • ' + (item.name || '') +
      (item.location ? ' • ' + item.location : '') +
      ' • ' + (Field.STATE_LABEL[item.inv_state] || item.inv_state) +
      (item.individual_only ? ' • vyžaduje vlastní sken' : ''));

    show('#lastItemWrap', true);
    if ($('#techState')) $('#techState').value = item.tech_state ? String(item.tech_state) : '';
    if ($('#itemNote')) $('#itemNote').value = item.note || '';

    renderStateButtons(item.inv_state);

    /* Foto k položce (FR-34) – karta se přepne na vybraný kus. */
    if (global.Foto && global.Foto.setItem) global.Foto.setItem(item);
  }

  function renderStateButtons(activeState) {
    document.querySelectorAll('.state-btn').forEach(function (button) {
      var isActive = button.dataset.state === activeState;
      button.classList.toggle('active', isActive);
      button.classList.toggle('ghost', !isActive);
    });
  }

  async function saveState(stateIn) {
    if (!state.lastItem) {
      toast('Nejprve naskenujte nebo vyberte kus.', false);
      return;
    }

    var techValue = $('#techState') && $('#techState').value;

    var result = await client().rpc('item_set_state', {
      item_id: state.lastItem.id,
      state_in: stateIn,
      tech_state_in: techValue ? Number(techValue) : null,
      note_in: ($('#itemNote') && $('#itemNote').value) || null
    });

    if (result.error) {
      toast('Stav nelze uložit: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    state.lastItem.inv_state = data.inv_state;
    state.lastItem.tech_state = data.tech_state;
    state.lastItem.note = data.note;

    renderStateButtons(data.inv_state);
    toast('Uloženo: ' + (Field.STATE_LABEL[data.inv_state] || data.inv_state) + '.');
    await loadItems();
  }

  /* --------------------------- historie skenů (FR-37) ---------------------- */

  async function loadScans() {
    if (!state.inventory) {
      state.scans = [];
      renderScans();
      return;
    }

    var result = await client().from('scans')
      .select('id, code, result, affected_items, scanned_at, source, group_id')
      .eq('inventory_id', state.inventory.id)
      .order('scanned_at', { ascending: false })
      .limit(20);

    state.scans = result.error ? [] : (result.data || []);
    renderScans();
  }

  function renderScans() {
    var body = $('#scanTable') && $('#scanTable').querySelector('tbody');
    if (!body) return;

    body.innerHTML = state.scans.map(function (scan) {
      return '<tr>' +
        '<td>' + esc(formatTime(scan.scanned_at)) + '</td>' +
        '<td>' + esc(scan.code) + '</td>' +
        '<td>' + esc(Field.scanResultLabel(scan.result)) +
          (scan.affected_items ? ' (' + scan.affected_items + ')' : '') + '</td>' +
        '<td>' + esc(scan.source || '—') + '</td>' +
        '</tr>';
    }).join('');

    show('#scanEmpty', state.scans.length === 0);

    var undo = $('#btnUndoLast');
    if (undo) undo.disabled = state.scans.length === 0;
  }

  function formatTime(value) {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleTimeString('cs-CZ');
    } catch (error) {
      return String(value);
    }
  }

  async function undoLast() {
    var scan = state.scans[0];
    if (!scan) {
      toast('Žádný sken k vrácení.', false);
      return;
    }

    var confirmed = await opts.confirm({
      title: 'Vrátit poslední sken',
      text: 'Sken „' + scan.code + '“ (' + Field.scanResultLabel(scan.result) +
        ') bude vrácen – kusy se vrátí do stavu „nevyhodnoceno“.',
      okLabel: 'Vrátit sken'
    });
    if (!confirmed) return;

    var result = await client().rpc('scan_revert', { scan_id: scan.id });
    if (result.error) {
      toast('Sken nelze vrátit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Vráceno ' + ((result.data && result.data.reverted) || 0) + ' kusů.');
    await loadItems();
    await loadScans();
  }

  /* --------------- odeslání ke schválení (FR-42) a protokol (FR-47) -------- */

  /**
   * Předkontrola před odesláním (RPC `inventory_submit_check`): server hlásí,
   * kolik kusů nemá vyhodnocený stav a kolik individuálně ověřovaných kusů
   * nemá vlastní sken (FR-42, FR-72).
   */
  async function refreshSubmitCheck() {
    if (!state.inventory) {
      setText('#submitCheckInfo', 'Vyberte inventuru.');
      return null;
    }

    var result = await client().rpc('inventory_submit_check', { inv_id: state.inventory.id });
    if (result.error) {
      setText('#submitCheckInfo', 'Kontrolu se nepodařilo provést: ' + errorMessage(result.error));
      return null;
    }

    var data = result.data || {};
    var missing = data.missing_items || [];
    var pending = Number(data.pending || 0);
    var missingIndividual = Number(data.missing_individual || 0);
    var parts = [];

    if (['submitted', 'approved', 'archived'].indexOf(data.status) !== -1) {
      parts.push('Inventura je ve stavu „' + invStatusLabel(data.status) +
        '“ – odesílat ji znovu není potřeba.');
    } else if (data.can_submit) {
      parts.push('Vše je vyhodnoceno (' + data.total +
        ' kusů) – inventuru lze odeslat účetní ke schválení.');
    } else {
      if (pending > 0) {
        parts.push('Nevyhodnoceno ' + pending + ' kusů – doplňte jejich stav.');
      }
      if (missingIndividual > 0) {
        parts.push('Vlastní (individuální) sken chybí u ' + missingIndividual + ' kusů: ' +
          missing.map(function (item) {
            return item.name + (item.code ? ' (' + item.code + ')' : '');
          }).join(', '));
      }
      if (pending === 0 && missingIndividual === 0) {
        parts.push('Inventura je ve stavu „' + invStatusLabel(data.status) +
          '“ – nejprve vytvořte QR kódy a inventuru zahajte.');
      }
    }

    setText('#submitCheckInfo', parts.join(' '));

    var submit = $('#btnFieldSubmit');
    if (submit) submit.disabled = !data.can_submit;

    return data;
  }

  /* Kontrola před odesláním na vyžádání (tlačítko) – kromě textu i jasný toast. */
  async function runSubmitCheck() {
    var data = await refreshSubmitCheck();
    if (!data) return;

    var info = $('#submitCheckInfo');
    if (info && info.scrollIntoView) info.scrollIntoView({ block: 'nearest' });

    if (['submitted', 'approved', 'archived'].indexOf(data.status) !== -1) {
      toast('Inventura už je ve stavu „' + invStatusLabel(data.status) +
        '“ – odesílat ji znovu není potřeba.');
      return;
    }

    if (data.can_submit) {
      toast('Kontrola v pořádku – všech ' + data.total +
        ' kusů vyhodnoceno. Můžete odeslat ke schválení.');
      return;
    }

    var parts = [];
    if (Number(data.pending || 0) > 0) parts.push('nevyhodnoceno ' + data.pending + ' kusů');
    if (Number(data.missing_individual || 0) > 0) {
      parts.push('chybí vlastní sken u ' + data.missing_individual + ' kusů');
    }
    toast('Inventuru zatím odeslat nelze – ' + (parts.join(', ') || 'viz kontrola výše') + '.', false);
  }

  async function submitInventory() {
    if (!state.inventory) {
      toast('Vyberte inventuru.', false);
      return;
    }

    var check = await refreshSubmitCheck();
    if (check && !check.can_submit) {
      toast('Inventuru zatím odeslat nelze – viz kontrola výše.', false);
      return;
    }

    var confirmed = await opts.confirm({
      title: 'Odeslat inventuru ke schválení',
      text: 'Inventura „' + state.inventory.name +
        '“ bude odeslána účetní. Do rozhodnutí ji nelze upravovat.',
      okLabel: 'Odeslat ke schválení'
    });
    if (!confirmed) return;

    var result = await client().rpc('inventory_submit', { inv_id: state.inventory.id });
    if (result.error) {
      toast('Odeslání se nezdařilo: ' + errorMessage(result.error), false);
      return;
    }

    toast('Inventura odeslána ke schválení účetní.');
    await loadInventories();
    await refreshSubmitCheck();
    if (global.QrNotify) global.QrNotify.send(true);
  }

  /** Protokol o inventuře v PDF (FR-47) – podklady dodá server. */
  async function downloadProtocol() {
    if (!state.inventory) {
      toast('Vyberte inventuru.', false);
      return;
    }

    if (!global.QrProtokol) {
      toast('Modul protokolu se nenačetl.', false);
      return;
    }

    var result = await client().rpc('inventory_protocol', { inv_id: state.inventory.id });
    if (result.error) {
      toast('Protokol se nepodařilo sestavit: ' + errorMessage(result.error), false);
      return;
    }

    var protocol = result.data || {};
    var summary = protocol.summary || {};
    setText('#protocolInfo', 'Protokol: ' + summary.total + ' kusů, vyhodnoceno ' +
      summary.percent + ' % (nalezeno ' + summary.found + ', nenalezeno ' + summary.not_found +
      '), skenů ' + ((protocol.scans || {}).total || 0) + '.');

    try {
      var bytes = await global.QrProtokol.buildProtocolPdf(protocol);
      global.QrProtokol.downloadPdf(bytes, 'protokol-' +
        String((protocol.inventory || {}).prefix || 'inventura').toLowerCase() + '.pdf');
      toast('Protokol stažen.');
    } catch (error) {
      toast('PDF se nepodařilo vytvořit: ' + errorMessage(error), false);
    }
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnFieldStart', function () { startInventory(); }],
      ['#btnFieldReload', function () { load(); }],
      ['#btnFieldReset', function () { resetInventory(); }],
      ['#btnScanStart', function () { startCamera(); }],
      ['#btnScanStop', function () { stopCamera(); }],
      ['#btnScanSubmit', function () {
        submitCode($('#scanInput') && $('#scanInput').value, 'manual');
      }],
      ['#btnUndoLast', function () { undoLast(); }],
      ['#btnSubmitCheck', function () { runSubmitCheck(); }],
      ['#btnFieldSubmit', function () { submitInventory(); }],
      ['#btnProtocolPdf', function () { downloadProtocol(); }]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    document.querySelectorAll('.state-btn').forEach(function (button) {
      button.addEventListener('click', function () { saveState(button.dataset.state); });
    });

    /* Filtr seznamu validovaných/nevalidovaných položek (upravaFaziCline.md). */
    var liveFilter = $('#liveFilter');
    if (liveFilter) liveFilter.addEventListener('change', renderLiveItems);

    var save = $('#btnSaveState');
    if (save) {
      save.addEventListener('click', function () {
        saveState(state.lastItem ? state.lastItem.inv_state : 'found');
      });
    }

    /* HID čtečka se chová jako klávesnice a posílá Enter (FR-30). */
    var input = $('#scanInput');
    if (input) {
      input.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        submitCode(input.value, 'hids');
        input.value = '';
      });
    }

    var select = $('#fieldInventory');
    if (select) {
      select.addEventListener('change', function () {
        state.inventory = state.inventories.filter(function (inv) {
          return inv.id === select.value;
        })[0] || null;
        state.lastItem = null;
        show('#lastItemWrap', false);
        setText('#lastItemInfo', '—');
        loadItems();
        loadScans();
        refreshSubmitCheck();
        syncInventoryModules();
        renderInventoryOverview();
      });
    }
  }

  global.QrTeren = {
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    loadInventories: loadInventories,
    loadItems: loadItems,
    loadScans: loadScans,
    renderInventoryOverview: renderInventoryOverview,
    openInventory: openInventory,
    resetInventory: resetInventory,
    startInventory: startInventory,
    startCamera: startCamera,
    stopCamera: stopCamera,
    submitCode: submitCode,
    saveState: saveState,
    undoLast: undoLast,
    refreshSubmitCheck: refreshSubmitCheck,
    refreshProgress: refreshProgress,
    submitInventory: submitInventory,
    downloadProtocol: downloadProtocol,
    selectItem: selectItem,
    renderProgress: renderProgress,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
