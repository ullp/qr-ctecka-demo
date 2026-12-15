/* QR-Čtečka – záložka „Štítky“: náhled a tisk na A4 archy (FR-20, FR-21, FR-23, FR-25, FR-26)
   ---------------------------------------------------------------------------
   Rozvržení počítá app/lib/labels.js (testované v Node) a PDF staví
   app/lib/printing.js (pdf-lib + QR knihovna z CDN). Tento modul je jen
   propojení s UI a daty ze záložky „Seznam“ – nebo z **archivu dokončených
   inventur** (FR-26: opakovaný tisk štítků z archivu). */
'use strict';

(function (global) {
  var Labels = global.QrLabels;
  var Printing = global.QrPrinting;

  var opts = null;
  var bound = false;
  var companyIdCache = null;
  var state = {
    templates: [],
    groupSelection: {},
    archive: [],
    archiveItems: [],
    archiveId: null,
    ready: [],
    readyItems: [],
    readyId: null,
    labelSets: []
  };

  function client() { return opts.getClient(); }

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

  function seznamState() {
    return opts.seznamState ? opts.seznamState() : {};
  }

  function kindValue() {
    return ($('#labelKind') && $('#labelKind').value) || 'both';
  }

  /* ------------------------------ šablony (FR-25) -------------------------- */

  async function loadTemplates() {
    var select = $('#labelTemplate');
    if (!select) return;

    var result = await opts.getClient().from('label_templates')
      .select('id, company_id, name, sheet_w_mm, sheet_h_mm, label_w_mm, label_h_mm, ' +
        'cols, rows, margin_top_mm, margin_left_mm, gap_x_mm, gap_y_mm, qr_mm, is_default')
      .order('is_default', { ascending: false })
      .order('label_w_mm', { ascending: true });

    if (result.error) {
      setText('#labelInfo', 'Šablony se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    state.templates = result.data || [];

    select.innerHTML = state.templates.map(function (template) {
      var t = Labels.normalizeTemplate(template);
      return '<option value="' + esc(template.id) + '">' + esc(t.name) + '</option>';
    }).join('');

    var preferred = state.templates.filter(function (template) {
      return template.is_default || template.company_id === null;
    })[0] || state.templates[0];

    if (preferred) {
      select.value = preferred.id;
      applyTemplateDefaults();
    }

    refreshInfo();
  }

  function selectedTemplate() {
    var select = $('#labelTemplate');
    var id = select && select.value;
    var template = state.templates.filter(function (item) { return item.id === id; })[0]
      || state.templates[0] || null;
    return template;
  }

  function applyTemplateDefaults() {
    var template = selectedTemplate();
    var qrInput = $('#qrSize');
    if (template && qrInput) qrInput.value = Labels.normalizeTemplate(template).qr_mm;
  }

  /* ------------------------------- rozsah tisku ---------------------------- */

  /**
   * Zdroj kusů: aktuální inventura ze záložky Seznam, nebo dokončená inventura
   * z archivu (FR-26 – opakovaný tisk štítků z archivu).
   */
  function sourceMode() {
    return ($('#labelSource') && $('#labelSource').value) || 'ready';
  }

  function currentInventory() {
    if (sourceMode() === 'assets') return null;
    if (sourceMode() === 'archive') {
      var entry = (state.archive || []).filter(function (item) {
        return item.id === state.archiveId;
      })[0];
      return entry ? { id: entry.id, name: entry.name, prefix: entry.prefix } : null;
    }
    if (sourceMode() === 'ready') {
      var ready = (state.ready || []).filter(function (item) {
        return item.id === state.readyId;
      })[0];
      return ready ? { id: ready.id, name: ready.name, prefix: ready.prefix } : null;
    }
    return seznamState().inventory || null;
  }

  function currentItems() {
    if (sourceMode() === 'archive') return state.archiveItems || [];
    if (sourceMode() === 'ready') return state.readyItems || [];
    if (sourceMode() === 'assets') return state.assetItems || [];
    return seznamState().items || [];
  }

  /** Načte seznamy označené „k inventarizaci" (upravaFaziCline.md). */
  async function loadReadyList() {
    var select = $('#labelReadySelect');
    if (!select) return;

    var result = await client().from('inventories')
      .select('id, name, prefix, ready_for_inventory')
      .eq('ready_for_inventory', true)
      .order('created_at', { ascending: false })
      .limit(200);

    if (result.error) {
      setText('#labelInfo', 'Seznamy k inventarizaci se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    state.ready = result.data || [];
    select.innerHTML = state.ready.length
      ? state.ready.map(function (entry) {
          return '<option value="' + esc(entry.id) + '">' + esc(entry.name) +
            (entry.prefix ? ' (' + esc(entry.prefix) + ')' : '') + '</option>';
        }).join('')
      : '<option value="">— žádný seznam k inventarizaci —</option>';

    state.readyId = state.ready.length ? state.ready[0].id : null;
    await loadReadyItems();
  }

  async function loadReadyItems() {
    if (!state.readyId) {
      state.readyItems = [];
      refreshInfo();
      return;
    }

    var result = await client().from('items')
      .select('code, name, location, inv_state, individual_only')
      .eq('inventory_id', state.readyId)
      .order('name', { ascending: true })
      .limit(2000);

    state.readyItems = result.error ? [] : (result.data || []);
    refreshInfo();
    renderPreview();
  }

  /** Karty majetku (Správa majetku): podle filtru ze seznamu, nebo jedna karta.
   *  Vyřazené se netisknou, pokud si je uživatel sám nevyfiltroval. */
  async function loadAssetItems() {
    var f = state.assetFilter || {};
    var rows = f.asset ? [f.asset] : [];
    if (!f.asset) {
      var companyId = opts.companyId ? opts.companyId() : await currentCompanyId();
      var total = companyId ? 1 : 0;
      while (rows.length < total) {
        var result = await client().rpc('assets_list', { cid: companyId, search_in: f.search || null,
          entity_in: f.entity || null, status_in: f.status || null, limit_in: 2000, offset_in: rows.length });
        if (result.error) {
          toast('Karty majetku se nepodařilo načíst: ' + errorMessage(result.error), false);
          rows = [];
          break;
        }
        var page = (result.data || {}).data || [];
        if (!page.length) break;
        rows = rows.concat(page);
        total = Number(result.data.total || 0);
      }
      if (!f.status) rows = rows.filter(function (a) { return a.status !== 'retired'; });
    }
    state.assetItems = rows.map(function (a) {
      return { code: a.code, name: a.name, location: a.location };
    });
  }

  /** Otevře tisk štítků pro karty majetku (volá záložka Majetek). */
  function openForAssets(filter) {
    state.assetFilter = filter || {};
    var source = $('#labelSource');
    if (source) source.value = 'assets';
    if ($('#labelScope')) $('#labelScope').value = 'all';
    if ($('#labelKind')) $('#labelKind').value = 'majetek';
    if (opts.goToTab) opts.goToTab('stitky'); /* přepnutí záložky data načte */
  }

  /** Načte seznam dokončených inventur pro tisk z archivu (FR-26). */
  async function loadArchiveList() {
    var select = $('#labelArchiveSelect');
    if (!select) return;

    var companyId = await currentCompanyId();
    if (!companyId) return;

    var result = await client().rpc('inventory_summaries', {
      company_id_in: companyId,
      scope_in: 'archive'
    });

    if (result.error) {
      setText('#labelInfo', 'Archiv se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    state.archive = result.data || [];
    select.innerHTML = state.archive.length
      ? state.archive.map(function (entry) {
          return '<option value="' + esc(entry.id) + '">' + esc(entry.name) + ' (' +
            esc(entry.prefix || '') + ')</option>';
        }).join('')
      : '<option value="">— archiv je prázdný —</option>';

    state.archiveId = state.archive.length ? state.archive[0].id : null;
    await loadArchiveItems();
  }

  /** Kusy archivované inventury pro tisk (čte RPC inventory_protocol). */
  async function loadArchiveItems() {
    if (!state.archiveId) {
      state.archiveItems = [];
      refreshInfo();
      return;
    }

    var result = await client().rpc('inventory_protocol', { inv_id: state.archiveId });
    if (result.error) {
      toast('Kusy z archivu se nepodařilo načíst: ' + errorMessage(result.error), false);
      state.archiveItems = [];
      return;
    }

    state.archiveItems = ((result.data || {}).items || []).map(function (item) {
      return {
        code: item.code,
        name: item.name,
        location: item.location,
        inv_state: item.inv_state,
        individual_only: item.individual_only
      };
    });

    refreshInfo();
    renderPreview();
  }

  async function currentCompanyId() {
    if (companyIdCache) return companyIdCache;

    var user = await client().auth.getUser();
    if (user.error || !user.data || !user.data.user) return null;

    var result = await client().from('profiles')
      .select('company_id').eq('user_id', user.data.user.id).maybeSingle();

    if (result.error || !result.data) return null;
    companyIdCache = result.data.company_id;
    return companyIdCache;
  }

  function filteredItems() {
    var filter = ($('#itemFilter') && $('#itemFilter').value.trim().toLowerCase()) || '';
    var stateFilter = ($('#stateFilter') && $('#stateFilter').value) || '';

    return currentItems().filter(function (item) {
      if (stateFilter && item.inv_state !== stateFilter) return false;
      if (!filter) return true;
      return [item.code, item.name, item.location].some(function (value) {
        return String(value || '').toLowerCase().indexOf(filter) !== -1;
      });
    });
  }

  function scopeItems() {
    var scope = ($('#labelScope') && $('#labelScope').value) || 'all';
    var items = currentItems();

    if (scope === 'filtered') return filteredItems();
    if (scope === 'not_found') {
      return items.filter(function (item) { return item.inv_state === 'not_found'; });
    }
    if (scope === 'without_code') {
      return items.filter(function (item) { return !item.code; });
    }
    return items;
  }

  /** Štítky k tisku – kusy bez kódu nemá smysl tisknout (QR by byl prázdný). */
  function buildLabels() {
    var withCode = scopeItems().filter(function (item) { return !!item.code; });
    return Labels.itemLabels(withCode, { kind: kindValue() });
  }

  function refreshInfo() {
    var template = selectedTemplate();

    if (!template) {
      setText('#labelInfo', 'Nejsou dostupné žádné šablony tisku.');
      return;
    }

    var t = Labels.normalizeTemplate(template);
    var scope = scopeItems();
    var withCode = scope.filter(function (item) { return !!item.code; });
    var skipped = scope.length - withCode.length;
    var labels = Labels.itemLabels(withCode, { kind: kindValue() });
    var sheets = Labels.sheetsNeeded(t, labels.length);
    var fit = Labels.fitsSheet(t);

    setText('#labelInfo',
      t.name + ' • ' + Labels.perSheet(t) + ' štítků na arch • ' +
      withCode.length + ' kusů → ' + labels.length + ' štítků → ' + sheets + ' archů' +
      (skipped ? ' • ' + skipped + ' kusů bez kódu vynecháno' : '') +
      ' • QR ' + t.qr_mm + ' mm');

    setText('#previewMeta', fit.message);
  }

  /* ---------------------------------- načtení ------------------------------ */

  async function load() {
    await loadTemplates();
    await loadGroups();
    await loadArchiveList();
    await loadReadyList();
    await loadLabelSets();
    if (sourceMode() === 'assets') {
      await loadAssetItems();
      renderPreview();
    }

    /* Viditelnost přepínačů zdroje podle zvolené volby. */
    var source = $('#labelSource');
    if (source) {
      show('#labelReadyWrap', source.value === 'ready');
      show('#labelArchiveWrap', source.value === 'archive');
    }

    refreshInfo();
  }

  /* --------------------------------- náhled -------------------------------- */

  async function renderPreview() {
    var box = $('#sheetPreview');
    if (!box) return;

    /* QR knihovna (qrcode-generator) se z CDN načítá až při prvním náhledu. */
    try {
      await Printing.loadQrLib();
    } catch (error) {
      box.innerHTML = '<p class="muted small">QR knihovnu se nepodařilo načíst: ' +
        esc((error && error.message) || String(error)) + '</p>';
      return;
    }

    var template = Labels.normalizeTemplate(selectedTemplate());
    var labels = buildLabels();

    if (!labels.length) {
      box.innerHTML = '<p class="muted small">Není co zobrazit – vyberte rozsah s kusy, ' +
        'které mají přidělený kód.</p>';
      return;
    }

    var perSheet = Labels.perSheet(template);
    var cells = Labels.layout(template, Math.min(labels.length, perSheet));
    var wrap = document.createElement('div');
    var sheet = document.createElement('div');

    wrap.className = 'sheet-wrap';
    sheet.className = 'sheet';

    cells.forEach(function (cell) {
      var label = labels[cell.index];
      if (!label) return;

      var div = document.createElement('div');
      var row = document.createElement('div');
      var text = document.createElement('div');
      var qr = Printing.qrCanvas(
        Printing.qrMatrix(label.qr, template.qr_mm < 25 ? 'Q' : 'M'), 160);

      div.className = 'sheet-label';
      div.style.left = cell.x + 'mm';
      div.style.top = cell.y + 'mm';
      div.style.width = cell.w + 'mm';
      div.style.height = cell.h + 'mm';

      qr.style.width = template.qr_mm + 'mm';
      qr.style.height = template.qr_mm + 'mm';

      text.innerHTML = '<div class="variant">' + esc(label.variant) + '</div>' +
        '<div class="code">' + esc(label.code) + '</div>' +
        '<div class="title">' + esc(label.title) + '</div>' +
        '<div class="subtitle">' + esc(label.subtitle) + '</div>';

      row.className = 'row-label';
      row.appendChild(qr);
      row.appendChild(text);
      div.appendChild(row);
      sheet.appendChild(div);
    });

    wrap.appendChild(sheet);
    box.innerHTML = '';
    box.appendChild(wrap);

    setText('#previewMeta', 'Zobrazen první arch (' +
      Math.min(labels.length, perSheet) + ' z ' + labels.length + ' štítků) • ' +
      Labels.fitsSheet(template).message);
  }

  /* ---------------------------------- tisk --------------------------------- */

  async function downloadPdf() {
    var template = selectedTemplate();
    var labels = buildLabels();

    if (!labels.length) {
      toast('Nejsou žádné štítky k tisku – kusy bez kódu se vynechávají.', false);
      return;
    }

    try {
      var bytes = await Printing.buildLabelsPdf({
        template: template,
        labels: labels,
        qrMm: Number($('#qrSize') && $('#qrSize').value) || undefined,
        title: 'Inventura online – štítky'
      });
      Printing.downloadPdf(bytes, 'qr-ctecka-stitky.pdf');
      toast('PDF vygenerováno (' + labels.length + ' štítků).');
    } catch (error) {
      toast('PDF nelze vytvořit: ' + errorMessage(error), false);
    }
  }

  async function downloadCalibration() {
    try {
      var bytes = await Printing.buildCalibrationPdf(selectedTemplate());
      Printing.downloadPdf(bytes, 'qr-ctecka-kalibracni-arch.pdf');
      toast('Kalibrační arch vygenerován.');
    } catch (error) {
      toast('Kalibrační arch nelze vytvořit: ' + errorMessage(error), false);
    }
  }

  /* ------------------ uložené štítky pro opakovaný tisk -------------------- */

  async function saveLabelSet() {
    var labels = buildLabels();
    if (!labels.length) {
      toast('Nejsou žádné štítky k uložení – kusy bez kódu se vynechávají.', false);
      return;
    }

    var companyId = await currentCompanyId();
    if (!companyId) {
      toast('Nejste členem žádné firmy. Dokončete prosím registraci firmy, nebo se přihlaste účtem, který firmu má.', false);
      return;
    }

    var inv = currentInventory();
    var template = selectedTemplate();
    var name = (inv ? inv.name : sourceMode() === 'assets' ? 'Karty majetku' : 'Štítky') + ' – ' + new Date().toLocaleDateString('cs-CZ');

    var result = await client().rpc('label_set_save', {
      cid: companyId,
      inventory_id_in: inv ? inv.id : null,
      name_in: name,
      template_id_in: template ? template.id : null,
      qr_mm_in: Number($('#qrSize') && $('#qrSize').value) || null,
      kind_in: kindValue(),
      labels_in: labels
    });

    if (result.error) {
      toast('Sada štítků se neuložila: ' + errorMessage(result.error), false);
      return;
    }

    toast('Sada štítků uložena (' + ((result.data && result.data.count) || 0) + ' štítků).');
    await loadLabelSets();
  }

  async function loadLabelSets() {
    var box = $('#labelSetList');
    if (!box) return;

    var result = await client().from('label_sets')
      .select('id, name, label_kind, qr_mm, template_id, labels, created_at')
      .order('created_at', { ascending: false })
      .limit(50);

    if (result.error) {
      box.innerHTML = '<div class="err">Uložené štítky se nepodařilo načíst: ' +
        esc(errorMessage(result.error)) + '</div>';
      return;
    }

    state.labelSets = result.data || [];

    if (!state.labelSets.length) {
      box.innerHTML = '<div class="muted small">Zatím žádné uložené štítky.</div>';
      return;
    }

    box.innerHTML = state.labelSets.map(function (set) {
      var count = (set.labels || []).length;
      return '<div class="batch-row">' +
        '<span>' + esc(set.name) + ' • ' + count + ' štítků • ' +
        esc(set.label_kind || 'both') + ' • QR ' + (set.qr_mm || '—') + ' mm</span>' +
        '<button class="btn ghost small" type="button" data-reprint="' + esc(set.id) +
        '">Znovu vytisknout</button></div>';
    }).join('');

    box.querySelectorAll('button[data-reprint]').forEach(function (button) {
      button.addEventListener('click', function () { reprintSet(button.getAttribute('data-reprint')); });
    });
  }

  async function reprintSet(id) {
    var set = (state.labelSets || []).filter(function (item) { return item.id === id; })[0];
    if (!set) return;

    var template = state.templates.filter(function (item) { return item.id === set.template_id; })[0]
      || selectedTemplate();

    try {
      var bytes = await Printing.buildLabelsPdf({
        template: template,
        labels: set.labels || [],
        qrMm: Number(set.qr_mm) || undefined,
        title: 'Inventura online – štítky (opakovaný tisk)'
      });
      Printing.downloadPdf(bytes, 'qr-ctecka-stitky-opakovany-tisk.pdf');
      toast('PDF z uložených štítků vygenerováno (' + (set.labels || []).length + ').');
    } catch (error) {
      toast('PDF nelze vytvořit: ' + errorMessage(error), false);
    }
  }

  /* Primární tlačítko „Provést inventuru" → záložka Inventura. */
  function goToInventory() {
    if (opts.goToTab) opts.goToTab('inventura');
  }

  /* ---------------------------- skupinové štítky --------------------------- */

  function loadGroups() {
    var box = $('#groupLabelList');
    if (!box) return;

    var groups = seznamState().groups || [];

    if (!groups.length) {
      box.innerHTML = '<div class="err">Zatím žádné skupiny – založte je v záložce ' +
        '„Seznam“ (karta Skupiny a skupinový QR).</div>';
      return;
    }

    box.innerHTML = groups.map(function (group) {
      var checked = state.groupSelection[group.id] === false ? '' : ' checked';
      return '<label class="batch-row">' +
        '<span><input type="checkbox" data-group="' + esc(group.id) + '"' + checked + ' /> ' +
        esc(group.name) + ' • ' + esc(group.group_code) + ' • ' + (group.members || 0) +
        ' kusů</span></label>';
    }).join('');

    box.querySelectorAll('input[data-group]').forEach(function (checkbox) {
      checkbox.addEventListener('change', function () {
        state.groupSelection[checkbox.getAttribute('data-group')] = checkbox.checked;
      });
    });
  }

  function selectedGroups() {
    return (seznamState().groups || []).filter(function (group) {
      return state.groupSelection[group.id] !== false;
    });
  }

  async function downloadGroupLabelsPdf() {
    var groups = selectedGroups();
    if (!groups.length) {
      toast('Vyberte alespoň jednu skupinu.', false);
      return;
    }

    var labels = Labels.groupLabels(groups);
    try {
      var bytes = await Printing.buildLabelsPdf({
        template: selectedTemplate(),
        labels: labels,
        qrMm: Number($('#qrSize') && $('#qrSize').value) || undefined,
        title: 'Inventura online – skupinové štítky'
      });
      Printing.downloadPdf(bytes, 'qr-ctecka-skupinove-stitky.pdf');
      toast('PDF skupinových štítků vygenerováno (' + labels.length + ').');
    } catch (error) {
      toast('PDF nelze vytvořit: ' + errorMessage(error), false);
    }
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnLabelPreview', function () { renderPreview(); }],
      ['#btnLabelPdf', function () { downloadPdf(); }],
      ['#btnCalibration', function () { downloadCalibration(); }],
      ['#btnLabelSave', function () { saveLabelSet(); }],
      ['#btnLabelToInventory', function () { goToInventory(); }],
      ['#btnGroupLabelPdf', function () { downloadGroupLabelsPdf(); }]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    ['#labelTemplate', '#qrSize', '#labelScope', '#labelKind'].forEach(function (sel) {
      var el = $(sel);
      if (!el) return;

      el.addEventListener('change', function () {
        if (sel === '#labelTemplate') applyTemplateDefaults();
        refreshInfo();
        renderPreview();
      });
    });

    /* FR-26: přepnutí zdroje kusů (aktuální inventura / archiv). */
    var source = $('#labelSource');
    if (source) {
      source.addEventListener('change', async function () {
        if (source.value === 'assets') {
          state.assetFilter = {};
          await loadAssetItems();
        }
        show('#labelReadyWrap', source.value === 'ready');
        show('#labelArchiveWrap', source.value === 'archive');
        refreshInfo();
        renderPreview();
      });
    }

    var readySelect = $('#labelReadySelect');
    if (readySelect) {
      readySelect.addEventListener('change', function () {
        state.readyId = readySelect.value || null;
        loadReadyItems();
      });
    }

    var archiveSelect = $('#labelArchiveSelect');
    if (archiveSelect) {
      archiveSelect.addEventListener('change', function () {
        state.archiveId = archiveSelect.value || null;
        loadArchiveItems();
      });
    }
  }

  global.QrStitky = {
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    loadTemplates: loadTemplates,
    loadReadyList: loadReadyList,
    loadLabelSets: loadLabelSets,
    saveLabelSet: saveLabelSet,
    goToInventory: goToInventory,
    refreshInfo: refreshInfo,
    openForAssets: openForAssets,
    renderPreview: renderPreview,
    buildLabels: buildLabels,
    selectedTemplate: selectedTemplate,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
