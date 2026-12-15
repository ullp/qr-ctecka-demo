/* QR-Čtečka – záložka „Majetek“: kmenová karta majetku (Správa majetku, krok 6.1)
   ---------------------------------------------------------------------------
   Trvalá evidence majetku nezávislá na inventurách – základ pro zápůjčky
   (krok 6.2) a revize (krok 6.3). Uživatel tu:
     • převezme kusy z inventury do karet (RPC assets_from_inventory),
     • najde kartu podle kódu na štítku – ručně, HID čtečkou nebo kamerou
       (RPC asset_lookup; na rozdíl od terénu NEMĚNÍ stav inventury),
     • prohlíží seznam karet s filtry (RPC assets_list),
     • zakládá a upravuje karty (RPC asset_save; jen majitel a účetní).

   Bez příznaku tarifu `assets` (Start, B2C) se ukáže nabídka upgradu.
   Čisté funkce jsou testované v Node (tests/unit/majetek.test.js). */
'use strict';

(function (global) {
  var SCANNER_CDN = 'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js';

  var STATUS_LABEL = {
    active: 'v používání',
    in_service: 'v opravě',
    retired: 'vyřazeno'
  };

  var INV_STATE_LABEL = {
    found: 'nalezeno',
    not_found: 'nenalezeno',
    moved: 'přemístěno',
    surplus: 'přebytek',
    pending: 'nevyhodnoceno'
  };

  /* Pole formuláře karty: id prvku → klíč v payloadu asset_save. */
  var FORM_FIELDS = [
    ['#assetName', 'name'],
    ['#assetCode', 'code'],
    ['#assetEntity', 'entity_id'],
    ['#assetCategory', 'category'],
    ['#assetSerial', 'serial_number'],
    ['#assetLocation', 'location'],
    ['#assetValue', 'value_czk'],
    ['#assetRfid', 'rfid_tag'],
    ['#assetStatus', 'status'],
    ['#assetNote', 'note']
  ];

  var opts = null;
  var bound = false;
  var state = {
    status: null,
    entities: [],
    list: [],
    total: 0,
    current: null,
    editing: null,
    scanner: null,
    scanning: false,
    lastScan: { code: null, at: 0 }
  };

  function $(sel) { return document.querySelector(sel); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function toast(message, ok) {
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function client() { return opts.getClient(); }

  function companyId() { return opts && opts.companyId ? opts.companyId() : null; }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  function statusLabel(status) { return STATUS_LABEL[status] || status || '—'; }

  function invStateLabel(value) { return INV_STATE_LABEL[value] || value || '—'; }

  /** České skloňování počtu: 1 karta, 2–4 karty, 5+ karet. */
  function plural(n, one, few, many) {
    var value = Math.abs(Number(n) || 0);
    if (value === 1) return n + ' ' + one;
    if (value >= 2 && value <= 4) return n + ' ' + few;
    return n + ' ' + many;
  }

  /** Částka v Kč s mezerami po tisících („24 990,50 Kč“). */
  function formatCzk(value) {
    if (value === null || value === undefined || value === '') return '—';
    var n = Number(value);
    if (!isFinite(n)) return '—';
    var fixed = n.toFixed(2).split('.');
    var whole = fixed[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return whole + (fixed[1] === '00' ? '' : ',' + fixed[1]) + ' Kč';
  }

  /** Hodnota z formuláře → číslo (přijímá „24 990,50“ i „24990.5“), prázdné = null.
   *  Neplatný vstup vrátí NaN, aby ho formulář mohl odmítnout. */
  function parseCzk(text) {
    var raw = String(text == null ? '' : text).replace(/[\s ]/g, '').replace(/Kč$/i, '');
    if (raw === '') return null;
    raw = raw.replace(',', '.');
    if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) return NaN;
    return Number(raw);
  }

  /**
   * Hodnoty formuláře → payload pro RPC asset_save.
   * Při úpravě (id) se posílají všechna pole formuláře, takže prázdné pole
   * hodnotu smaže; při založení se prázdný kód vynechá (server ho přidělí).
   * Vrací { payload } nebo { error }.
   */
  function buildPayload(values, ctx) {
    var v = values || {};
    var c = ctx || {};
    var trim = function (x) { return String(x == null ? '' : x).trim(); };

    var name = trim(v.name);
    if (!name) return { error: 'Zadejte název majetku.' };

    var value = parseCzk(v.value_czk);
    if (typeof value === 'number' && isNaN(value)) {
      return { error: 'Hodnota majetku musí být číslo (např. 24 990,50).' };
    }

    var payload = {
      name: name,
      entity_id: trim(v.entity_id) || null,
      category: trim(v.category),
      serial_number: trim(v.serial_number),
      location: trim(v.location),
      value_czk: value === null ? '' : String(value),
      rfid_tag: trim(v.rfid_tag),
      status: trim(v.status) || 'active',
      loanable: v.loanable !== false,
      note: trim(v.note)
    };

    var code = trim(v.code);
    if (c.id) {
      payload.id = c.id;
      if (code) payload.code = code;
    } else {
      if (!c.companyId) return { error: 'Není vybraná firma.' };
      payload.company_id = c.companyId;
      if (code) payload.code = code;
      else payload.prefix = trim(c.prefix) || 'IQ';
    }

    return { payload: payload };
  }

  /** Text výsledku převzetí z inventury (RPC assets_from_inventory). */
  function importMessage(result) {
    var r = result || {};
    var parts = [];
    var n = function (key) { return Number(r[key] || 0); };

    if (n('created')) parts.push('založeno ' + plural(n('created'), 'nová karta', 'nové karty', 'nových karet'));
    if (n('linked')) parts.push('propojeno ' + plural(n('linked'), 'kus', 'kusy', 'kusů') + ' s existující kartou');
    if (n('skipped')) parts.push(plural(n('skipped'), 'kus už byl', 'kusy už byly', 'kusů už bylo') + ' v evidenci');
    if (n('without_code')) parts.push(plural(n('without_code'), 'kus nemá', 'kusy nemají', 'kusů nemá') + ' kód – nelze převzít');

    return parts.length ? 'Hotovo: ' + parts.join(', ') + '.' : 'Inventura neobsahuje žádné kusy k převzetí.';
  }

  /** Text výsledku vyhledání (RPC asset_lookup). */
  function lookupMessage(result) {
    var r = result || {};
    if (r.result === 'found' && r.asset) {
      var how = { code: 'podle kódu štítku', item_code: 'podle kódu z inventury', rfid: 'podle RFID tagu' };
      return 'Nalezeno ' + (how[r.matched_by] || '') + ': ' + r.asset.code + ' – ' + r.asset.name;
    }
    if (r.in_inventory) {
      return 'Kód ' + (r.code || '') + ' je v inventuře, ale ještě není v evidenci majetku. ' +
        'Převezměte inventuru do evidence (karta „Převzít z inventury“).';
    }
    return r.message || 'Kód nepatří žádné kartě majetku.';
  }

  /** Popisek inventury v nabídce převzetí. */
  function inventoryOption(inv) {
    var i = inv || {};
    return (i.name || 'Inventura') + ' – ' +
      plural(Number(i.unlinked || 0), 'kus k převzetí', 'kusy k převzetí', 'kusů k převzetí');
  }

  /** Cesta fotky karty v úložišti: firma / assets / karta / soubor. */
  function photoPath(asset, extension, stamp, random) {
    return [asset.company_id, 'assets', asset.id,
      'foto-' + stamp + '-' + random + '.' + (extension || 'jpg')].join('/');
  }

  /** Ochrana proti dvojímu načtení téhož QR kamerou během pár sekund. */
  function isRepeatScan(last, code, now, windowMs) {
    if (!last || !last.code) return false;
    return last.code === code && (now - last.at) < (windowMs || 3000);
  }

  /* ------------------------------ načtení dat ------------------------------ */

  async function rpc(name, args) {
    var result = await client().rpc(name, args);
    if (result.error) throw result.error;
    return result.data;
  }

  async function load() {
    var cid = companyId();
    if (!cid) return;

    try {
      state.status = await rpc('assets_status', { cid: cid });
    } catch (error) {
      toast('Evidenci majetku se nepodařilo načíst: ' + errorMessage(error), false);
      return;
    }

    var allowed = !!(state.status && state.status.allowed);
    show('#assetsUpsell', !allowed);
    show('#assetsMain', allowed);
    if (!allowed) return;

    var canWrite = !!state.status.can_write;
    show('#assetsImportCard', canWrite);
    show('#btnAssetNew', canWrite);
    show('#btnAssetEdit', canWrite);
    show('#assetPhotoAdd', canWrite);
    show('#btnAssetLabel', canWrite);
    show('#btnAssetsLabels', canWrite);

    renderImport();
    await loadEntities();
    await loadList();
    if (opts.onLoaded) opts.onLoaded(canWrite);
  }

  async function loadEntities() {
    var result = await client().from('entities')
      .select('id, name')
      .eq('company_id', companyId())
      .order('name', { ascending: true })
      .limit(500);
    state.entities = result.error ? [] : (result.data || []);

    var options = '<option value="">— všechny entity —</option>' +
      state.entities.map(function (e) {
        return '<option value="' + esc(e.id) + '">' + esc(e.name) + '</option>';
      }).join('');
    var filter = $('#assetsFilterEntity');
    if (filter) {
      var keep = filter.value;
      filter.innerHTML = options;
      filter.value = keep;
    }

    var formSelect = $('#assetEntity');
    if (formSelect) {
      formSelect.innerHTML = '<option value="">— bez entity —</option>' +
        state.entities.map(function (e) {
          return '<option value="' + esc(e.id) + '">' + esc(e.name) + '</option>';
        }).join('');
    }
  }

  async function loadList() {
    var data;
    try {
      data = await rpc('assets_list', {
        cid: companyId(),
        search_in: ($('#assetsSearch') && $('#assetsSearch').value) || null,
        entity_in: ($('#assetsFilterEntity') && $('#assetsFilterEntity').value) || null,
        status_in: ($('#assetsFilterStatus') && $('#assetsFilterStatus').value) || null,
        limit_in: 500,
        offset_in: 0
      });
    } catch (error) {
      toast('Seznam majetku se nepodařilo načíst: ' + errorMessage(error), false);
      return;
    }

    state.list = (data && data.data) || [];
    state.total = Number((data && data.total) || 0);
    renderList();
  }

  /* -------------------------------- vykreslení ------------------------------ */

  function renderImport() {
    var select = $('#assetsImportSelect');
    var list = (state.status && state.status.unlinked_inventories) || [];
    if (select) {
      select.innerHTML = list.length
        ? list.map(function (inv) {
            return '<option value="' + esc(inv.id) + '">' + esc(inventoryOption(inv)) + '</option>';
          }).join('')
        : '<option value="">Všechny inventury jsou převzaté</option>';
      select.disabled = !list.length;
    }
    var btn = $('#btnAssetsImport');
    if (btn) btn.disabled = !list.length;
  }

  function renderList() {
    var body = $('#assetsTable tbody');
    var limit = state.status && state.status.limit;
    setText('#assetsInfo', plural(state.total, 'karta', 'karty', 'karet') +
      (limit ? ' (limit tarifu ' + limit + ')' : ''));
    show('#assetsEmpty', !state.list.length);
    if (!body) return;

    body.innerHTML = state.list.map(function (a) {
      return '<tr>' +
        '<td><b>' + esc(a.code) + '</b></td>' +
        '<td>' + esc(a.name) + (a.serial_number ? '<br><small class="muted">SN ' + esc(a.serial_number) + '</small>' : '') + '</td>' +
        '<td>' + esc(a.entity_name || '—') + '</td>' +
        '<td>' + esc(a.location || '—') + '</td>' +
        '<td><span class="pill asset-' + esc(a.status) + '">' + esc(statusLabel(a.status)) + '</span></td>' +
        '<td><button class="btn ghost small" type="button" data-asset="' + esc(a.id) + '">Detail</button></td>' +
        '</tr>';
    }).join('');
  }

  function renderDetail(lookup) {
    var a = lookup.asset;
    state.current = a;
    show('#assetDetail', true);
    show('#assetForm', false);

    setText('#assetDetailTitle', a.code + ' – ' + a.name);
    setText('#assetDetailMeta', statusLabel(a.status) + (a.loanable ? ' • lze půjčovat' : ' • nepůjčuje se'));

    var rows = [
      ['Entita', lookup.entity_name || '—'],
      ['Umístění', a.location || '—'],
      ['Kategorie', a.category || '—'],
      ['Sériové číslo', a.serial_number || '—'],
      ['Hodnota', formatCzk(a.value_czk)],
      ['RFID tag', a.rfid_tag || '—'],
      ['Poznámka', a.note || '—']
    ];
    var dl = $('#assetDetailFields');
    if (dl) {
      dl.innerHTML = rows.map(function (r) {
        return '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd>';
      }).join('');
    }

    var invs = lookup.inventories || [];
    var body = $('#assetDetailInventories');
    show('#assetDetailInvEmpty', !invs.length);
    if (body) {
      body.innerHTML = invs.map(function (i) {
        return '<tr><td>' + esc(i.inventory_name) + '</td><td>' +
          esc(invStateLabel(i.inv_state)) + '</td></tr>';
      }).join('');
    }

    var card = $('#assetDetail');
    if (opts.onAsset) opts.onAsset(a);
    loadPhotos(a);
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function fillForm(asset) {
    var a = asset || {};
    FORM_FIELDS.forEach(function (pair) {
      var el = $(pair[0]);
      if (!el) return;
      var value = a[pair[1]];
      if (pair[1] === 'status') value = value || 'active';
      el.value = value == null ? '' : String(value);
    });
    var loanable = $('#assetLoanable');
    if (loanable) loanable.checked = a.loanable !== false;
    var code = $('#assetCode');
    if (code) code.placeholder = asset ? '' : 'prázdné = přidělí se automaticky (např. IQ-0001)';
  }

  function readForm() {
    var values = {};
    FORM_FIELDS.forEach(function (pair) {
      var el = $(pair[0]);
      values[pair[1]] = el ? el.value : '';
    });
    var loanable = $('#assetLoanable');
    values.loanable = loanable ? loanable.checked : true;
    return values;
  }

  /* ---------------------------------- fotky --------------------------------- */

  async function loadPhotos(asset) {
    var box = $('#assetPhotos');
    if (!box || !global.Foto) return;
    box.innerHTML = '';
    show('#assetPhotosEmpty', false);

    var photos;
    try {
      photos = await rpc('asset_photos', { asset_in: asset.id }) || [];
    } catch (error) {
      toast('Fotky se nepodařilo načíst: ' + errorMessage(error), false);
      return;
    }
    if (!state.current || state.current.id !== asset.id) return; /* mezitím otevřena jiná karta */

    state.photos = photos;
    show('#assetPhotosEmpty', !photos.length);
    var canWrite = !!(state.status && state.status.can_write);
    box.innerHTML = photos.map(function (p) {
      var info = p.inventory_name ? 'z inventury ' + p.inventory_name : global.Foto.humanSize(p.size_bytes);
      return '<div class="foto-item"><div class="foto-thumb" data-photo="' + esc(p.id) + '">…</div>' +
        '<div class="foto-meta"><span class="small muted">' + esc(info) + '</span></div>' +
        (canWrite && !p.inventory_name
          ? '<button type="button" class="btn small ghost" data-photo-del="' + esc(p.id) + '">Smazat</button>' : '') +
        '</div>';
    }).join('');

    photos.forEach(function (p) {
      var thumb = box.querySelector('[data-photo="' + p.id + '"]');
      global.Foto.previewUrl(p).then(function (url) {
        thumb.innerHTML = '<a href="' + esc(url) + '" target="_blank" rel="noopener">' +
          (global.Foto.isImage(p.mime_type) ? '<img src="' + esc(url) + '" alt="Fotka majetku">' : 'Otevřít') + '</a>';
      }).catch(function () { thumb.textContent = '—'; });
    });
  }

  async function uploadPhoto(file) {
    var asset = state.current;
    if (!asset || !file) return;
    if (!global.Foto.isImage(file.type)) {
      toast('Vyberte prosím obrázek.', false);
      return;
    }
    var check = global.Foto.validateFile(file);
    if (!check.ok) { toast(check.error, false); return; }

    try {
      var shrunk = await global.Foto.shrinkImage(file);
      if (shrunk.blob.size > global.Foto.MAX_UPLOAD_BYTES) {
        throw new Error('Fotku se nepodařilo zmenšit pod 5 MB.');
      }
      var path = photoPath(asset, global.Foto.extensionFor(shrunk.mime), Date.now(),
        Math.random().toString(16).slice(2, 10));
      var bucket = client().storage.from(global.Foto.BUCKET);
      var upload = await bucket.upload(path, shrunk.blob, { contentType: shrunk.mime, upsert: false });
      if (upload.error) throw upload.error;
      try {
        await rpc('asset_photo_add', { asset_in: asset.id, storage_path_in: path,
          mime_type_in: shrunk.mime, size_bytes_in: shrunk.blob.size });
      } catch (error) {
        await bucket.remove([path]);
        throw error;
      }
      toast('Fotka uložena.', true);
      await loadPhotos(asset);
    } catch (error) {
      toast('Fotku se nepodařilo uložit: ' + errorMessage(error), false);
    }
  }

  async function removePhoto(id) {
    var photo = (state.photos || []).filter(function (p) { return p.id === id; })[0];
    if (!photo || !state.current) return;
    if (opts.confirm && !(await opts.confirm({
      title: 'Smazat fotku?', text: 'Fotka se odstraní z karty i z úložiště.', okLabel: 'Smazat' }))) return;
    try {
      await global.Foto.removePhoto(photo);
      toast('Fotka smazána.', true);
    } catch (error) {
      toast('Smazání selhalo: ' + errorMessage(error), false);
    }
    await loadPhotos(state.current);
  }

  /* ---------------------------------- akce ---------------------------------- */

  async function openAsset(code) {
    var result;
    try {
      result = await rpc('asset_lookup', { cid: companyId(), code_in: code });
    } catch (error) {
      toast('Kartu se nepodařilo načíst: ' + errorMessage(error), false);
      return null;
    }

    setText('#assetLookupResult', lookupMessage(result));
    if (result && result.result === 'found') {
      renderDetail(result);
      return result;
    }
    toast(lookupMessage(result), false);
    return result;
  }

  async function lookupInput() {
    var input = $('#assetLookupInput');
    var code = input ? input.value.trim() : '';
    if (!code) {
      toast('Zadejte nebo naskenujte kód.', false);
      return;
    }
    await openAsset(code);
    if (input) input.select();
  }

  function newAsset() {
    state.editing = null;
    fillForm(null);
    setText('#assetFormTitle', 'Nová karta majetku');
    show('#assetForm', true);
    show('#assetDetail', false);
    var name = $('#assetName');
    if (name) name.focus();
  }

  function editAsset() {
    if (!state.current) return;
    state.editing = state.current;
    fillForm(state.current);
    setText('#assetFormTitle', 'Úprava karty ' + state.current.code);
    show('#assetForm', true);
  }

  async function saveAsset() {
    var built = buildPayload(readForm(), {
      id: state.editing && state.editing.id,
      companyId: companyId()
    });
    if (built.error) {
      toast(built.error, false);
      return;
    }

    var saved;
    try {
      saved = await rpc('asset_save', { payload: built.payload });
    } catch (error) {
      toast('Kartu se nepodařilo uložit: ' + errorMessage(error), false);
      return;
    }

    toast('Karta ' + saved.code + ' uložena.', true);
    state.editing = null;
    show('#assetForm', false);
    await loadList();
    await openAsset(saved.code);
  }

  async function importInventory() {
    var select = $('#assetsImportSelect');
    var invId = select && select.value;
    if (!invId) return;

    var label = select.options[select.selectedIndex] ? select.options[select.selectedIndex].text : '';
    if (opts.confirm) {
      var ok = await opts.confirm({
        title: 'Převzít do evidence majetku?',
        text: label + '. Každý kus s kódem dostane kartu majetku (nebo se propojí s existující ' +
          'kartou se stejným kódem). Výsledek inventury se nemění.',
        okLabel: 'Převzít'
      });
      if (!ok) return;
    }

    var btn = $('#btnAssetsImport');
    if (btn) btn.disabled = true;
    try {
      var result = await rpc('assets_from_inventory', { inv_id: invId });
      toast(importMessage(result), true);
      setText('#assetsImportResult', importMessage(result));
    } catch (error) {
      toast('Převzetí se nezdařilo: ' + errorMessage(error), false);
    } finally {
      if (btn) btn.disabled = false;
    }
    await load();
  }

  /* --------------------------------- kamera --------------------------------- */

  function loadScannerSdk() {
    return new Promise(function (resolve, reject) {
      if (global.Html5Qrcode) return resolve(global.Html5Qrcode);
      var script = document.createElement('script');
      script.src = SCANNER_CDN;
      script.onload = function () {
        if (global.Html5Qrcode) resolve(global.Html5Qrcode);
        else reject(new Error('Knihovna pro skenování se nenačetla.'));
      };
      script.onerror = function () { reject(new Error('Nepodařilo se načíst knihovnu pro skenování z CDN.')); };
      document.head.appendChild(script);
    });
  }

  async function startCamera() {
    try {
      var Html5Qrcode = await loadScannerSdk();
      show('#assetScanner', true);
      state.scanner = state.scanner || new Html5Qrcode('assetScanner');
      await state.scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: 240 },
        function (text) {
          var now = Date.now();
          if (isRepeatScan(state.lastScan, text, now)) return;
          state.lastScan = { code: text, at: now };
          var input = $('#assetLookupInput');
          if (input) input.value = text;
          openAsset(text).then(function (res) {
            if (res && res.result === 'found') stopCamera();
          });
        },
        function () { /* snímek bez QR */ }
      );
      state.scanning = true;
      if ($('#btnAssetCamera')) $('#btnAssetCamera').disabled = true;
      if ($('#btnAssetCameraStop')) $('#btnAssetCameraStop').disabled = false;
    } catch (error) {
      show('#assetScanner', false);
      toast('Kameru nelze spustit: ' + errorMessage(error) + ' Zadejte kód ručně.', false);
    }
  }

  async function stopCamera() {
    if (state.scanner && state.scanning) {
      try { await state.scanner.stop(); } catch (error) { /* už zastaveno */ }
    }
    state.scanning = false;
    show('#assetScanner', false);
    if ($('#btnAssetCamera')) $('#btnAssetCamera').disabled = false;
    if ($('#btnAssetCameraStop')) $('#btnAssetCameraStop').disabled = true;
  }

  /* ------------------------------ vazba na DOM ------------------------------ */

  function bind() {
    var on = function (sel, event, fn) {
      var el = $(sel);
      if (el) el.addEventListener(event, fn);
    };

    on('#btnAssetLookup', 'click', lookupInput);
    on('#assetLookupInput', 'keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); lookupInput(); }
    });
    on('#btnAssetCamera', 'click', startCamera);
    on('#btnAssetCameraStop', 'click', stopCamera);
    on('#btnAssetsImport', 'click', importInventory);
    on('#btnAssetNew', 'click', newAsset);
    on('#btnAssetEdit', 'click', editAsset);
    on('#btnAssetSave', 'click', saveAsset);
    on('#btnAssetCancel', 'click', function () { state.editing = null; show('#assetForm', false); });
    on('#btnAssetsReload', 'click', loadList);
    on('#btnAssetLabel', 'click', function () {
      if (state.current && opts.printLabels) opts.printLabels({ asset: state.current });
    });
    on('#btnAssetsLabels', 'click', function () {
      if (opts.printLabels) opts.printLabels({
        search: ($('#assetsSearch') || {}).value || null,
        entity: ($('#assetsFilterEntity') || {}).value || null,
        status: ($('#assetsFilterStatus') || {}).value || null
      });
    });
    on('#assetPhotoFile', 'change', function (event) {
      var file = event.target.files && event.target.files[0];
      event.target.value = '';
      uploadPhoto(file);
    });
    on('#assetPhotos', 'click', function (event) {
      var btn = event.target.closest('[data-photo-del]');
      if (btn) removePhoto(btn.getAttribute('data-photo-del'));
    });
    on('#assetsFilterEntity', 'change', loadList);
    on('#assetsFilterStatus', 'change', loadList);

    var timer = null;
    on('#assetsSearch', 'input', function () {
      if (timer) clearTimeout(timer);
      timer = setTimeout(loadList, 300);
    });

    on('#assetsTable', 'click', function (event) {
      var btn = event.target.closest ? event.target.closest('[data-asset]') : null;
      if (!btn) return;
      var asset = state.list.filter(function (a) { return a.id === btn.getAttribute('data-asset'); })[0];
      if (asset) openAsset(asset.code);
    });
  }

  global.QrMajetek = {
    init: function (options) {
      opts = options;
      if (!bound && typeof document !== 'undefined') { bind(); bound = true; }
    },
    load: load,
    stopCamera: stopCamera,
    openAsset: openAsset,
    statusLabel: statusLabel,
    invStateLabel: invStateLabel,
    plural: plural,
    formatCzk: formatCzk,
    parseCzk: parseCzk,
    buildPayload: buildPayload,
    importMessage: importMessage,
    lookupMessage: lookupMessage,
    inventoryOption: inventoryOption,
    isRepeatScan: isRepeatScan,
    photoPath: photoPath,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrMajetek;
}
