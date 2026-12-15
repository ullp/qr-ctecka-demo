/* QR-Čtečka – export výsledku inventury do CSV a XLSX (FR-48)
   ---------------------------------------------------------------------------
   Data dodává server (RPC `inventory_export`, migrace 0032): řádky, sloupce
   (volitelně přejmenované pro účetnictví) a záznam o exportu. Tento modul
   sestaví soubor v prohlížeči:
     • CSV – vlastní serializace (oddělovač ; nebo , , uvozovky, BOM pro Excel),
     • XLSX – knihovna SheetJS z CDN (stejná jako u importu, kapitola 11.8).

   Čisté funkce (formát buňky, serializace CSV, popis souhrnu) testuje
   tests/unit/export.test.js. */
'use strict';

(function (global) {
  var XLSX_CDN = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';

  var SCOPE_LABEL = {
    all: 'všechny kusy',
    found: 'jen nalezené',
    diff: 'jen rozdíly (nenalezené, přemístěné, přebytek)',
    pending: 'jen nevyhodnocené'
  };

  var opts = null;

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

  function scopeLabel(scope) { return SCOPE_LABEL[scope] || SCOPE_LABEL.all; }

  /** Formát jedné buňky: datum čitelně, čísla s desetinnou čárkou. */
  function formatCell(key, value) {
    if (value === null || value === undefined || value === '') return '';

    if (key === 'nalez') {
      var d = new Date(value);
      if (!isNaN(d.getTime())) {
        var pad = function (n) { return (n < 10 ? '0' : '') + n; };
        return d.getDate() + '.' + (d.getMonth() + 1) + '.' + d.getFullYear() + ' ' +
          pad(d.getHours()) + ':' + pad(d.getMinutes());
      }
      return String(value);
    }

    if (key === 'hodnota_czk') {
      var num = Number(value);
      if (!isNaN(num)) return num.toFixed(2).replace('.', ',');
      return String(value);
    }

    return String(value);
  }

  /** Jedna buňka CSV – uvozovky jen když je potřeba (oddělovač, uvozovka, zlom). */
  function escapeCell(value, delimiter) {
    var text = String(value == null ? '' : value);
    var sep = delimiter || ';';
    if (text.indexOf(sep) === -1 && text.indexOf('"') === -1 &&
        text.indexOf('\n') === -1 && text.indexOf('\r') === -1) {
      return text;
    }
    return '"' + text.replace(/"/g, '""') + '"';
  }

  /** CSV včetně BOM (Excel ve Windows bez něj rozbije diakritiku). */
  function toCsv(columns, rows, delimiter) {
    var sep = delimiter || ';';
    var cols = columns || [];
    var lines = [cols.map(function (col) { return escapeCell(col.label, sep); }).join(sep)];

    (rows || []).forEach(function (row) {
      lines.push(cols.map(function (col) {
        return escapeCell(formatCell(col.key, row[col.key]), sep);
      }).join(sep));
    });

    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }

  /** Matice pro XLSX (hlavička + řádky). */
  function toMatrix(columns, rows) {
    var cols = columns || [];
    return [cols.map(function (col) { return col.label; })].concat(
      (rows || []).map(function (row) {
        return cols.map(function (col) { return formatCell(col.key, row[col.key]); });
      }));
  }

  /** Popis exportu jednou větou (FR-48). */
  function summaryText(exported) {
    var e = exported || {};
    var s = e.summary || {};
    return (e.inventory ? '„' + e.inventory.name + '“ • ' : '') +
      scopeLabel(e.scope) + ' • ' + (s.exported || 0) + ' z ' + (s.total || 0) + ' kusů' +
      (Number(s.skipped || 0) ? ' (' + s.skipped + ' vynecháno)' : '') +
      ' • ' + String(e.kind || 'csv').toUpperCase();
  }

  /* ------------------------------- soubory -------------------------------- */

  function download(blob, filename) {
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');

    link.href = url;
    link.download = filename || 'export.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  function downloadCsv(text, filename) {
    download(new Blob([text], { type: 'text/csv;charset=utf-8' }), filename);
  }

  function loadXlsxLib() {
    return new Promise(function (resolve, reject) {
      if (global.XLSX) return resolve(global.XLSX);

      var script = document.createElement('script');
      script.src = XLSX_CDN;
      script.onload = function () {
        if (global.XLSX) resolve(global.XLSX);
        else reject(new Error('Knihovna pro XLSX se nenačetla.'));
      };
      script.onerror = function () {
        reject(new Error('Nepodařilo se načíst knihovnu pro XLSX z CDN.'));
      };
      document.head.appendChild(script);
    });
  }

  async function downloadXlsx(columns, rows, filename) {
    var XLSX = await loadXlsxLib();
    var sheet = XLSX.utils.aoa_to_sheet(toMatrix(columns, rows));
    var book = XLSX.utils.book_new();

    XLSX.utils.book_append_sheet(book, sheet, 'Inventura');
    var out = XLSX.write(book, { bookType: 'xlsx', type: 'array' });
    download(new Blob([out], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }), filename);
  }

  /* ------------------------------- načítání ------------------------------- */

  var companyIdCache = null;
  var state = { profiles: [], exports: [], inventoryId: null, inventoryName: null };

  async function currentCompanyId() {
    if (companyIdCache) return companyIdCache;
    var user = (opts.user && opts.user()) || {};
    if (!user.id) return null;

    var result = await client().from('profiles')
      .select('company_id').eq('user_id', user.id).maybeSingle();
    if (result.error || !result.data) return null;

    companyIdCache = result.data.company_id;
    return companyIdCache;
  }

  /** Mapování sloupců z uložených profilů importu (FR-12) pro export (FR-48). */
  async function loadMappings() {
    var select = $('#exportMapping');
    if (!select) return;

    var companyId = await currentCompanyId();
    if (!companyId) return;

    var result = await client().from('import_profiles')
      .select('name, mapping').eq('company_id', companyId).order('name');

    if (result.error) return;

    state.profiles = result.data || [];
    select.innerHTML = '<option value="">výchozí názvy sloupců</option>' +
      state.profiles.map(function (profile) {
        return '<option value="' + esc(profile.name) + '">' + esc(profile.name) + '</option>';
      }).join('');
  }

  function formatDateTime(value) {
    if (!value) return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('cs-CZ');
  }

  async function loadExports() {
    var body = $('#exportsBody');
    if (!body) return;

    var companyId = await currentCompanyId();
    if (!companyId) return;

    var result = await client().rpc('company_exports', { cid: companyId, limit_in: 10 });
    if (result.error) {
      body.innerHTML = '<tr><td colspan="5">Přehled se nepodařilo načíst: ' +
        esc(errorMessage(result.error)) + '</td></tr>';
      return;
    }

    state.exports = result.data || [];
    body.innerHTML = state.exports.map(function (entry) {
      return '<tr>' +
        '<td>' + esc(formatDateTime(entry.created_at)) + '</td>' +
        '<td>' + esc(String(entry.kind || '').toUpperCase()) +
          '<div class="muted small">' + esc((entry.filters || {}).scope || 'all') + '</div></td>' +
        '<td>' + esc(entry.inventory_name || '—') + '</td>' +
        '<td>' + Number(entry.rows_count || 0) + '</td>' +
        '<td>' + esc(entry.actor_name || '—') + '</td>' +
      '</tr>';
    }).join('');

    show('#exportsEmpty', state.exports.length === 0);
    setText('#exportsInfo', state.exports.length
      ? 'Posledních ' + state.exports.length + ' exportů firmy.'
      : 'Zatím žádný export.');
  }

  /* -------------------------------- export -------------------------------- */

  function selectedMapping() {
    var select = $('#exportMapping');
    var name = select && select.value;
    if (!name) return null;

    var profile = (state.profiles || []).filter(function (p) { return p.name === name; })[0];
    return (profile && profile.mapping) || null;
  }

  async function run(kind) {
    if (!state.inventoryId) {
      toast('Nejprve vyberte inventuru (kontrola výstupu nebo detail v archivu).', false);
      return;
    }

    var scope = ($('#exportScope') && $('#exportScope').value) || 'all';
    var delimiter = ($('#exportDelimiter') && $('#exportDelimiter').value) || ';';

    var result = await client().rpc('inventory_export', {
      inv_id: state.inventoryId,
      kind_in: kind,
      scope_in: scope,
      mapping_in: selectedMapping()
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
          global.QrExport.toCsv(data.columns, data.rows, delimiter), data.filename);
      }

      setText('#exportInfo', global.QrExport.summaryText(data));
      toast('Export ' + kind.toUpperCase() + ' stažen (' +
        (data.summary || {}).exported + ' řádků).');
      await loadExports();
    } catch (error) {
      toast('Soubor se nepodařilo sestavit: ' + errorMessage(error), false);
    }
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnExportCsv', function () { run('csv'); }],
      ['#btnExportXlsx', function () { run('xlsx'); }],
      ['#btnExportsReload', loadExports]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });
  }

  global.QrExport = {
    SCOPE_LABEL: SCOPE_LABEL,
    scopeLabel: scopeLabel,
    formatCell: formatCell,
    escapeCell: escapeCell,
    toCsv: toCsv,
    toMatrix: toMatrix,
    summaryText: summaryText,
    download: download,
    downloadCsv: downloadCsv,
    downloadXlsx: downloadXlsx,
    loadXlsxLib: loadXlsxLib
  };

  global.QrExportUi = {
    init: function (options) {
      opts = options;
      if (!opts.bound) { bind(); opts.bound = true; }
    },
    load: async function () {
      await loadMappings();
      await loadExports();
    },
    setInventory: function (id, name) {
      state.inventoryId = id;
      state.inventoryName = name || null;
      setText('#exportInventory', name ? 'Vybraná inventura: ' + name : 'Vyberte inventuru.');
    },
    run: run,
    loadExports: loadExports,
    loadMappings: loadMappings,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrExport;
}
