/* QR-Čtečka – průběh inventury v reálném čase (FR-38) a přehled pro účetní
   (FR-40, FR-41)
   ---------------------------------------------------------------------------
   Synchronizace stojí na **Supabase Realtime**: odebíráme změny tabulek `items`
   a `scans` filtrované na vybranou inventuru a po každé změně si vyžádáme jen
   nový průběh (RPC `inventory_progress`) – přenáší se tedy jen počty, ne data.
   Když Realtime není k dispozici (nebo spojení vypadne), obrazovka se obnovuje
   **periodickým dotazem**, takže je použitelná i tam, kde websockety neprojdou.

   Přehled pro účetní (RPC `inventory_live`) ukazuje kdo, kolik a kde skenoval,
   tempo a odhad dokončení. Čisté funkce (popis tempa, odhadu, řádků tabulek)
   testuje tests/unit/live.test.js. */
'use strict';

(function (global) {
  var REFRESH_DEBOUNCE_MS = 600;      /* změny chodí v dávkách – obnovujeme jednou */
  var POLL_MS = 20000;                /* náhradní obnova, když Realtime neběží */
  var LIVE_WINDOW_MINUTES = 15;       /* okno pro tempo a odhad (FR-41) */

  var opts = null;
  var bound = false;
  var state = {
    inventoryId: null,
    channel: null,
    live: false,
    pollTimer: null,
    debounceTimer: null,
    lastCheckedAt: null,
    error: null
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

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Minuty čitelně: 0 → „—“, 45 → „45 min“, 130 → „2 h 10 min“ (FR-41). */
  function formatMinutes(minutes) {
    var m = Number(minutes);
    if (!isFinite(m) || m <= 0) return '—';
    var whole = Math.ceil(m);
    if (whole < 60) return whole + ' min';

    var hours = Math.floor(whole / 60);
    var rest = whole % 60;
    return rest ? hours + ' h ' + rest + ' min' : hours + ' h';
  }

  /** Popis tempa skenování (FR-41). */
  function paceText(live) {
    var l = live || {};
    var pace = Number(l.pace_per_minute);
    var win = Number(l.window_minutes) || LIVE_WINDOW_MINUTES;

    if (!isFinite(pace) || pace <= 0) {
      return 'Zatím bez tempa – za posledních ' + win + ' min nepřišel žádný sken.';
    }
    return 'Tempo ' + pace.toFixed(1).replace('.', ',') + ' kusů/min za posledních ' +
      win + ' min.';
  }

  /** Popis odhadu dokončení (FR-41). */
  function etaText(live) {
    var l = live || {};
    var pending = Number((l.summary || {}).pending) || 0;

    if (!pending) return 'Vše je vyhodnoceno – zbývá jen odeslat ke schválení (FR-42).';
    if (!l.eta_minutes) return 'Odhad dokončení zatím nelze spočítat (chybí tempo skenování).';

    var text = 'Zbývá ' + pending + ' kusů, odhad dokončení za ' +
      formatMinutes(l.eta_minutes);
    if (l.eta_at) {
      try {
        text += ' (kolem ' + new Date(l.eta_at).toLocaleTimeString('cs-CZ',
          { hour: '2-digit', minute: '2-digit' }) + ')';
      } catch (error) { /* čas není kritický */ }
    }
    return text + '.';
  }

  /** Řádky tabulky „kdo skenuje“ (FR-40). */
  function userRows(users) {
    var list = users || [];
    if (!list.length) {
      return '<tr><td colspan="5" class="muted small">Zatím nikdo neskenoval.</td></tr>';
    }

    return list.map(function (u) {
      var last = u.last_at
        ? new Date(u.last_at).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })
        : '—';

      return '<tr>' +
        '<td>' + esc(u.name) + '</td>' +
        '<td><span class="pill">' + esc(u.role) + '</span></td>' +
        '<td>' + esc(u.items) + '</td>' +
        '<td>' + esc(u.recent_items) + '</td>' +
        '<td>' + esc(last) + '</td></tr>';
    }).join('');
  }

  /** Řádky tabulky „kde“ (FR-40). */
  function placeRows(places) {
    var list = places || [];
    if (!list.length) {
      return '<tr><td colspan="4" class="muted small">Inventura nemá žádné kusy.</td></tr>';
    }

    return list.map(function (p) {
      return '<tr>' +
        '<td>' + esc(p.location) + '</td>' +
        '<td>' + esc(p.total) + '</td>' +
        '<td>' + esc(p.done) + '</td>' +
        '<td>' + esc(p.percent) + ' %</td></tr>';
    }).join('');
  }

  /** Souhrnný řádek pro lištu (FR-40). */
  function summaryText(live) {
    var s = (live || {}).summary || {};
    return 'Vyhodnoceno ' + (s.percent || 0) + ' % • nalezeno ' + (s.found || 0) +
      ' • nenalezeno ' + (s.not_found || 0) + ' • přemístěno ' + (s.moved || 0) +
      ' • přebytek ' + (s.surplus || 0) + ' • zbývá ' + (s.pending || 0) +
      ' z ' + (s.total || 0);
  }

  /* ------------------------------- vykreslení ------------------------------ */

  function render(live) {
    state.live = live;
    state.error = null;

    if (!live) {
      setText('#liveSummary', '—');
      setText('#livePace', '');
      setText('#liveEta', '');
      setText('#liveStatus', '');
      return;
    }

    setText('#liveSummary', summaryText(live));
    setText('#livePace', paceText(live));
    setText('#liveEta', etaText(live));

    var users = $('#liveUsersBody');
    if (users) users.innerHTML = userRows(live.users);
    var places = $('#livePlacesBody');
    if (places) places.innerHTML = placeRows(live.places);

    setText('#liveScanners', String(live.scanners || 0));
    renderStatus();
  }

  function renderStatus() {
    var badge = $('#liveBadge');
    var info = $('#liveStatus');
    var checked = state.lastCheckedAt
      ? new Date(state.lastCheckedAt).toLocaleTimeString('cs-CZ',
          { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : '—';

    if (badge) {
      badge.textContent = state.live ? 'Naživo' : 'Obnovuje se dotazem';
      badge.className = 'pill ' + (state.live ? 'found' : '');
    }
    if (info) {
      info.textContent = state.error
        ? 'Naposledy se nepodařilo obnovit (' + state.error + ').'
        : 'Naposledy obnoveno ' + checked + '.';
    }
  }

  /* -------------------------------- obnova --------------------------------- */

  function scheduleRefresh(delay) {
    if (state.debounceTimer) global.clearTimeout(state.debounceTimer);
    state.debounceTimer = global.setTimeout(function () {
      state.debounceTimer = null;
      refresh().catch(function () { /* chybu zobrazí refresh sám */ });
    }, delay == null ? REFRESH_DEBOUNCE_MS : delay);
  }

  async function refresh() {
    if (!state.inventoryId) {
      render(null);
      return null;
    }

    try {
      var res = await client().rpc('inventory_live', {
        inv_id: state.inventoryId,
        window_minutes_in: LIVE_WINDOW_MINUTES
      });
      if (res.error) throw res.error;

      state.lastCheckedAt = new Date();
      render(res.data);
      /* Průběh v terénu se dorovná jen počty – seznam kusů se nepřenačítá. */
      if (opts.onRefreshed) opts.onRefreshed(res.data);
      return res.data;
    } catch (error) {
      state.error = errorMessage(error);
      renderStatus();
      throw error;
    }
  }

  /* --------------------------- Realtime (FR-38) ---------------------------- */

  function unsubscribe() {
    if (state.channel) {
      try {
        client().removeChannel(state.channel);
      } catch (error) { /* kanál už může být zavřený */ }
      state.channel = null;
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = global.setInterval(function () {
      if (global.document && global.document.hidden) return;
      refresh().catch(function () { /* chybu zobrazí refresh sám */ });
    }, POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      global.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  /**
   * Odběr změn pro vybranou inventuru. Když se nepodaří přihlásit, přepneme na
   * periodický dotaz – obrazovka musí fungovat i bez websocketů.
   */
  function subscribe() {
    unsubscribe();
    if (!state.inventoryId) return;

    var sb = client();
    if (!sb.channel) {
      startPolling();
      renderStatus();
      return;
    }

    try {
      state.channel = sb.channel('inventura-' + state.inventoryId)
        .on('postgres_changes',
          { event: '*', schema: 'public', table: 'items',
            filter: 'inventory_id=eq.' + state.inventoryId },
          function () { scheduleRefresh(); })
        .on('postgres_changes',
          { event: '*', schema: 'public', table: 'scans',
            filter: 'inventory_id=eq.' + state.inventoryId },
          function () { scheduleRefresh(); })
        .subscribe(function (status) {
          state.live = status === 'SUBSCRIBED';
          if (state.live) stopPolling(); else startPolling();
          renderStatus();
          if (opts.onStatus) opts.onStatus(state.live ? 'live' : 'polling');
        });
    } catch (error) {
      state.live = false;
      startPolling();
      renderStatus();
    }
  }

  /** Změna vybrané inventury – přesměrujeme odběr i obnovu. */
  function setInventory(inventoryId) {
    var next = inventoryId || null;
    if (next === state.inventoryId) return;

    state.inventoryId = next;
    subscribe();
    refresh().catch(function () { /* chybu zobrazí refresh sám */ });
  }

  function init(options) {
    opts = options || opts;
    if (bound) return;
    bound = true;

    var button = $('#liveRefresh');
    if (button) {
      button.addEventListener('click', function () {
        refresh().catch(function () { /* chybu zobrazí refresh sám */ });
      });
    }

    /* Po návratu na kartu se stav dorovná (mobil aplikaci uspává). */
    if (global.document) {
      global.document.addEventListener('visibilitychange', function () {
        if (!global.document.hidden) refresh().catch(function () { /* obnova */ });
      });
    }
  }

  var api = {
    init: init,
    setInventory: setInventory,
    refresh: refresh,
    subscribe: subscribe,
    unsubscribe: unsubscribe,
    startPolling: startPolling,
    stopPolling: stopPolling,
    getState: function () { return state; },
    /* čisté funkce */
    formatMinutes: formatMinutes,
    paceText: paceText,
    etaText: etaText,
    userRows: userRows,
    placeRows: placeRows,
    summaryText: summaryText,
    LIVE_WINDOW_MINUTES: LIVE_WINDOW_MINUTES
  };

  global.QrLive = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
