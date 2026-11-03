/* QR-Čtečka – napojení na účetní systémy (FR-54)
   ---------------------------------------------------------------------------
   Kapitola 9.6 (modul F). Předvolby (`integration_presets`) nesou, jaké názvy
   sloupců daný systém očekává, jaký má oddělovač a formát. Jedno mapování
   slouží **oběma směry**:
     • export – naše sloupce se přejmenují na jejich,
     • import – v jejich souboru se podle stejných názvů najdou naše pole.
   Export zajišťuje RPC `integration_export` (u Pohody vygeneruje XML
   dataPack), import využívá stávající import s mapováním z předvolby.

   Čisté funkce testuje tests/unit/integrace.test.js. */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var state = { presets: [] };

  var SYSTEM_LABEL = {
    pohoda: 'Pohoda',
    helios: 'Helios',
    ginis: 'GINIS',
    money: 'Money',
    generic: 'obecný'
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

  function toast(message, ok) {
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  function systemLabel(system) { return SYSTEM_LABEL[system] || system || '—'; }

  /** Popisek předvolby pro výběr v UI (FR-54). */
  function presetLabel(preset) {
    var p = preset || {};
    return (p.name || p.code || '—') + ' (' + String(p.format || 'csv').toUpperCase() + ')';
  }

  /** Popis předvolby jednou větou (FR-54). */
  function presetLine(preset) {
    var p = preset || {};
    var mapped = Object.keys(p.mapping || {}).length;

    return systemLabel(p.system) + ' • ' +
      (p.kind === 'import' ? 'import' : 'export') + ' • ' +
      String(p.format || 'csv').toUpperCase() +
      (p.format === 'csv' ? ' (oddělovač „' + (p.delimiter || ';') + '“)' : '') +
      ' • ' + (mapped ? mapped + ' mapovaných sloupců' : 'výchozí názvy sloupců') +
      (p.note ? ' • ' + p.note : '');
  }

  function byKind(presets, kind) {
    return (presets || []).filter(function (preset) {
      return preset && preset.kind === kind && preset.active !== false;
    });
  }

  function presetByCode(presets, code) {
    return (presets || []).filter(function (preset) { return preset.code === code; })[0] || null;
  }

  /** Popis exportu pro účetní systém (FR-54). */
  function exportSummary(result) {
    var r = result || {};
    var s = r.summary || {};
    return (r.preset ? r.preset.name + ' • ' : '') +
      (r.format === 'xml'
        ? 'XML pro ' + systemLabel((r.preset || {}).system)
        : (s.exported || 0) + ' řádků') +
      (r.filename ? ' • ' + r.filename : '');
  }

  /* ------------------------------- načítání ------------------------------- */

  async function loadPresets() {
    var result = await client().from('integration_presets')
      .select('code, name, system, kind, format, delimiter, encoding, mapping, note, active')
      .eq('active', true)
      .order('sort', { ascending: true });

    if (result.error) {
      setText('#integrationInfo', 'Předvolby se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    state.presets = result.data || [];
    fillSelect('#integrationPreset', byKind(state.presets, 'export'),
      'bez předvolby (vlastní názvy)');
    fillSelect('#importPreset', byKind(state.presets, 'import'),
      'bez předvolby (auto podle hlaviček)');
    setText('#integrationInfo', state.presets.length + ' předvoleb pro účetní systémy ' +
      '(Pohoda, Helios, GINIS, Money) – FR-54.');
  }

  function fillSelect(sel, presets, emptyLabel) {
    var select = $(sel);
    if (!select) return;

    var keep = select.value;
    select.innerHTML = '<option value="">' + esc(emptyLabel) + '</option>' +
      presets.map(function (preset) {
        return '<option value="' + esc(preset.code) + '">' + esc(presetLabel(preset)) + '</option>';
      }).join('');

    if (presets.some(function (preset) { return preset.code === keep; })) select.value = keep;
  }

  /* -------------------------------- export -------------------------------- */

  async function runExport() {
    var select = $('#integrationPreset');
    var code = select && select.value;
    var inventoryId = opts.inventoryId ? opts.inventoryId() : null;

    if (!inventoryId) {
      toast('Nejprve vyberte inventuru (kontrola výstupu nebo detail v archivu).', false);
      return;
    }
    if (!code) {
      toast('Vyberte účetní systém, pro který chcete exportovat.', false);
      return;
    }

    var scope = ($('#exportScope') && $('#exportScope').value) || 'all';
    var result = await client().rpc('integration_export', {
      inv_id: inventoryId,
      preset_code: code,
      scope_in: scope
    });

    if (result.error) {
      toast('Export pro účetní systém se nezdařil: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};

    try {
      if (data.format === 'xml') {
        global.QrExport.download(
          new Blob([data.content], { type: 'application/xml;charset=utf-8' }), data.filename);
      } else if (data.format === 'xlsx') {
        await global.QrExport.downloadXlsx(data.columns, data.rows, data.filename);
      } else {
        global.QrExport.downloadCsv(
          global.QrExport.toCsv(data.columns, data.rows, data.delimiter || ';'), data.filename);
      }

      setText('#integrationInfo', exportSummary(data));
      toast('Export pro ' + systemLabel((data.preset || {}).system) + ' stažen.');
      if (global.QrExportUi) global.QrExportUi.loadExports();
    } catch (error) {
      toast('Soubor se nepodařilo sestavit: ' + errorMessage(error), false);
    }
  }

  function selectedPreset(kind, code) {
    return presetByCode(byKind(state.presets, kind), code);
  }

  /** Mapování z předvolby pro import (FR-54) – používá ho záložka Seznam. */
  function importMapping(code) {
    var preset = selectedPreset('import', code);
    return preset ? preset.mapping || {} : null;
  }

  function importDelimiter(code) {
    var preset = selectedPreset('import', code);
    return preset && preset.format === 'csv' ? preset.delimiter : null;
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnIntegrationExport', runExport],
      ['#btnPresetsReload', loadPresets]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    var select = $('#integrationPreset');
    if (select) {
      select.addEventListener('change', function () {
        var preset = selectedPreset('export', select.value);
        setText('#integrationInfo', preset ? presetLine(preset) :
          state.presets.length + ' předvoleb pro účetní systémy (FR-54).');
      });
    }
  }

  global.QrIntegrace = {
    SYSTEM_LABEL: SYSTEM_LABEL,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: loadPresets,
    runExport: runExport,
    systemLabel: systemLabel,
    presetLabel: presetLabel,
    presetLine: presetLine,
    byKind: byKind,
    presetByCode: presetByCode,
    exportSummary: exportSummary,
    importMapping: importMapping,
    importDelimiter: importDelimiter,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrIntegrace;
}
