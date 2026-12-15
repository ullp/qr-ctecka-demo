/* QR-Čtečka – záložka „Seznam“: inventury, import a kódy (FR-11 … FR-15, FR-17, FR-19)
   ---------------------------------------------------------------------------
   Veškerá logika pracuje přes Supabase klienta z app.js (o oprávněních
   rozhoduje server přes RLS) a knihovnu QrImport pro parsování a validaci.

   Modul se inicializuje jednou (init) a načítá data při přihlášení (load). */
'use strict';

(function (global) {
  var QrImport = global.QrImport;

  var STATE_LABEL = {
    pending: 'nevyhodnoceno',
    found: 'nalezeno',
    not_found: 'nenalezeno',
    moved: 'přemístěno',
    surplus: 'přebytek'
  };

  var INV_STATE_LABEL = {
    draft: 'připravuje se',
    qr_generated: 'kódy vytvořeny',
    grouped: 'rozděleno do skupin',
    in_progress: 'QR validace',
    submitted: 'ke schválení',
    approved: 'schváleno',
    rejected: 'vráceno',
    archived: 'archiv'
  };

  var opts = null;
  var bound = false;
  var companyIdCache = null;
  var state = {
    inventories: [],
    inventory: null,
    parsed: null,
    text: null,
    mapping: {},
    rows: [],
    preview: null,
    items: [],
    itemsInfoText: '',
    visibleIds: [],
    selected: {},
    groups: [],
    group: null,
    profiles: [],
    batches: [],
    lastBatch: null
  };

  /* ------------------------------- pomocné -------------------------------- */

  function $(sel) { return document.querySelector(sel); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function client() { return opts.getClient(); }

  function toast(message, ok) { if (opts.toast) opts.toast(message, ok); }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  function errorMessage(error) {
    if (!error) return 'Neznámá chyba.';
    return error.message || String(error);
  }

  /* Jednotné potvrzení nevratné akce (dialog z app.js) – vrací Promise<boolean>. */
  function confirmAction(options) {
    if (opts.confirm) return opts.confirm(options);
    return Promise.resolve(global.confirm(options.text || 'Pokračovat?'));
  }

  /* Je přihlášený uživatel superadmin platformy? (mazání profilů, kapitola 11.12) */
  function isSuperadmin() {
    return !!(opts.isSuperadmin && opts.isSuperadmin());
  }

  /* Firma přihlášeného uživatele (pro uložení profilu mapování). */
  async function currentCompanyId() {
    if (state.inventory && state.inventory.company_id) return state.inventory.company_id;
    if (companyIdCache) return companyIdCache;

    var sb = client();
    var user = await sb.auth.getUser();
    if (user.error || !user.data || !user.data.user) return null;

    var profile = await sb.from('profiles')
      .select('company_id').eq('user_id', user.data.user.id).maybeSingle();

    if (profile.error || !profile.data) return null;
    companyIdCache = profile.data.company_id;
    return companyIdCache;
  }

  /* ------------------------------ inventury -------------------------------- */

  async function load() {
    await loadInventories();
    await loadProfiles();
    await loadItems();
    await loadBatches();
    await loadGroups();
  }

  async function loadInventories() {
    var select = $('#invSelect');
    if (!select) return;

    var result = await client().from('inventories')
      .select('id, name, status, prefix, company_id, entity_id, created_at, ready_for_inventory, ' +
        'entities(name, kind)')
      .order('created_at', { ascending: false })
      .limit(100);

    if (result.error) {
      toast('Inventury se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    state.inventories = result.data || [];

    var keep = state.inventory ? state.inventory.id : null;
    select.innerHTML = '';

    if (!state.inventories.length) {
      select.innerHTML = '<option value="">— žádná inventura —</option>';
      state.inventory = null;
    } else {
      state.inventories.forEach(function (inv) {
        var option = document.createElement('option');
        var entity = inv.entities && inv.entities.name ? ' – ' + inv.entities.name : '';
        option.value = inv.id;
        option.textContent = inv.name + entity + ' (' + (INV_STATE_LABEL[inv.status] || inv.status) + ')';
        select.appendChild(option);
      });

      state.inventory = state.inventories.filter(function (i) { return i.id === keep; })[0]
        || state.inventories[0];
      select.value = state.inventory.id;
    }

    renderInventoryInfo();
  }

  function renderInventoryInfo() {
    var inv = state.inventory;
    var info = $('#invInfo');

    if (!inv) {
      if (info) {
        info.textContent = 'Zatím nemáte žádnou inventuru. Založte ji názvem a prefixem vlevo.';
      }
      show('#mapWrap', false);
      show('#previewWrap', false);
      return;
    }

    var codePrefix = $('#codePrefix');
    if (codePrefix && !codePrefix.value) codePrefix.value = inv.prefix || 'IQ';

    if (info) {
      var entityName = inv.entities && inv.entities.name ? inv.entities.name : '—';
      info.textContent = 'Vybraná inventura: ' + inv.name +
        ' • entita: ' + entityName +
        ' • stav: ' + (INV_STATE_LABEL[inv.status] || inv.status) +
        (inv.ready_for_inventory ? ' • K INVENTARIZACI' : '') +
        ' • prefix kódů: ' + (inv.prefix || '—');
    }

    var readyBtn = $('#btnInvReady');
    if (readyBtn) {
      readyBtn.textContent = inv.ready_for_inventory
        ? 'Zrušit „k inventarizaci"'
        : 'Označit k inventarizaci';
    }
  }

  async function createInventory() {
    var name = ($('#invName') && $('#invName').value.trim()) || '';
    var prefix = ($('#invPrefix') && $('#invPrefix').value.trim()) || 'IQ';
    var entityId = window.QrEntity ? window.QrEntity.selectedEntityId() : null;

    if (!name) {
      toast('Zadejte název inventury.', false);
      return;
    }

    /* Entita je povinný nadřazený objekt inventury (upravaFaziCline.md). */
    if (!entityId) {
      toast('Nejprve založte a vyberte entitu (oddělení, budovu, pobočku).', false);
      return;
    }

    var sb = client();
    var companyId = await currentCompanyId();
    if (!companyId) {
      toast('Nejste členem žádné firmy. Dokončete prosím registraci firmy, nebo se přihlaste účtem, který firmu má.', false);
      return;
    }

    var user = await sb.auth.getUser();
    if (user.error || !user.data || !user.data.user) {
      toast('Nejste přihlášeni.', false);
      return;
    }

    var inserted = await sb.from('inventories')
      .insert({
        company_id: companyId,
        entity_id: entityId,
        name: name,
        prefix: prefix,
        created_by: user.data.user.id
      })
      .select('id, name, status, prefix, company_id, entity_id, created_at, ready_for_inventory')
      .single();

    if (inserted.error) {
      toast('Inventuru nelze založit: ' + errorMessage(inserted.error), false);
      return;
    }

    state.inventory = inserted.data;
    $('#invName').value = '';
    toast('Inventura „' + name + '“ založena.');
    await loadInventories();
    await loadItems();
  }

  /* ------------------- akce nad inventurou (upravaFaziCline.md) ------------- */

  async function renameInventory() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    var name = opts.prompt ? await opts.prompt({
      title: 'Změnit název inventury',
      text: 'Zadejte nový název inventury.',
      label: 'Název inventury',
      value: state.inventory.name,
      okLabel: 'Uložit název',
      required: true
    }) : null;

    if (!name) return;

    var result = await client().rpc('inventory_rename', {
      inv_id: state.inventory.id,
      name_in: name
    });

    if (result.error) {
      toast('Název nelze změnit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Název inventury změněn.');
    await loadInventories();
  }

  async function toggleReady() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    var next = !state.inventory.ready_for_inventory;
    var result = await client().rpc('inventory_mark_ready', {
      inv_id: state.inventory.id,
      ready_in: next
    });

    if (result.error) {
      toast('Označení se nezdařilo: ' + errorMessage(result.error), false);
      return;
    }

    toast(next
      ? 'Seznam označen „k inventarizaci".'
      : 'Označení „k inventarizaci" zrušeno.');
    await loadInventories();
  }

  async function cloneInventory() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    var name = opts.prompt ? await opts.prompt({
      title: 'Uložit jako nový seznam',
      text: 'Vznikne nový seznam se stejnými položkami (kódy se přidělí znovu).',
      label: 'Název nového seznamu',
      value: state.inventory.name + ' (kopie)',
      okLabel: 'Uložit nový seznam'
    }) : null;

    if (name === null) return;

    var result = await client().rpc('inventory_clone', {
      inv_id: state.inventory.id,
      name_in: name || null
    });

    if (result.error) {
      toast('Nový seznam nelze uložit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Nový seznam uložen (' + ((result.data && result.data.items) || 0) + ' položek).');
    await loadInventories();
  }

  /* Tlačítko „Vytvořit štítky" → přechod na záložku Štítky (upravaFaziCline.md). */
  function goToLabels() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }
    if (!state.inventory.ready_for_inventory) {
      toast('Nejprve seznam označte „k inventarizaci".', false);
      return;
    }
    if (opts.goToTab) opts.goToTab('stitky');
  }

  /* --------------------- hromadné úpravy dat (upravaFaziCline.md) ----------- */

  function fieldValue(sel) {
    var el = $(sel);
    return el ? el.value : '';
  }

  async function runBulk(op, params, okText) {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    var result = await client().rpc('item_bulk_update', {
      inv_id: state.inventory.id,
      op_in: op,
      params: params
    });

    if (result.error) {
      toast('Úprava se nezdařila: ' + errorMessage(result.error), false);
      return;
    }

    var updated = (result.data && result.data.updated) || 0;
    setText('#bulkInfo', (okText || 'Upraveno') + ': ' + updated + ' kusů.');
    toast((okText || 'Upraveno') + ': ' + updated + ' kusů.');
    await loadItems();
    await loadInventories();
  }

  function bulkSetColumn() {
    var value = fieldValue('#bulkValue');
    if (!value.trim()) {
      toast('Zadejte novou hodnotu sloupce.', false);
      return;
    }
    runBulk('set_column', { column: fieldValue('#bulkColumn'), value: value }, 'Nastaven sloupec');
  }

  function bulkReplace() {
    var find = fieldValue('#replaceFind');
    if (!find) {
      toast('Zadejte hledaný text.', false);
      return;
    }
    runBulk('find_replace', {
      column: fieldValue('#replaceColumn'),
      find: find,
      replace: fieldValue('#replaceWith')
    }, 'Nahrazeno');
  }

  function bulkPrefix() {
    var prefix = fieldValue('#bulkPrefix');
    if (!prefix.trim()) {
      toast('Zadejte nový prefix.', false);
      return;
    }
    runBulk('set_prefix', { prefix: prefix }, 'Změněn prefix');
  }

  async function clearFlags() {
    await runBulk('mark_flag', { flag: 'is_foreign', value: false }, 'Zrušeno označení cizího majetku');
    await runBulk('mark_flag', { flag: 'is_loaned', value: false }, 'Zrušeno označení zapůjčeného majetku');
  }

  /* -------------------------------- majetek -------------------------------- */

  async function loadItems() {
    var body = $('#itemsTable') && $('#itemsTable').querySelector('tbody');
    if (!body) return;

    if (!state.inventory) {
      state.items = [];
      body.innerHTML = '';
      setText('#itemsInfo', '—');
      show('#itemsEmpty', true);
      return;
    }

    var result = await client().from('items')
      .select('id, code, name, location, inv_state, individual_only, found_mode, is_foreign, is_loaned')
      .eq('inventory_id', state.inventory.id)
      .order('name', { ascending: true })
      .order('idx', { ascending: true })
      .limit(1000);

    if (result.error) {
      toast('Majetek se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    state.items = result.data || [];
    renderItems();
  }

  function renderItems() {
    var body = $('#itemsTable') && $('#itemsTable').querySelector('tbody');
    if (!body) return;

    var filter = ($('#itemFilter') && $('#itemFilter').value.trim().toLowerCase()) || '';
    var stateFilter = ($('#stateFilter') && $('#stateFilter').value) || '';

    var rows = state.items.filter(function (item) {
      if (stateFilter && item.inv_state !== stateFilter) return false;
      if (!filter) return true;
      return [item.code, item.name, item.location].some(function (value) {
        return String(value || '').toLowerCase().indexOf(filter) !== -1;
      });
    });

    var withoutCode = state.items.filter(function (i) { return !i.code; }).length;

    state.itemsInfoText =
      state.items.length + ' kusů v této inventuře' +
      (withoutCode ? ' • ' + withoutCode + ' bez kódu' : '') +
      (rows.length !== state.items.length ? ' • zobrazeno ' + rows.length : '');

    show('#itemsEmpty', state.items.length === 0);

    var visible = rows.slice(0, 300);
    state.visibleIds = visible.map(function (item) { return item.id; });

    body.innerHTML = visible.map(function (item) {
      var verification = item.found_mode === 'individual' ? 'individuálně'
        : (item.found_mode === 'group' ? 'hromadně' : '—');

      return '<tr data-id="' + esc(item.id) + '"' +
        (item.individual_only ? ' class="blocked"' : '') + '>' +
        '<td class="check"><input type="checkbox" data-select="' + esc(item.id) + '"' +
          (state.selected[item.id] ? ' checked' : '') + ' /></td>' +
        '<td>' + esc(item.code || '—') + '</td>' +
        '<td>' + esc(item.name) +
          (item.is_foreign ? ' <span class="pill">cizí</span>' : '') +
          (item.is_loaned ? ' <span class="pill">zapůjčený</span>' : '') + '</td>' +
        '<td>' + esc(item.location || '—') + '</td>' +
        '<td><span class="pill ' + esc(item.inv_state) + '">' +
          esc(STATE_LABEL[item.inv_state] || item.inv_state) + '</span></td>' +
        '<td>' + esc(verification) +
          (item.individual_only ? ' <span class="pill">jen indiv.</span>' : '') + '</td>' +
        '</tr>';
    }).join('');

    body.querySelectorAll('input[data-select]').forEach(function (box) {
      box.addEventListener('change', function () {
        var id = box.getAttribute('data-select');
        if (box.checked) state.selected[id] = true;
        else delete state.selected[id];
        renderSelectionInfo();
      });
    });

    renderSelectionInfo();
  }

  /* ------------------------------ výběr kusů ------------------------------- */

  function selectedIds() {
    return Object.keys(state.selected);
  }

  function clearSelection() {
    state.selected = {};
    renderItems();
  }

  function renderSelectionInfo() {
    var ids = selectedIds();
    var checkAll = $('#checkAll');

    if (checkAll) {
      checkAll.checked = ids.length > 0 && state.visibleIds.length > 0 &&
        state.visibleIds.every(function (id) { return !!state.selected[id]; });
    }

    setText('#itemsInfo', state.itemsInfoText + (ids.length ? ' • vybráno ' + ids.length : ''));
  }

  /* --------------------------- soubor a mapování ---------------------------- */

  function loadXlsxSdk() {
    return new Promise(function (resolve, reject) {
      if (global.XLSX) return resolve(global.XLSX);
      var script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
      script.onload = function () { resolve(global.XLSX); };
      script.onerror = function () { reject(new Error('Nepodařilo se načíst knihovnu pro XLSX (CDN).')); };
      document.head.appendChild(script);
    });
  }

  async function readFileText(file) {
    var name = String(file.name || '').toLowerCase();
    if (name.indexOf('.xlsx') !== -1 || name.indexOf('.xls') !== -1) {
      var XLSX = await loadXlsxSdk();
      var buffer = await file.arrayBuffer();
      var book = XLSX.read(buffer, { type: 'array' });
      var sheet = book.Sheets[book.SheetNames[0]];
      return XLSX.utils.sheet_to_csv(sheet, { FS: ';' });
    }
    return file.text();
  }

  async function handleFile(file) {
    if (!file) return;
    try {
      var text = await readFileText(file);
      var parsed = QrImport.parseDelimited(text, null, true);

      if (!parsed.rows.length) {
        toast('V souboru nejsou žádné datové řádky.', false);
        return;
      }

      state.parsed = parsed;
      state.text = text;
      /* Mapování nastavíme automaticky podle hlaviček souboru (upravaFaziCline.md). */
      state.mapping = QrImport.autoMap(parsed.headers);
      /* Nový soubor ruší předchozí kontrolu – Import si ji udělá znovu. */
      state.preview = null;
      state.rows = [];
      setText('#fileInfo', file.name + ' • ' + parsed.rows.length + ' řádků • oddělovač „' +
        (parsed.delimiter === '\t' ? 'tabulátor' : parsed.delimiter) + '“');
      setText('#importResult', '');
      show('#previewWrap', false);
      renderMapping();
      show('#mapWrap', true);
    } catch (error) {
      toast('Soubor nelze načíst: ' + errorMessage(error), false);
    }
  }

  function renderMapping() {
    var grid = $('#mapGrid');
    if (!grid) return;
    grid.innerHTML = '';

    QrImport.FIELDS.forEach(function (field) {
      var row = document.createElement('div');
      row.className = 'map-row';

      var options = ['<option value="">— nezařazeno —</option>'];
      (state.parsed.headers || []).forEach(function (header, index) {
        var selected = state.mapping[field.key] === index ? ' selected' : '';
        options.push('<option value="' + index + '"' + selected + '>' +
          esc(header || ('sloupec ' + (index + 1))) + '</option>');
      });

      row.innerHTML = '<b>' + esc(field.label) + (field.required ? ' *' : '') + '</b>' +
        '<select data-field="' + esc(field.key) + '">' + options.join('') + '</select>' +
        '<span>' + esc(field.key) + (field.required ? ' • povinný' : '') + '</span>';
      grid.appendChild(row);
    });

    grid.querySelectorAll('select').forEach(function (select) {
      select.addEventListener('change', function () {
        var field = select.getAttribute('data-field');
        if (select.value === '') delete state.mapping[field];
        else state.mapping[field] = Number(select.value);
        /* Změna mapování ruší předchozí kontrolu řádků. */
        state.preview = null;
      });
    });
  }

  async function fetchCompanyCodes() {
    if (!state.inventory || !state.inventory.company_id) return [];
    var result = await client().from('items')
      .select('code')
      .eq('company_id', state.inventory.company_id)
      .not('code', 'is', null)
      .limit(5000);

    if (result.error) return [];
    return (result.data || []).map(function (row) { return row.code; });
  }

  /* --------------------------- profily mapování (FR-12) --------------------- */

  async function loadProfiles() {
    var select = $('#mapProfile');
    if (!select) return;

    var companyId = await currentCompanyId();
    if (!companyId) return;

    var result = await client().from('import_profiles')
      .select('id, name, mapping, delimiter, has_header')
      .eq('company_id', companyId)
      .order('name', { ascending: true });

    if (result.error) {
      setText('#profileInfo', 'Profily se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    state.profiles = result.data || [];
    select.innerHTML = '<option value="">— nevybrán —</option>' +
      state.profiles.map(function (profile) {
        return '<option value="' + esc(profile.id) + '">' + esc(profile.name) + '</option>';
      }).join('');

    setText('#profileInfo', state.profiles.length
      ? 'Uložených profilů: ' + state.profiles.length +
        ' • načtením profilu se mapování a oddělovač nastaví jedním kliknutím.' +
        (isSuperadmin() ? '' : ' Smazání profilu provádí superadmin na požádání.')
      : 'Zatím žádný uložený profil. Namapujte sloupce a uložte je pod názvem.');

    var deleteButton = $('#btnProfileDelete');
    if (deleteButton) deleteButton.classList.toggle('hidden', !isSuperadmin());
  }

  /* Mapování aktuálního souboru (indexy) → názvy hlaviček (pro uložení profilu). */
  function mappingByName() {
    return QrImport.mappingToNames(state.parsed && state.parsed.headers, state.mapping);
  }

  /* Mapování z profilu (názvy hlaviček) → indexy sloupců aktuálního souboru. */
  function applyMappingByName(byName) {
    return QrImport.namesToMapping(state.parsed && state.parsed.headers, byName);
  }

  async function saveProfile() {
    var nameInput = $('#profileName');
    var name = (nameInput && nameInput.value.trim()) || '';
    var byName = mappingByName();

    if (!name) {
      toast('Zadejte název profilu (např. „Export z Pohody“).', false);
      return;
    }
    if (!Object.keys(byName).length) {
      toast('Není co uložit – nejprve nahrajte soubor a namapujte sloupce.', false);
      return;
    }

    var companyId = await currentCompanyId();
    if (!companyId) {
      toast('Nejste členem žádné firmy. Dokončete prosím registraci firmy, nebo se přihlaste účtem, který firmu má.', false);
      return;
    }

    var result = await client().from('import_profiles')
      .upsert({
        company_id: companyId,
        name: name,
        mapping: byName,
        delimiter: state.parsed ? state.parsed.delimiter : null,
        has_header: true
      }, { onConflict: 'company_id,name' })
      .select('id');

    if (result.error) {
      toast('Profil nelze uložit: ' + errorMessage(result.error), false);
      return;
    }

    if (nameInput) nameInput.value = '';
    toast('Profil „' + name + '“ uložen.');
    await loadProfiles();
  }

  async function applyProfile() {
    var select = $('#mapProfile');
    var id = select && select.value;
    var profile = state.profiles.filter(function (p) { return p.id === id; })[0];

    if (!profile) {
      toast('Vyberte uložený profil.', false);
      return;
    }
    if (!state.parsed) {
      toast('Nejprve nahrajte soubor – profil se aplikuje na jeho sloupce.', false);
      return;
    }

    /* Oddělovač z profilu: pokud se liší, soubor se znovu rozparsuje. */
    if (profile.delimiter && profile.delimiter !== state.parsed.delimiter && state.text) {
      state.parsed = QrImport.parseDelimited(state.text, profile.delimiter, profile.has_header !== false);
    }

    var applied = applyMappingByName(profile.mapping);
    state.mapping = applied.mapping;
    renderMapping();

    setText('#profileInfo', 'Profil „' + profile.name + '“ použit' +
      (applied.missing.length
        ? ' • sloupce nenalezeny: ' + applied.missing.join(', ')
        : ' • všechny sloupce nalezeny.'));
    toast('Profil „' + profile.name + '“ použit.');
  }

  /** FR-54: použije mapování z předvolby účetního systému na nahraný soubor. */
  async function applyIntegrationPreset() {
    var select = $('#importPreset');
    var code = select && select.value;

    if (!code) {
      toast('Vyberte předvolbu účetního systému.', false);
      return;
    }
    if (!state.parsed) {
      toast('Nejprve nahrajte soubor – předvolba se aplikuje na jeho sloupce.', false);
      return;
    }
    if (!global.QrIntegrace) {
      toast('Modul integrací se nenačetl.', false);
      return;
    }

    var mapping = global.QrIntegrace.importMapping(code) || {};
    var delimiter = global.QrIntegrace.importDelimiter(code);

    if (!Object.keys(mapping).length) {
      toast('Předvolba nemá mapování sloupců – použijte profil mapování.', false);
      return;
    }

    if (delimiter && delimiter !== state.parsed.delimiter && state.text) {
      state.parsed = QrImport.parseDelimited(state.text, delimiter, true);
    }

    var applied = applyMappingByName(mapping);
    state.mapping = applied.mapping;
    renderMapping();

    setText('#profileInfo', 'Předvolba „' + code + '“ použita' +
      (applied.missing.length
        ? ' • sloupce nenalezeny: ' + applied.missing.join(', ')
        : ' • všechny sloupce nalezeny.'));
    toast('Předvolba účetního systému použita.');
  }

  async function deleteProfile() {
    var select = $('#mapProfile');
    var id = select && select.value;
    var profile = state.profiles.filter(function (p) { return p.id === id; })[0];

    if (!profile) {
      toast('Vyberte uložený profil.', false);
      return;
    }

    if (!isSuperadmin()) {
      toast('Profil mapování maže jen superadmin – požádejte podporu.', false);
      return;
    }

    var confirmed = await confirmAction({
      title: 'Smazat profil mapování',
      text: 'Profil „' + profile.name + '“ bude smazán a mapování bude nutné znovu nastavit.',
      okLabel: 'Smazat profil'
    });
    if (!confirmed) return;

    var result = await client().from('import_profiles').delete().eq('id', profile.id);
    if (result.error) {
      toast('Profil nelze smazat: ' + errorMessage(result.error), false);
      return;
    }

    toast('Profil „' + profile.name + '“ smazán.');
    await loadProfiles();
  }

  /* ------------------------ kontrola a import řádků ------------------------- */

  async function previewRows() {
    if (!state.parsed) {
      toast('Nejprve vyberte soubor.', false);
      return;
    }

    state.rows = QrImport.buildRows(state.parsed, state.mapping);
    var codes = await fetchCompanyCodes();
    var preview = QrImport.validateRows(state.rows, { existingCodes: codes });
    state.preview = preview;

    setText('#previewInfo',
      'Řádků: ' + preview.rows +
      ' • k importu: ' + preview.valid.length +
      ' • kusů po rozpadu: ' + preview.total +
      (preview.errors.length ? ' • chybných řádků: ' + preview.errors.length : ''));

    renderPreviewMessages(preview.errors, preview.valid.length
      ? 'Připraveno k importu: ' + preview.valid.length + ' řádků (' + preview.total + ' kusů).'
      : 'Žádný řádek není možné importovat – opravte soubor a nahrajte ho znovu.');

    show('#previewWrap', true);
  }

  function renderPreviewMessages(errors, okMessage) {
    var box = $('#previewErrors');
    if (!box) return;

    box.innerHTML = (errors || []).slice(0, 20).map(function (error) {
      return '<div class="err">řádek ' + error.row + ': ' + esc(error.message) + '</div>';
    }).join('') + ((errors || []).length > 20
      ? '<div class="err">… a dalších ' + (errors.length - 20) + ' chyb</div>' : '') +
      '<div class="ok">' + esc(okMessage) + '</div>';
  }

  async function importRows() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    /* Tlačítko „Importovat" je hned u mapování – řádky nejprve zkontrolujeme. */
    if (!state.preview) {
      await previewRows();
    }

    if (!state.preview || !state.preview.valid.length) {
      toast('Není co importovat – zkontrolujte prosím řádky.', false);
      return;
    }

    var payload = state.preview.valid.map(function (item) { return item.data; });

    var result = await client().rpc('inventory_import_items', {
      inv_id: state.inventory.id,
      rows: payload
    });

    if (result.error) {
      setText('#importResult', '');
      toast('Import se nezdařil: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    var errors = data.errors || [];

    renderPreviewMessages(errors,
      'Vytvořeno ' + (data.created || 0) + ' kusů' +
      (data.skipped ? ' • přeskočeno ' + data.skipped + ' řádků' : '') + '.');

    state.lastBatch = data.batch || null;
    setText('#importResult', 'Dávka importu: ' +
      (data.batch ? String(data.batch).slice(0, 8) + '…' : '—') +
      ' • dávku můžete vrátit v přehledu dávek níže.');
    toast('Import dokončen: ' + (data.created || 0) + ' kusů.');

    await loadInventories();
    await loadItems();
    await loadBatches();
  }

  /* ------------------------ dávky importu a vrácení (FR-13) ---------------- */

  function formatDateTime(value) {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleString('cs-CZ');
    } catch (error) {
      return String(value);
    }
  }

  async function loadBatches() {
    var box = $('#batchList');
    if (!box) return;

    if (!state.inventory) {
      state.batches = [];
      box.innerHTML = '';
      show('#batchWrap', false);
      return;
    }

    var result = await client().from('items')
      .select('import_batch, created_at')
      .eq('inventory_id', state.inventory.id)
      .not('import_batch', 'is', null)
      .order('created_at', { ascending: false })
      .limit(2000);

    if (result.error) {
      state.batches = [];
      box.innerHTML = '';
      show('#batchWrap', false);
      return;
    }

    var byBatch = {};
    (result.data || []).forEach(function (row) {
      var entry = byBatch[row.import_batch] ||
        (byBatch[row.import_batch] = { batch: row.import_batch, count: 0, at: row.created_at });
      entry.count += 1;
    });

    state.batches = Object.keys(byBatch).map(function (key) { return byBatch[key]; })
      .sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });

    box.innerHTML = state.batches.slice(0, 5).map(function (entry) {
      return '<div class="batch-row">' +
        '<span>Dávka ' + esc(String(entry.batch).slice(0, 8)) + '… • ' + entry.count +
        ' kusů • ' + esc(formatDateTime(entry.at)) + '</span>' +
        '<button class="btn ghost small" type="button" data-edit="1">Upravit data</button>' +
        '<button class="btn ghost small" type="button" data-batch="' +
        esc(entry.batch) + '">Vrátit import</button>' +
        '</div>';
    }).join('');

    box.querySelectorAll('button[data-batch]').forEach(function (button) {
      button.addEventListener('click', function () {
        rollbackBatch(button.getAttribute('data-batch'), button);
      });
    });

    /* „Otevřít import k editaci" – rozbalíme a posuneme se na hromadné úpravy. */
    box.querySelectorAll('button[data-edit]').forEach(function (button) {
      button.addEventListener('click', function () {
        var card = $('#bulkCard');
        if (!card) return;
        if (card.tagName === 'DETAILS') card.open = true;
        if (card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    show('#batchWrap', state.batches.length > 0);
  }

  async function rollbackBatch(batch, button) {
    if (!batch) return;

    var confirmed = await confirmAction({
      title: 'Vrátit import',
      text: 'Smazat všechny kusy této dávky importu? Akce je nevratná.',
      okLabel: 'Vrátit import'
    });
    if (!confirmed) return;

    if (button) button.disabled = true;

    var result = await client().rpc('inventory_import_rollback', { batch_in: batch });

    if (result.error) {
      if (button) button.disabled = false;
      toast('Import nelze vrátit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Vráceno ' + ((result.data && result.data.deleted) || 0) + ' kusů.');
    setText('#importResult', '');
    await loadItems();
    await loadBatches();
  }

  /* --------------------- skupiny a skupinový QR (FR-22) -------------------- */

  async function loadGroups() {
    var select = $('#groupSelect');

    if (!state.inventory) {
      state.groups = [];
      state.group = null;
      if (select) select.innerHTML = '<option value="">— žádná inventura —</option>';
      setText('#groupInfo', 'Nejprve vyberte inventuru.');
      return;
    }

    var result = await client().from('qr_groups')
      .select('id, name, group_code, note, active')
      .eq('inventory_id', state.inventory.id)
      .order('group_code', { ascending: true });

    if (result.error) {
      toast('Skupiny se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    state.groups = result.data || [];

    /* Počty členů: PostgREST neumí agregovat, proto je spočítáme na klientu
       (jeden dotaz s vnořeným filtrem na inventuru). */
    var counts = {};
    if (state.groups.length) {
      var members = await client().from('qr_group_members')
        .select('group_id, items!inner(inventory_id)')
        .eq('items.inventory_id', state.inventory.id)
        .limit(5000);

      if (!members.error) {
        (members.data || []).forEach(function (row) {
          counts[row.group_id] = (counts[row.group_id] || 0) + 1;
        });
      }
    }

    state.groups.forEach(function (group) { group.members = counts[group.id] || 0; });

    var keep = state.group ? state.group.id : null;

    if (select) {
      select.innerHTML = state.groups.length
        ? state.groups.map(function (group) {
            return '<option value="' + esc(group.id) + '">' + esc(group.name) + ' • ' +
              esc(group.group_code) + ' • ' + group.members + ' kusů</option>';
          }).join('')
        : '<option value="">— žádná skupina —</option>';
    }

    /* Když nebyla skupina vybrána, předvybereme první – přepínač i akce
       (Aktualizovat QR apod.) tak pracují se stejnou skupinou (upravaFaziCline.md). */
    state.group = state.groups.filter(function (group) { return group.id === keep; })[0]
      || state.groups[0] || null;
    if (state.group && select) select.value = state.group.id;

    renderGroupInfo();
  }

  /**
   * Aktuálně vybraná skupina. Rozhoduje hodnota přepínače (to, co uživatel
   * vidí); kdyby přepínač nebyl, použije se uložený stav. Tím je zaručeno, že
   * „Přidat vybrané kusy" i „Aktualizovat QR" pracují se stejnou skupinou.
   */
  function selectedGroup() {
    var select = $('#groupSelect');
    var id = select && select.value;
    if (id) {
      var found = state.groups.filter(function (group) { return group.id === id; })[0];
      if (found) return found;
    }
    return state.group || null;
  }

  function renderGroupInfo() {
    if (!state.group) {
      setText('#groupInfo', state.groups.length
        ? 'Vyberte skupinu ze seznamu.'
        : 'Zatím žádná skupina. Založte ji názvem výše (např. „Zasedačka A“).');
      return;
    }

    var group = state.group;
    setText('#groupInfo', 'Skupina „' + group.name + '“ • kód ' + group.group_code + ' • ' +
      (group.members || 0) + ' kusů' + (group.note ? ' • ' + group.note : ''));
  }

  async function createGroup() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    var input = $('#groupName');
    var name = (input && input.value.trim()) || '';

    if (!name) {
      toast('Zadejte název skupiny (např. „Zasedačka A“).', false);
      return;
    }

    var result = await client().rpc('group_create', {
      inv_id: state.inventory.id,
      name_in: name,
      note_in: null
    });

    if (result.error) {
      toast('Skupinu nelze založit: ' + errorMessage(result.error), false);
      return;
    }

    if (input) input.value = '';
    toast('Skupina „' + name + '“ založena (' +
      ((result.data && result.data.group_code) || '') + ').');

    /* Nově založenou skupinu rovnou vybereme, aby se do ní daly přidávat kusy
       (jinak by „Přidat vybrané kusy" mířilo do dříve vybrané skupiny). */
    if (result.data && result.data.id) state.group = result.data;

    await loadGroups();
    await loadInventories();
  }

  async function refreshGroupQr() {
    var group = selectedGroup();
    if (!group) {
      toast('Vyberte skupinu.', false);
      return;
    }

    var result = await client().rpc('group_refresh_qr', { group_id: group.id });
    if (result.error) {
      toast('Aktualizovat QR se nezdařilo: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    var label = data.label || {};

    setText('#groupInfo', 'Skupinový QR: ' + (label.group_code || '—') + ' • ' +
      (label.name || '') + ' • ' + (label.subtitle || '') + ' • stav inventury: ' +
      (INV_STATE_LABEL[data.inventory_status] || data.inventory_status));
    toast('Skupinový QR připraven: ' + (label.group_code || '') + '.');

    await loadGroups();
    await loadInventories();
  }

  async function addSelectedToGroup() {
    var group = selectedGroup();
    if (!group) {
      toast('Vyberte skupinu.', false);
      return;
    }

    var ids = selectedIds();
    if (!ids.length) {
      toast('Vyberte kusy v přehledu majetku (zaškrtávátka vlevo).', false);
      return;
    }

    var result = await client().rpc('group_add_items', {
      group_id: group.id,
      item_ids: ids
    });

    if (result.error) {
      toast('Kusy nelze vložit do skupiny: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    var blocked = data.blocked || [];

    if (blocked.length) {
      toast('Do skupiny „' + group.name + '“ přidáno ' + (data.added || 0) +
        ' kusů, ' + blocked.length + ' odmítnuto: ' + blocked[0].reason, false);
    } else {
      toast('Do skupiny „' + group.name + '“ přidáno ' + (data.added || 0) + ' kusů.');
    }

    await loadGroups();
    await loadItems();
  }

  async function removeSelectedFromGroup() {
    var group = selectedGroup();
    if (!group) {
      toast('Vyberte skupinu.', false);
      return;
    }

    var ids = selectedIds();
    if (!ids.length) {
      toast('Vyberte kusy v přehledu majetku.', false);
      return;
    }

    var result = await client().rpc('group_remove_items', {
      group_id: group.id,
      item_ids: ids
    });

    if (result.error) {
      toast('Kusy nelze odebrat: ' + errorMessage(result.error), false);
      return;
    }

    toast('Ze skupiny „' + group.name + '“ odebráno ' +
      ((result.data && result.data.removed) || 0) + ' kusů.');
    await loadGroups();
    await loadItems();
  }

  async function deleteGroup() {
    var group = selectedGroup();
    if (!group) {
      toast('Vyberte skupinu.', false);
      return;
    }

    var confirmed = await confirmAction({
      title: 'Smazat skupinu',
      text: 'Skupina „' + group.name + '“ (' + group.group_code + ') bude smazána. ' +
        'Kusy zůstanou v inventuře, jen se rozpustí skupina.',
      okLabel: 'Smazat skupinu'
    });
    if (!confirmed) return;

    var result = await client().from('qr_groups').delete().eq('id', group.id);
    if (result.error) {
      toast('Skupinu nelze smazat: ' + errorMessage(result.error), false);
      return;
    }

    state.group = null;
    toast('Skupina smazána.');
    await loadGroups();
    await loadItems();
  }

  /* ------------------- individuální ověření kusů (FR-70) ------------------- */

  async function markIndividual(value) {
    var ids = selectedIds();
    if (!ids.length) {
      toast('Vyberte kusy v přehledu majetku.', false);
      return;
    }

    var result = await client().rpc('item_set_individual_only', {
      item_ids: ids,
      value_in: value
    });

    if (result.error) {
      toast('Označení se nezdařilo: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    var blocked = data.blocked || [];

    if (blocked.length) {
      toast('Upraveno ' + (data.updated || 0) + ' kusů, ' + blocked.length +
        ' odmítnuto: ' + blocked[0].reason, false);
    } else {
      toast('Upraveno ' + (data.updated || 0) + ' kusů.');
    }

    await loadItems();
  }

  async function markByValue() {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    var threshold = Number($('#valueThreshold') && $('#valueThreshold').value);

    if (!Number.isFinite(threshold) || threshold <= 0) {
      toast('Zadejte prahovou hodnotu v Kč (např. 40000).', false);
      return;
    }

    var result = await client().rpc('item_mark_by_value', {
      inv_id: state.inventory.id,
      threshold_czk: threshold,
      value_in: true
    });

    if (result.error) {
      toast('Označení podle hodnoty se nezdařilo: ' + errorMessage(result.error), false);
      return;
    }

    var updated = (result.data && result.data.updated) || 0;
    toast(updated
      ? 'Označeno ' + updated + ' kusů nad ' + threshold + ' Kč.'
      : 'Žádný kus nad ' + threshold + ' Kč (kusy nemusí mít vyplněnou hodnotu).');

    await loadItems();
  }

  /* ------------------------------- kódy (FR-15) ---------------------------- */

  async function generateCodes(dryRun) {
    if (!state.inventory) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    var prefix = ($('#codePrefix') && $('#codePrefix').value.trim()) || null;
    var start = Number(($('#codeStart') && $('#codeStart').value) || 1);
    var preserve = $('#codePreserve') ? $('#codePreserve').checked : true;

    var result = await client().rpc('inventory_generate_codes', {
      inv_id: state.inventory.id,
      prefix_in: prefix,
      start_seq_in: start,
      preserve_existing_in: preserve,
      dry_run_in: !!dryRun
    });

    if (result.error) {
      toast('Kódy nelze vytvořit: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    var sample = (data.sample || []).join(', ');

    setText('#codeInfo',
      (dryRun ? 'Náhled: ' : 'Hotovo: ') +
      'prefix ' + (data.prefix || '—') +
      ' • k přidělení ' + (data.assigned || 0) + ' kódů' +
      (data.skipped ? ' • zachováno ' + data.skipped : '') +
      ' • celkem kusů ' + (data.total || 0) +
      (sample ? ' • ukázka: ' + sample : ''));

    if (!dryRun) {
      toast('Kódy vytvořeny (' + (data.assigned || 0) + ').');
      await loadInventories();
      await loadItems();
    }
  }

  /* ------------------------------ šablona (FR-11) --------------------------- */

  function downloadTemplate() {
    var csv = QrImport.templateCsv(';');
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');

    link.href = url;
    link.download = 'inventura-sablona.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    var invSelect = $('#invSelect');
    if (invSelect) {
      invSelect.addEventListener('change', function () {
        state.inventory = state.inventories.filter(function (inv) {
          return inv.id === invSelect.value;
        })[0] || null;
        /* Jiná inventura = jiné skupiny; výběr skupiny resetujeme. */
        state.group = null;
        state.selected = {};
        renderInventoryInfo();
        loadItems();
        loadBatches();
        loadGroups();
      });
    }

    var bindings = [
      ['#btnNewInv', function () { createInventory(); }],
      ['#btnTemplate', downloadTemplate],
      ['#btnPreview', function () { previewRows(); }],
      ['#btnImport', function () { importRows(); }],
      ['#btnProfileLoad', function () { applyProfile(); }],
      ['#btnImportPreset', function () { applyIntegrationPreset(); }],
      ['#btnProfileSave', function () { saveProfile(); }],
      ['#btnProfileDelete', function () { deleteProfile(); }],
      ['#btnCodePreview', function () { generateCodes(true); }],
      ['#btnCodeApply', function () { generateCodes(false); }],
      ['#btnGroupCreate', function () { createGroup(); }],
      ['#btnGroupRefresh', function () { refreshGroupQr(); }],
      ['#btnGroupAdd', function () { addSelectedToGroup(); }],
      ['#btnGroupRemove', function () { removeSelectedFromGroup(); }],
      ['#btnGroupDelete', function () { deleteGroup(); }],
      ['#btnMarkIndividual', function () { markIndividual(true); }],
      ['#btnUnmarkIndividual', function () { markIndividual(false); }],
      ['#btnMarkByValue', function () { markByValue(); }],
      ['#btnInvRename', function () { renameInventory(); }],
      ['#btnInvReady', function () { toggleReady(); }],
      ['#btnInvClone', function () { cloneInventory(); }],
      ['#btnInvToLabels', function () { goToLabels(); }],
      ['#btnBulkSetColumn', function () { bulkSetColumn(); }],
      ['#btnBulkReplace', function () { bulkReplace(); }],
      ['#btnBulkPrefix', function () { bulkPrefix(); }],
      ['#btnBulkForeign', function () {
        runBulk('mark_flag', { flag: 'is_foreign', value: true }, 'Označeno jako cizí majetek');
      }],
      ['#btnBulkLoaned', function () {
        runBulk('mark_flag', { flag: 'is_loaned', value: true }, 'Označeno jako zapůjčený majetek');
      }],
      ['#btnBulkClearFlags', function () { clearFlags(); }]
    ];

    bindings.forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    var groupSelect = $('#groupSelect');
    if (groupSelect) {
      groupSelect.addEventListener('change', function () {
        state.group = state.groups.filter(function (group) {
          return group.id === groupSelect.value;
        })[0] || null;
        renderGroupInfo();
      });
    }

    var checkAll = $('#checkAll');
    if (checkAll) {
      checkAll.addEventListener('change', function () {
        state.visibleIds.forEach(function (id) {
          if (checkAll.checked) state.selected[id] = true;
          else delete state.selected[id];
        });
        renderItems();
      });
    }

    var fileInput = $('#fileInput');
    if (fileInput) {
      fileInput.addEventListener('change', function () {
        handleFile(fileInput.files && fileInput.files[0]);
        fileInput.value = '';
      });
    }

    var deleteProfileButton = $('#btnProfileDelete');
    if (deleteProfileButton) deleteProfileButton.classList.toggle('hidden', !isSuperadmin());

    var filter = $('#itemFilter');
    if (filter) filter.addEventListener('input', renderItems);

    var stateFilter = $('#stateFilter');
    if (stateFilter) stateFilter.addEventListener('change', renderItems);
  }

  global.QrSeznam = {
    STATE_LABEL: STATE_LABEL,
    INV_STATE_LABEL: INV_STATE_LABEL,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    loadInventories: loadInventories,
    loadItems: loadItems,
    renderItems: renderItems,
    renderInventoryInfo: renderInventoryInfo,
    createInventory: createInventory,
    handleFile: handleFile,
    previewRows: previewRows,
    importRows: importRows,
    generateCodes: generateCodes,
    downloadTemplate: downloadTemplate,
    loadProfiles: loadProfiles,
    saveProfile: saveProfile,
    applyProfile: applyProfile,
    deleteProfile: deleteProfile,
    loadBatches: loadBatches,
    rollbackBatch: rollbackBatch,
    loadGroups: loadGroups,
    createGroup: createGroup,
    refreshGroupQr: refreshGroupQr,
    addSelectedToGroup: addSelectedToGroup,
    removeSelectedFromGroup: removeSelectedFromGroup,
    deleteGroup: deleteGroup,
    markIndividual: markIndividual,
    markByValue: markByValue,
    renameInventory: renameInventory,
    toggleReady: toggleReady,
    cloneInventory: cloneInventory,
    goToLabels: goToLabels,
    bulkSetColumn: bulkSetColumn,
    bulkReplace: bulkReplace,
    bulkPrefix: bulkPrefix,
    clearFlags: clearFlags,
    selectedIds: selectedIds,
    clearSelection: clearSelection,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrSeznam;
}
