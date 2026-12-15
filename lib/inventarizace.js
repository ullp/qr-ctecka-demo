/* QR-Čtečka – záložka „Inventarizace“: schválení a export (upravaFaziCline.md)
   ---------------------------------------------------------------------------
   Nová samostatná sekce (krok 4): seznam všech inventur bez ohledu na stav,
   filtrování a vyhledávání, editace položek (název, umístění, poznámka,
   příznaky cizí/zapůjčený), schválení tlačítkem „Inventarizovat“ a export
   do CSV/XLSX. O oprávněních rozhoduje server (RLS + RPC).

   Čistou funkci filterInventories testuje tests/unit/inventarizace.test.js. */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var state = { inventories: [], current: null, items: [] };

  var STATUS_LABEL = {
    draft: 'připravuje se',
    qr_generated: 'kódy vytvořeny',
    grouped: 'rozděleno do skupin',
    in_progress: 'QR validace',
    submitted: 'ke schválení',
    approved: 'schváleno',
    rejected: 'vráceno',
    archived: 'archiv'
  };

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Filtruje inventury podle hledaného názvu a stavu (case-insensitive). */
  function filterInventories(list, options) {
    var o = options || {};
    var search = String(o.search || '').trim().toLowerCase();
    var status = o.status || '';

    return (list || []).filter(function (inv) {
      if (status && inv.status !== status) return false;
      if (!search) return true;
      return String(inv.name || '').toLowerCase().indexOf(search) !== -1;
    });
  }

  function statusLabel(status) {
    return STATUS_LABEL[status] || status || '—';
  }

  /* ------------------------------- UI modul -------------------------------- */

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

  function client() { return opts.getClient(); }
  function toast(message, ok) { if (opts.toast) opts.toast(message, ok); }

  function errorMessage(error) {
    if (!error) return 'neznámá chyba';
    return error.message || error.details || error.hint || String(error);
  }

  function formatDate(value) {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleDateString('cs-CZ');
    } catch (error) {
      return String(value);
    }
  }

  /* ------------------------------ načtení ---------------------------------- */

  async function load() {
    var result = await client().from('inventories')
      .select('id, name, status, created_at, entity_id, entities(name, kind)')
      .order('created_at', { ascending: false })
      .limit(300);

    if (result.error) {
      var msg = 'Inventury se nepodařilo načíst: ' + errorMessage(result.error);
      toast(msg, false);
      state.inventories = [];
      renderTable();
      setText('#invzEmpty', msg);
      show('#invzEmpty', true);
      return;
    }

    setText('#invzEmpty', 'Zatím žádné inventury.');
    state.inventories = result.data || [];
    renderTable();
  }

  function renderTable() {
    var body = $('#invzBody');
    if (!body) return;

    var search = ($('#invzSearch') && $('#invzSearch').value) || '';
    var status = ($('#invzStatus') && $('#invzStatus').value) || '';
    var rows = filterInventories(state.inventories, { search: search, status: status });

    show('#invzEmpty', rows.length === 0);

    body.innerHTML = rows.map(function (inv) {
      var entity = inv.entities && inv.entities.name ? inv.entities.name : '—';
      var current = state.current && state.current.id === inv.id;

      return '<tr' + (current ? ' class="blocked"' : '') + '>' +
        '<td>' + esc(inv.name) + '</td>' +
        '<td>' + esc(statusLabel(inv.status)) + '</td>' +
        '<td>' + esc(formatDate(inv.created_at)) + '</td>' +
        '<td>' + esc(entity) + '</td>' +
        '<td><button class="btn ghost small" type="button" data-open="' + esc(inv.id) +
          '">Otevřít</button></td></tr>';
    }).join('');

    body.querySelectorAll('button[data-open]').forEach(function (button) {
      button.addEventListener('click', function () { open(button.getAttribute('data-open')); });
    });
  }

  async function open(id) {
    var inv = (state.inventories || []).filter(function (item) { return item.id === id; })[0];
    if (!inv) return;

    state.current = inv;
    renderTable();

    var result = await client().from('items')
      .select('id, code, name, location, note, inv_state, is_foreign, is_loaned')
      .eq('inventory_id', id)
      .order('name', { ascending: true })
      .order('idx', { ascending: true })
      .limit(300);

    if (result.error) {
      toast('Položky se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    state.items = result.data || [];
    renderItems();
    show('#invzDetailBody', true);

    if (global.QrExportUi) global.QrExportUi.setInventory(id, inv.name);

    setText('#invzDetailMeta', '„' + inv.name + '“ • stav: ' + statusLabel(inv.status) +
      ' • ' + state.items.length + ' kusů');
    setText('#invzInfo', 'Upravte položky a poté inventuru schvalte tlačítkem „Inventarizovat“.');
  }

  function renderItems() {
    var body = $('#invzItemsBody');
    if (!body) return;

    body.innerHTML = (state.items || []).map(function (item) {
      var st = item.inv_state === 'pending' ? 'nevyhodnoceno' : item.inv_state;

      return '<tr data-id="' + esc(item.id) + '">' +
        '<td>' + esc(item.code || '—') + '</td>' +
        '<td><input data-field="name" value="' + esc(item.name || '') + '" /></td>' +
        '<td><input data-field="location" value="' + esc(item.location || '') + '" /></td>' +
        '<td><input data-field="note" value="' + esc(item.note || '') + '" /></td>' +
        '<td class="check"><input type="checkbox" data-field="is_foreign"' +
          (item.is_foreign ? ' checked' : '') + ' /></td>' +
        '<td class="check"><input type="checkbox" data-field="is_loaned"' +
          (item.is_loaned ? ' checked' : '') + ' /></td>' +
        '<td>' + esc(st) + '</td>' +
        '<td><button class="btn ghost small" type="button" data-save="' + esc(item.id) +
          '">Uložit</button></td></tr>';
    }).join('');

    body.querySelectorAll('button[data-save]').forEach(function (button) {
      button.addEventListener('click', function () { saveItem(button.getAttribute('data-save'), button); });
    });
  }

  async function saveItem(id, button) {
    var row = document.querySelector('#invzItemsBody tr[data-id="' + id + '"]');
    if (!row) return;

    function value(field) {
      var el = row.querySelector('[data-field="' + field + '"]');
      return el ? el.value : '';
    }
    function checked(field) {
      var el = row.querySelector('[data-field="' + field + '"]');
      return el ? el.checked : false;
    }

    if (button) button.disabled = true;

    var result = await client().from('items').update({
      name: value('name').trim() || '—',
      location: value('location').trim() || null,
      note: value('note').trim() || null,
      is_foreign: checked('is_foreign'),
      is_loaned: checked('is_loaned')
    }).eq('id', id);

    if (button) button.disabled = false;

    if (result.error) {
      toast('Položku nelze uložit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Položka uložena.');
  }

  /* ------------------------------ schválení --------------------------------- */

  async function approve() {
    if (!state.current) {
      toast('Nejprve otevřete inventuru.', false);
      return;
    }

    if (state.current.status === 'approved' || state.current.status === 'archived') {
      toast('Inventura už je dokončená.', false);
      return;
    }

    if (state.current.status !== 'submitted') {
      toast('Inventuru nejprve odešlete ke schválení (záložka Inventura → Odeslání ke schválení).', false);
      return;
    }

    var confirmed = opts.confirm ? await opts.confirm({
      title: 'Schválit inventuru',
      text: 'Inventura „' + state.current.name + '“ bude schválena (s časovým razítkem) a označena jako dokončená.',
      okLabel: 'Schválit inventuru'
    }) : false;
    if (!confirmed) return;

    var result = await client().rpc('inventory_approve', { inv_id: state.current.id });
    if (result.error) {
      toast('Inventuru nelze schválit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Inventura schválena a označena jako dokončená.');
    var name = state.current.name;
    state.current = null;
    await load();
    show('#invzDetailBody', false);
    setText('#invzDetailMeta', 'Inventura „' + name + '“ je dokončená.');
  }

  /* -------------------------------- export --------------------------------- */

  async function exportData(kind) {
    if (!state.current) {
      toast('Nejprve otevřete inventuru.', false);
      return;
    }

    var result = await client().rpc('inventory_export', {
      inv_id: state.current.id,
      kind_in: kind,
      scope_in: 'all',
      mapping_in: null
    });

    if (result.error) {
      toast('Export se nezdařil: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};

    try {
      if (kind === 'xlsx') {
        await global.QrExport.downloadXlsx(data.columns, data.rows, data.filename);
      } else {
        global.QrExport.downloadCsv(
          global.QrExport.toCsv(data.columns, data.rows, ';'), data.filename);
      }
      setText('#invzInfo', global.QrExport.summaryText(data));
      toast('Export ' + kind.toUpperCase() + ' stažen (' +
        ((data.summary || {}).exported || 0) + ' řádků).');
    } catch (error) {
      toast('Soubor se nepodařilo sestavit: ' + errorMessage(error), false);
    }
  }

  /* ------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnInvzReload', function () { load(); }],
      ['#btnInvzApprove', function () { approve(); }],
      ['#btnInvzExportCsv', function () { exportData('csv'); }],
      ['#btnInvzExportXlsx', function () { exportData('xlsx'); }]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    var search = $('#invzSearch');
    if (search) search.addEventListener('input', renderTable);

    var status = $('#invzStatus');
    if (status) status.addEventListener('change', renderTable);
  }

  var api = {
    STATUS_LABEL: STATUS_LABEL,
    statusLabel: statusLabel,
    filterInventories: filterInventories,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    open: open,
    renderTable: renderTable,
    saveItem: saveItem,
    approve: approve,
    exportData: exportData,
    getState: function () { return state; }
  };

  global.QrInventarizace = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
