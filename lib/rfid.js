/* QR-Čtečka – RFID tagy (FR-57)
   ---------------------------------------------------------------------------
   Kapitola 9.6 (modul F), 12.4 (doplněk RFID) a 5.2 (hranice webu u hardwaru).

   **Co tahle obrazovka umí a co ne.** UHF čtečky se ovládají přes SPP/serial
   nebo firemní SDK a na iOS Safari Web Bluetooth vůbec není – nativní modul pro
   Zebra SDK tedy není součástí webové aplikace. Web ale umí dvě cesty, které
   v praxi stačí:

     • **HID režim (keyboard wedge)** – čtečka posílá EPC jako klávesy + Enter.
       Do pole „Tag z čtečky“ se načítá dávka, Enter ji potvrdí.
     • **Dávkový seznam** – čtečka umí načtené tagy vyexportovat (CSV/text);
       seznam se vloží do textového pole.

   Dávka se pak přidělí kusům třemi režimy (missing / codes / selected) jediným
   voláním RPC `inventory_assign_rfid`, které hlídá oprávnění, tarif, uzamčenou
   inventuru i jednoznačnost tagu.

   Čisté funkce (parsování dávky, normalizace tagu, popis výsledku) testuje
   tests/unit/rfid.test.js. */
'use strict';

(function (global) {
  var SUPPORTED_MODES = ['missing', 'codes', 'selected'];
  var MAX_QUEUE = 2000;

  var opts = null;
  var bound = false;
  var state = {
    inventory: null,
    overview: null,
    queue: [],       /* tagy načtené z čtečky */
    lastResult: null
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
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Normalizace tagu – stejně jako v databázi (FR-57). */
  function normalizeTag(value) {
    var text = String(value == null ? '' : value).replace(/[\s:\-]/g, '').toUpperCase();
    return text || '';
  }

  /** Vypadá hodnota jako EPC tag? (delší, jen hexadecimální znaky) */
  function looksLikeTag(value) {
    var text = String(value == null ? '' : value).trim();
    return text.length >= 8 && /^[0-9a-fA-F\s:\-]+$/.test(text);
  }

  /**
   * Rozparsuje vložený seznam tagů. Podporuje:
   *   • jeden tag na řádek,
   *   • `kód;tag` (nebo obráceně – pozná se to podle tvaru hodnot),
   *   • oddělovače `;`, tabulátor, čárka.
   * Vrací { tags: [...], pairs: [{code, tag}], invalid: [...] }.
   */
  function parseList(text) {
    var tags = [];
    var pairs = [];
    var invalid = [];

    String(text == null ? '' : text).split(/\r?\n/).forEach(function (line) {
      var raw = line.trim();
      if (!raw) return;

      var parts = raw.split(/[;\t,]/).map(function (p) { return p.trim(); })
        .filter(function (p) { return p !== ''; });

      if (parts.length === 1) {
        var only = normalizeTag(parts[0]);
        if (only.length < 4) invalid.push(raw);
        else tags.push(only);
        return;
      }

      var first = parts[0];
      var second = parts[1];
      var firstIsTag = looksLikeTag(first);
      var secondIsTag = looksLikeTag(second);

      var code = firstIsTag && !secondIsTag ? second : first;
      var tag = normalizeTag(firstIsTag && !secondIsTag ? first : second);

      if (tag.length < 4) { invalid.push(raw); return; }
      pairs.push({ code: String(code).trim(), tag: tag });
    });

    return { tags: tags, pairs: pairs, invalid: invalid };
  }

  /** Popis dávky pro UI (FR-57). */
  function queueText(queue) {
    var list = queue || [];
    if (!list.length) return 'Dávka je prázdná.';
    return 'V dávce je ' + list.length + ' tagů: ' + list.slice(0, 3).join(', ') +
      (list.length > 3 ? ' …' : '');
  }

  /** Přidá tag do dávky – bez duplicit, s horní mezí (FR-57). */
  function pushTag(queue, tag) {
    var list = (queue || []).slice();
    var value = normalizeTag(tag);

    if (!value) return { queue: list, added: false, reason: 'prázdný tag' };
    if (value.length < 4) return { queue: list, added: false, reason: 'tag je příliš krátký' };
    if (list.indexOf(value) >= 0) return { queue: list, added: false, reason: 'už je v dávce' };
    if (list.length >= MAX_QUEUE) return { queue: list, added: false, reason: 'dávka je plná' };

    list.push(value);
    return { queue: list, added: true };
  }

  /** Popis výsledku přidělení (FR-57). */
  function resultText(result) {
    var r = result || {};
    var parts = ['Přiděleno tagů: ' + (r.assigned || 0)];
    if (r.unused_count) parts.push('nepoužitých: ' + r.unused_count);
    if (r.error_count) parts.push('chyb: ' + r.error_count);
    return parts.join(' • ') + (r.message ? ' – ' + r.message : '');
  }

  /** Souhrn pro hlavičku karty. */
  function overviewText(overview) {
    var o = overview || {};
    if (!o.allowed) return o.message || 'RFID je doplněk k tarifu Velká organizace (FR-57).';
    if (!o.total) return 'V této inventuře zatím nejsou kusy.';
    return 'Tag má ' + (o.tagged || 0) + ' z ' + o.total + ' kusů (' + (o.percent || 0) + ' %).';
  }

  /** Chybí příznak v ceníku? */
  function planBlocked(overview) {
    return Boolean(overview && overview.allowed === false);
  }

  /* ------------------------------- načtení -------------------------------- */

  async function load() {
    if (!opts || !opts.cloud) return null;

    var invId = opts.inventoryId();
    state.inventory = invId || null;

    if (!invId) {
      setText('#rfidInfo', 'Vyberte prosím inventuru v kartě 1.');
      renderMissing([]);
      renderQueue();
      return null;
    }

    var result = await client().rpc('rfid_overview', { inv_id: invId });
    if (result.error) throw new Error(errorMessage(result.error));

    state.overview = result.data;
    setText('#rfidInfo', overviewText(result.data));

    var blocked = planBlocked(result.data);
    ['#btnRfidAssign', '#btnRfidSetOne', '#btnRfidAddTag'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.disabled = blocked;
    });

    renderMissing(result.data.missing_items || []);
    renderQueue();
    return result.data;
  }

  function renderMissing(items) {
    var body = $('#rfidMissingBody');
    if (!body) return;

    body.innerHTML = (items || []).map(function (item) {
      return '<tr><td class="nowrap">' + esc(item.code || '—') + '</td><td>' + esc(item.name) +
        '</td><td>' + esc(item.location || '—') + '</td></tr>';
    }).join('');
  }

  function renderQueue() {
    setText('#rfidQueueInfo', queueText(state.queue));
  }

  /* ------------------------------ akce ------------------------------------ */

  /** Přidá tag z pole (HID čtečka posílá EPC + Enter). */
  function addFromInput() {
    var input = $('#rfidInput');
    if (!input) return null;

    var result = pushTag(state.queue, input.value);
    if (result.added) {
      state.queue = result.queue;
      input.value = '';
      renderQueue();
    } else if (result.reason) {
      toast('Tag se nepřidal: ' + result.reason + '.', false);
    }
    return result;
  }

  /** Načte dávku z vloženého seznamu (nebo z pole, když je seznam prázdný). */
  function loadList() {
    var area = $('#rfidList');
    var text = area ? area.value : '';

    if (!text.trim()) {
      var input = $('#rfidInput');
      if (input && input.value.trim()) text = input.value;
    }

    var parsed = parseList(text);

    parsed.tags.forEach(function (tag) {
      var res = pushTag(state.queue, tag);
      if (res.added) state.queue = res.queue;
    });

    state.pairs = parsed.pairs;
    if (area) area.value = '';
    var input = $('#rfidInput');
    if (input) input.value = '';

    renderQueue();
    return parsed;
  }

  /** Přidělí dávku kusům (FR-57). */
  async function assign() {
    if (!state.inventory) throw new Error('Nejdřív vyberte inventuru.');

    var parsed = loadList();
    var mode = ($('#rfidMode') || {}).value || 'missing';

    var tags = mode === 'codes' ? [] : state.queue.slice();
    var pairs = mode === 'codes' ? parsed.pairs : [];

    if (!tags.length && !pairs.length) {
      throw new Error('Dávka je prázdná – načtěte tagy čtečkou nebo je vložte do seznamu.');
    }

    var result = await client().rpc('inventory_assign_rfid', {
      inv_id: state.inventory,
      mode_in: mode,
      tags_in: tags,
      item_ids_in: mode === 'selected' ? (opts.selectedIds ? opts.selectedIds() : []) : [],
      pairs_in: pairs
    });
    if (result.error) throw new Error(errorMessage(result.error));

    state.lastResult = result.data;
    state.queue = [];
    setText('#rfidResult', resultText(result.data));
    renderQueue();

    if (opts.onChanged) await opts.onChanged();
    await load();
    return result.data;
  }

  /** Přidělí tag jednomu kusu podle kódu (FR-57). */
  async function setOne() {
    var code = (($('#rfidItemCode') || {}).value || '').trim();
    var tag = (($('#rfidItemTag') || {}).value || '').trim();

    if (!code) throw new Error('Zadejte kód kusu.');
    if (!tag) throw new Error('Zadejte tag.');

    var found = await client()
      .from('items')
      .select('id, code, name')
      .eq('inventory_id', state.inventory)
      .eq('code', code)
      .maybeSingle();

    if (found.error) throw new Error(errorMessage(found.error));
    if (!found.data) throw new Error('Kus s kódem ' + code + ' v této inventuře není.');

    var result = await client().rpc('item_set_rfid', {
      item_id: found.data.id,
      tag_in: tag
    });
    if (result.error) throw new Error(errorMessage(result.error));

    $('#rfidItemTag').value = '';
    setText('#rfidResult', 'Kus ' + found.data.code + ' má nyní tag ' + result.data.rfid_tag + '.');
    if (opts.onChanged) await opts.onChanged();
    await load();
    return result.data;
  }

  /* ------------------------------- vazby ---------------------------------- */

  function bind() {
    if (bound) return;
    bound = true;

    var addBtn = $('#btnRfidAddTag');
    if (addBtn) addBtn.addEventListener('click', function () { addFromInput(); });

    /* HID čtečka posílá Enter – po každém EPC se tag zařadí do dávky. */
    var input = $('#rfidInput');
    if (input) {
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          addFromInput();
        }
      });
    }

    var clearBtn = $('#btnRfidClearQueue');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        state.queue = [];
        renderQueue();
        setText('#rfidResult', '—');
      });
    }

    var assignBtn = $('#btnRfidAssign');
    if (assignBtn) {
      assignBtn.addEventListener('click', async function () {
        assignBtn.disabled = true;
        try {
          var data = await assign();
          toast(resultText(data), (data.error_count || 0) === 0);
        } catch (error) {
          toast(errorMessage(error), false);
          setText('#rfidResult', errorMessage(error));
        } finally {
          assignBtn.disabled = false;
        }
      });
    }

    var oneBtn = $('#btnRfidSetOne');
    if (oneBtn) {
      oneBtn.addEventListener('click', async function () {
        oneBtn.disabled = true;
        try {
          var data = await setOne();
          toast('Tag přidělen kusu ' + data.code + '.', true);
        } catch (error) {
          toast(errorMessage(error), false);
          setText('#rfidResult', errorMessage(error));
        } finally {
          oneBtn.disabled = false;
        }
      });
    }
  }

  /** Inicializace (volá app.js po přihlášení). */
  function init(options) {
    opts = options || {};
    bind();
  }

  global.QrRfid = {
    /* čisté funkce */
    normalizeTag: normalizeTag,
    looksLikeTag: looksLikeTag,
    parseList: parseList,
    queueText: queueText,
    pushTag: pushTag,
    resultText: resultText,
    overviewText: overviewText,
    planBlocked: planBlocked,
    SUPPORTED_MODES: SUPPORTED_MODES,
    MAX_QUEUE: MAX_QUEUE,
    /* stav */
    getState: function () { return state; },
    /* API */
    init: init,
    load: load,
    addFromInput: addFromInput,
    loadList: loadList,
    assign: assign,
    setOne: setOne
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrRfid;
}

