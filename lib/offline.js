/* QR-Čtečka – offline režim: fronta skenů a doposlání (FR-39)
   ---------------------------------------------------------------------------
   Kapitola 11.7 (offline režim a synchronizace): v terénu může vypadnout
   signál. Aplikace proto
     1. drží **frontu skenů** v prohlížeči (localStorage) – sken se uloží
        okamžitě a odešle se, až je připojení,
     2. **přednačte seznam kusů** inventury, aby šlo i bez sítě zobrazit
        název a stav kódu, který čtečka přečte,
     3. doposílá frontu automaticky po obnovení připojení (`online` událost)
        a tlačítkem „Doposlat frontu“.

   Fronta je **idempotentní**: server (`scan_code`) hlásí u už známého kódu
   „duplicate“, takže opakované doposlání nic nezdvojí (kapitola 4.4).

   Čisté funkce (práce s frontou, popisky) testuje tests/unit/offline.test.js;
   tady se jen dotýká localStorage a UI. */
'use strict';

(function (global) {
  var QUEUE_PREFIX = 'qr-ctecka.queue.';
  var ITEMS_PREFIX = 'qr-ctecka.items.';
  var MAX_QUEUE = 500;

  var opts = null;
  var bound = false;
  var state = { queue: [], inventoryId: null, flushing: false };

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
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  function queueKey(inventoryId) { return QUEUE_PREFIX + String(inventoryId || 'x'); }
  function itemsKey(inventoryId) { return ITEMS_PREFIX + String(inventoryId || 'x'); }

  /** Nová položka fronty (id je čas + náhodný kus, aby šla dohledat). */
  function makeEntry(code, source, now) {
    var stamp = now instanceof Date ? now.getTime() : Date.now();
    return {
      id: 'q' + stamp + '-' + Math.floor(Math.random() * 100000),
      code: String(code == null ? '' : code).trim(),
      source: source || 'offline',
      at: new Date(stamp).toISOString()
    };
  }

  /** Přidání do fronty – prázdné kódy a duplicity (stejný kód) se neukládají. */
  function enqueue(queue, entry) {
    var list = (queue || []).slice();
    if (!entry || !entry.code) return list;
    if (list.length >= MAX_QUEUE) return list;
    if (list.some(function (item) { return item.code === entry.code; })) return list;
    list.push(entry);
    return list;
  }

  function dequeue(queue, id) {
    return (queue || []).filter(function (item) { return item.id !== id; });
  }

  /** Popis fronty pro UI (FR-39). */
  function queueLabel(queue) {
    var list = queue || [];
    if (!list.length) return 'Fronta je prázdná – vše je odesláno.';
    return 'Ve frontě ' + list.length + ' skenů (čekají na připojení).';
  }

  /** Kód je ve frontě? (aby se stejný kód neukládal dvakrát) */
  function hasCode(queue, code) {
    var value = String(code == null ? '' : code).trim();
    return (queue || []).some(function (item) { return item.code === value; });
  }

  /** Rozdělí frontu na odeslané a zbylé podle výsledků doposlání. */
  function splitByResults(queue, results) {
    var done = {};
    (results || []).forEach(function (result) {
      if (result && result.ok) done[result.id] = true;
    });

    return {
      sent: (queue || []).filter(function (item) { return done[item.id]; }),
      remaining: (queue || []).filter(function (item) { return !done[item.id]; })
    };
  }

  function isOffline(navigatorLike) {
    var nav = navigatorLike || (global.navigator || {});
    return nav.onLine === false;
  }

  /* ------------------------------- úložiště ------------------------------- */

  function storage() {
    try {
      return global.localStorage || null;
    } catch (error) {
      return null; /* privátní režim prohlížeče */
    }
  }

  function read(key) {
    var store = storage();
    if (!store) return null;
    try {
      return JSON.parse(store.getItem(key) || 'null');
    } catch (error) {
      return null;
    }
  }

  function write(key, value) {
    var store = storage();
    if (!store) return false;
    try {
      store.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      return false;
    }
  }

  /** Načte frontu pro zvolenou inventuru a překreslí stav. */
  function load(inventoryId) {
    if (inventoryId) state.inventoryId = inventoryId;
    state.queue = read(queueKey(state.inventoryId)) || [];
    render();
    return state.queue;
  }

  /** Uloží kód do fronty (offline) a překreslí stav. */
  function enqueueCode(code, source) {
    var before = state.queue.length;
    state.queue = enqueue(state.queue, makeEntry(code, source));
    write(queueKey(state.inventoryId), state.queue);
    render();

    return state.queue.length !== before;
  }

  /** Přednačte seznam kusů inventury, aby šel offline zobrazit název kódu. */
  function cacheItems(inventoryId, items) {
    var slim = (items || []).map(function (item) {
      return {
        code: item.code,
        name: item.name,
        location: item.location,
        inv_state: item.inv_state
      };
    });

    write(itemsKey(inventoryId), { at: new Date().toISOString(), items: slim });
    return slim.length;
  }

  /** Najde kus v přednačteném seznamu (offline hledání podle kódu). */
  function findCachedItem(inventoryId, code) {
    var cached = read(itemsKey(inventoryId));
    if (!cached || !cached.items) return null;

    var value = String(code == null ? '' : code).trim().toUpperCase();
    return cached.items.filter(function (item) {
      return String(item.code || '').toUpperCase() === value;
    })[0] || null;
  }

  /* ------------------------------ doposlání ------------------------------- */

  /**
   * Odešle frontu na server. Server sám rozpozná skupinový kód i duplicitu,
   * takže doposlání je bezpečné opakovat.
   */
  async function flush(silent) {
    if (state.flushing) return null;
    if (!state.queue.length) {
      if (!silent) toast('Fronta je prázdná – není co doposlat.');
      return { sent: 0, failed: 0 };
    }

    state.flushing = true;
    var results = [];
    var sent = 0;
    var failed = 0;

    for (var i = 0; i < state.queue.length; i++) {
      var entry = state.queue[i];
      try {
        var result = await client().rpc('scan_code', {
          code_in: entry.code,
          device_in: (global.navigator && navigator.userAgent)
            ? navigator.userAgent.slice(0, 120) : null,
          source_in: 'offline'
        });

        if (result.error) {
          failed++;
          results.push({ id: entry.id, ok: false });
        } else {
          sent++;
          results.push({ id: entry.id, ok: true });
        }
      } catch (error) {
        failed++;
        results.push({ id: entry.id, ok: false });
      }
    }

    var split = splitByResults(state.queue, results);
    state.queue = split.remaining;
    write(queueKey(state.inventoryId), state.queue);
    render();
    state.flushing = false;

    if (!silent) {
      toast('Doposláno ' + sent + ' skenů' +
        (failed ? ', ' + failed + ' se nepodařilo (zkuste znovu)' : '') + '.');
    }

    if (opts.onFlushed) opts.onFlushed(sent, failed);
    return { sent: sent, failed: failed };
  }

  /* ------------------------------ vykreslení ------------------------------ */

  function render() {
    var offline = isOffline();
    var count = state.queue.length;

    setText('#offlineInfo', queueLabel(state.queue) +
      (offline ? ' Jste offline – skeny se ukládají do fronty.' : ' Připojení je v pořádku.'));

    var badge = $('#offlineBadge');
    if (badge) {
      badge.textContent = offline ? 'Offline' + (count ? ' • ' + count : '') : 'Online';
      badge.className = 'pill ' + (offline ? 'not_found' : 'found');
    }

    var button = $('#btnFlushQueue');
    if (button) {
      button.disabled = !count || state.flushing;
      button.textContent = count ? 'Doposlat frontu (' + count + ')' : 'Doposlat frontu';
    }

    var list = $('#offlineQueueBody');
    if (list) {
      list.innerHTML = state.queue.map(function (item) {
        return '<tr>' +
          '<td>' + esc(item.code) + '</td>' +
          '<td>' + esc(item.source) + '</td>' +
          '<td>' + esc(new Date(item.at).toLocaleTimeString('cs-CZ')) + '</td>' +
        '</tr>';
      }).join('');
    }

    show('#offlineQueueEmpty', count === 0);
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    var button = $('#btnFlushQueue');
    if (button) button.addEventListener('click', function () { flush(false); });

    var reload = $('#btnOfflineReload');
    if (reload) reload.addEventListener('click', function () { load(); });

    if (global.addEventListener) {
      global.addEventListener('online', function () {
        render();
        flush(true);
      });
      global.addEventListener('offline', function () { render(); });
    }
  }

  global.QrOffline = {
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    setInventory: function (inventoryId) { load(inventoryId); },
    enqueueCode: enqueueCode,
    cacheItems: cacheItems,
    findCachedItem: findCachedItem,
    flush: flush,
    render: render,
    isOffline: isOffline,
    makeEntry: makeEntry,
    enqueue: enqueue,
    dequeue: dequeue,
    queueLabel: queueLabel,
    hasCode: hasCode,
    splitByResults: splitByResults,
    queueKey: queueKey,
    itemsKey: itemsKey,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrOffline;
}

