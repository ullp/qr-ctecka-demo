/* QR-Čtečka – revize a povinnosti (Správa majetku, krok 6.3)
   ---------------------------------------------------------------------------
   Rozšiřuje záložku Majetek:
     • pohled Termíny: revize, povinnosti firmy a zápůjčky po termínu na jednom
       místě se stavem OK / blíží se / kritické / po termínu, filtr a CSV,
     • na kartě majetku seznam jejích revizí,
     • plán revize (RPC inspection_plan_save), zápis provedení
       (inspection_record_add) a revizní zprávy (Storage + inspection_report_add).
   Plány nastavuje majitel a účetní, provedení zapíše i inventarizátor. */
'use strict';

(function (global) {
  var BUCKET = 'attachments';
  var STATE = {
    overdue: { text: 'Po termínu', pill: 'not_found' },
    critical: { text: 'Kritické', pill: 'due-critical' },
    soon: { text: 'Blíží se', pill: 'moved' },
    ok: { text: 'OK', pill: 'found' },
    inactive: { text: 'Ukončeno', pill: 'asset-retired' }
  };
  var KIND = { inspection: 'Revize', obligation: 'Povinnost firmy', loan: 'Zápůjčka' };
  var RESULT = { ok: 'vyhovělo', defects: 'vyhovělo se závadami', failed: 'nevyhovělo' };
  var CSV_COLUMNS = [
    { key: 'druh', label: 'Druh' }, { key: 'nazev', label: 'Název' },
    { key: 'kod', label: 'Kód majetku' }, { key: 'majetek', label: 'Majetek' },
    { key: 'entita', label: 'Entita' }, { key: 'termin', label: 'Termín' },
    { key: 'stav', label: 'Stav' }, { key: 'naposledy', label: 'Naposledy provedeno' }
  ];

  var opts = null;
  var bound = false;
  var state = {
    rows: [], canManage: false, canRecord: false, types: [], entities: [], users: [],
    asset: null,   /* karta otevřená v detailu */
    detail: null,  /* otevřený plán (RPC inspection_plan_detail) */
    edit: null,    /* { id, assetId } ve formuláři plánu */
    record: null,  /* { planId, ... } ve formuláři provedení */
    attachTo: null /* záznam, ke kterému se přidává zpráva */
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

  function toast(message, ok) { if (opts && opts.toast) opts.toast(message, ok); }
  function fail(prefix, error) {
    toast(prefix + ': ' + ((error && error.message) || String(error)), false);
  }

  async function rpc(name, args) {
    var result = await opts.getClient().rpc(name, args);
    if (result.error) throw result.error;
    return result.data;
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  function dateOnly(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || '');
    return m ? Number(m[3]) + '. ' + Number(m[2]) + '. ' + m[1] : '—';
  }

  function dayNumber(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || '');
    return m ? Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000) : null;
  }

  /** Stav termínu – stejná pravidla jako SQL funkce due_status (0065). */
  function dueStatus(due, remindDays, today) {
    var left = dayNumber(due) === null ? null : dayNumber(due) - dayNumber(today);
    if (left === null) return null;
    if (left < 0) return 'overdue';
    if (left <= 7) return 'critical';
    return left <= (remindDays == null ? 30 : remindDays) ? 'soon' : 'ok';
  }

  /** Datum + měsíce; konec měsíce se ořízne stejně jako v Postgresu. */
  function addMonths(date, months) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date || '');
    if (!m || !months) return '';
    var index = Number(m[1]) * 12 + Number(m[2]) - 1 + Number(months);
    var year = Math.floor(index / 12);
    var month = index % 12;
    var last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    var two = function (n) { return (n < 10 ? '0' : '') + n; };
    return year + '-' + two(month + 1) + '-' + two(Math.min(Number(m[3]), last));
  }

  function daysText(left) {
    if (left == null) return '';
    var n = Math.abs(left);
    var unit = n === 1 ? 'den' : (n >= 2 && n <= 4 ? 'dny' : 'dní');
    if (left === 0) return 'dnes';
    return left < 0 ? n + ' ' + unit + ' po termínu' : 'za ' + n + ' ' + unit;
  }

  /** Filtr přehledu; bez volby stavu se ukončené plány nezobrazují. */
  function filterRows(rows, filter) {
    var f = filter || {};
    return (rows || []).filter(function (r) {
      if (f.state ? r.state !== f.state : r.state === 'inactive') return false;
      if (f.kind && r.kind !== f.kind) return false;
      return !f.entity || r.entity_id === f.entity;
    });
  }

  function csvRows(rows) {
    return (rows || []).map(function (r) {
      return {
        druh: KIND[r.kind] || '', nazev: r.title, kod: r.asset_code || '', majetek: r.asset_name || '',
        entita: r.entity_name || '', termin: r.due_on ? dateOnly(r.due_on) : '',
        stav: (STATE[r.state] || {}).text || '', naposledy: r.last_done_on ? dateOnly(r.last_done_on) : ''
      };
    });
  }

  /** Formulář plánu → payload pro inspection_plan_save, nebo { error }. */
  function planPayload(values, ctx) {
    var v = values || {};
    var c = ctx || {};
    var trim = function (x) { return String(x == null ? '' : x).trim(); };
    var whole = function (x) { return /^\d+$/.test(trim(x)) ? Number(trim(x)) : NaN; };
    var interval = trim(v.interval) === '' ? null : whole(v.interval);
    var remind = trim(v.remind) === '' ? 30 : whole(v.remind);

    if (!trim(v.title)) return { error: 'Zadejte název revize nebo povinnosti.' };
    if (interval !== null && !(interval >= 1 && interval <= 240)) return { error: 'Interval musí být 1 až 240 měsíců.' };
    if (!(remind >= 0 && remind <= 365)) return { error: 'Upozornění předem musí být 0 až 365 dní.' };
    if (v.active !== false && !trim(v.due)) return { error: 'Zadejte příští termín.' };

    var payload = {
      type_id: trim(v.type), title: trim(v.title), interval_months: interval,
      remind_days_before: remind, next_due_on: trim(v.due), entity_id: trim(v.entity),
      responsible_user_id: trim(v.responsible), note: trim(v.note)
    };
    if (c.id) {
      payload.id = c.id;
      payload.active = v.active !== false;
    } else {
      payload.company_id = c.companyId;
      payload.asset_id = c.assetId || null;
    }
    return { payload: payload };
  }

  function todayLocal() {
    var d = new Date();
    var two = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
  }

  /* --------------------------------- načtení -------------------------------- */

  async function load() {
    var cid = opts.companyId();
    var sb = opts.getClient();
    var lists = await Promise.all([
      sb.from('inspection_types').select('*').order('name').limit(500),
      sb.from('entities').select('id, name').eq('company_id', cid).order('name').limit(500),
      sb.from('profiles').select('user_id, display_name, email').eq('company_id', cid).eq('status', 'active').limit(500),
      refresh()
    ]);
    /* Uživatel ve více firmách vidí i cizí vlastní druhy – patří sem jen tyto. */
    state.types = (lists[0].data || []).filter(function (t) { return !t.company_id || t.company_id === cid; });
    state.entities = lists[1].data || [];
    state.users = lists[2].data || [];

    options('#dueFilterEntity', '— všechny entity —', state.entities, $('#dueFilterEntity').value);
    show('#btnObligationNew', state.canManage);
    show('#btnTypeNew', state.canManage);
  }

  function options(sel, empty, list, value) {
    $(sel).innerHTML = '<option value="">' + esc(empty) + '</option>' + list.map(function (x) {
      return '<option value="' + esc(x.id || x.user_id) + '">' + esc(x.name || x.display_name || x.email) + '</option>';
    }).join('');
    $(sel).value = value || '';
  }

  async function refresh() {
    try {
      var data = await rpc('obligations_dashboard', { cid: opts.companyId() });
      state.rows = data.data || [];
      state.canManage = !!data.can_manage;
      state.canRecord = !!data.can_record;
      var c = data.counts || {};
      var urgent = (c.overdue || 0) + (c.critical || 0);
      setText('#dueInfo', 'Po termínu ' + (c.overdue || 0) + ' • kritické ' + (c.critical || 0) +
        ' • blíží se ' + (c.soon || 0) + ' • v pořádku ' + (c.ok || 0));
      setText('#dueUrgentCount', urgent ? ' (' + urgent + ')' : '');
      renderRows();
      renderAsset();
    } catch (error) { fail('Termíny se nepodařilo načíst', error); }
  }

  /* -------------------------------- vykreslení ------------------------------ */

  function currentRows() {
    return filterRows(state.rows, {
      state: $('#dueFilterState').value, kind: $('#dueFilterKind').value, entity: $('#dueFilterEntity').value
    });
  }

  function pill(value) {
    var s = STATE[value] || { text: '—', pill: '' };
    return '<span class="pill ' + s.pill + '">' + esc(s.text) + '</span>';
  }

  function planButtons(r) {
    if (r.kind === 'loan') {
      return '<button class="btn ghost small" type="button" data-loan-open="' + esc(r.asset_code) + '">Karta</button>';
    }
    return (state.canRecord && r.state !== 'inactive'
      ? '<button class="btn primary small" type="button" data-due-record="' + esc(r.id) + '">Zapsat</button> ' : '') +
      '<button class="btn ghost small" type="button" data-due-detail="' + esc(r.id) + '">Detail</button>';
  }

  function dueCell(r) {
    return esc(dateOnly(r.due_on)) + (r.state === 'inactive' ? '' :
      '<br><small class="muted">' + esc(daysText(r.days_left)) + '</small>');
  }

  function renderRows() {
    var rows = currentRows();
    show('#dueEmpty', !rows.length);
    $('#dueTable tbody').innerHTML = rows.map(function (r) {
      var about = r.asset_code ? r.asset_code + ' – ' + r.asset_name : KIND[r.kind];
      return '<tr><td>' + pill(r.state) + '</td><td class="cell-wrap"><b>' + esc(r.title) + '</b><br><small class="muted">' + esc(about) +
        (r.holder_name ? ' • ' + esc(r.holder_name) : '') +
        (r.entity_name ? ' • ' + esc(r.entity_name) : '') + '</small></td>' +
        '<td>' + dueCell(r) + '</td><td>' + planButtons(r) + '</td></tr>';
    }).join('');
  }

  function renderAsset() {
    if (!state.asset) return;
    var rows = state.rows.filter(function (r) { return r.asset_id === state.asset.id && r.kind === 'inspection'; });
    show('#assetDueEmpty', !rows.length);
    show('#assetDueTable', rows.length > 0);
    show('#btnInspectionNew', state.canManage && state.asset.status !== 'retired');
    $('#assetDueRows').innerHTML = rows.map(function (r) {
      return '<tr><td>' + pill(r.state) + '</td><td class="cell-wrap">' + esc(r.title) + '</td><td>' + dueCell(r) +
        '</td><td>' + planButtons(r) + '</td></tr>';
    }).join('');
  }

  function showAsset(asset) {
    state.asset = asset;
    closeForms();
    renderAsset();
  }

  /** V jednu chvíli je otevřená nejvýš jedna z karet nad pohledy. */
  function openCard(sel) {
    ['#duePlanForm', '#dueRecordForm', '#dueDetail', '#dueTypeForm'].forEach(function (card) {
      show(card, card === sel);
    });
    if (sel) $(sel).scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeForms() { openCard(null); }

  /* ------------------------------- detail plánu ----------------------------- */

  async function openDetail(id) {
    var d;
    try {
      d = await rpc('inspection_plan_detail', { plan_in: id });
    } catch (error) { fail('Detail se nepodařilo načíst', error); return; }
    state.detail = d;
    var p = d.plan;
    setText('#dueDetailTitle', p.title);
    setText('#dueDetailMeta', p.asset_code ? p.asset_code + ' – ' + p.asset_name : 'Povinnost firmy');
    $('#dueDetailFields').innerHTML = [
      ['Stav', (STATE[p.state] || {}).text], ['Příští termín', dateOnly(p.next_due_on)],
      ['Opakování', p.interval_months ? 'každých ' + p.interval_months + ' měs.' : 'jednorázově'],
      ['Upozornit předem', p.remind_days_before + ' dní'], ['Druh', p.type_name], ['Entita', p.entity_name],
      ['Odpovídá', p.responsible_name], ['Poznámka', p.note]
    ].map(function (r) {
      return '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1] || '—') + '</dd>';
    }).join('');
    show('#btnDueEdit', d.can_manage);
    show('#btnDueRecord', d.can_record && p.state !== 'inactive');
    show('#dueHistoryEmpty', !d.records.length);
    $('#dueHistory').innerHTML = d.records.map(function (r) {
      return '<tr><td>' + esc(dateOnly(r.done_on)) + '</td><td>' + esc(RESULT[r.result] || r.result) +
        (r.note ? '<br><small class="muted">' + esc(r.note) + '</small>' : '') + '</td>' +
        '<td>' + esc(r.performed_by || r.created_by_name || '—') + '</td><td>' +
        r.attachments.map(function (a) {
          return '<button class="btn ghost small" type="button" data-due-file="' + esc(a.storage_path) + '">' +
            esc(a.name || 'Zpráva') + '</button> ';
        }).join('') +
        (d.can_record ? '<button class="btn ghost small" type="button" data-due-attach="' + esc(r.id) + '">+ Soubor</button>' : '') +
        '</td></tr>';
    }).join('');
    openCard('#dueDetail');
  }

  /* ----------------------------------- plán --------------------------------- */

  function openPlan(plan, asset) {
    var p = plan || {};
    var assetId = plan ? plan.asset_id : (asset && asset.id) || null;
    state.edit = { id: p.id || null, assetId: assetId };
    var scope = assetId ? 'asset' : 'company';

    setText('#duePlanTitle', plan ? 'Úprava termínu' : (assetId ? 'Nová revize' : 'Nová povinnost firmy'));
    setText('#duePlanMeta', assetId
      ? (plan ? plan.asset_code + ' – ' + plan.asset_name : asset.code + ' – ' + asset.name)
      : 'Termín bez konkrétního majetku, např. školení nebo revize budovy');
    options('#dueType', '— bez druhu —', state.types.filter(function (t) {
      return t.applies_to === scope || t.id === p.type_id;
    }), p.type_id);
    options('#dueEntity', '— celá firma —', state.entities, p.entity_id);
    options('#dueResponsible', '— majitel a účetní —', state.users, p.responsible_user_id);
    show('#dueEntityWrap', !assetId);
    $('#dueTitle').value = p.title || '';
    $('#dueInterval').value = p.interval_months == null ? '' : p.interval_months;
    $('#dueRemind').value = p.remind_days_before == null ? 30 : p.remind_days_before;
    $('#dueNext').value = p.next_due_on || '';
    $('#dueNote').value = p.note || '';
    $('#dueActive').checked = p.active !== false;
    show('#dueActiveWrap', !!plan);
    openCard('#duePlanForm');
  }

  /** Druh předvyplní název a lhůty (jen výchozí návrh, dá se přepsat). */
  function applyType() {
    var type = state.types.filter(function (t) { return t.id === $('#dueType').value; })[0];
    if (!type) return;
    var title = $('#dueTitle').value.trim();
    if (!title || state.types.some(function (t) { return t.name === title; })) $('#dueTitle').value = type.name;
    $('#dueInterval').value = type.default_interval_months == null ? '' : type.default_interval_months;
    $('#dueRemind').value = type.default_remind_days;
  }

  async function savePlan() {
    var built = planPayload({
      type: $('#dueType').value, title: $('#dueTitle').value, interval: $('#dueInterval').value,
      remind: $('#dueRemind').value, due: $('#dueNext').value, entity: $('#dueEntity').value,
      responsible: $('#dueResponsible').value, note: $('#dueNote').value, active: $('#dueActive').checked
    }, { id: state.edit.id, assetId: state.edit.assetId, companyId: opts.companyId() });
    if (built.error) { toast(built.error, false); return; }

    var btn = $('#btnDuePlanSave');
    btn.disabled = true;
    try {
      await rpc('inspection_plan_save', { payload: built.payload });
    } catch (error) {
      fail('Termín se nepodařilo uložit', error);
      return;
    } finally { btn.disabled = false; }
    toast('Termín uložen.', true);
    closeForms();
    await refresh();
  }

  /* ----------------------------- zápis provedení ---------------------------- */

  function openRecord(plan) {
    state.record = plan;
    setText('#dueRecordTitle', 'Zapsat provedení: ' + plan.title);
    setText('#dueRecordMeta', plan.asset_code ? plan.asset_code + ' – ' + plan.asset_name : 'Povinnost firmy');
    $('#dueDone').value = todayLocal();
    $('#dueDone').max = todayLocal();
    $('#dueResult').value = 'ok';
    $('#duePerformedBy').value = '';
    $('#dueRecordNote').value = '';
    $('#dueOverride').value = '';
    $('#dueFile').value = '';
    renderNextHint();
    openCard('#dueRecordForm');
  }

  function renderNextHint() {
    var p = state.record;
    if (!p) return;
    var text;
    if ($('#dueOverride').value) text = 'Příští termín bude ' + dateOnly($('#dueOverride').value) + '.';
    else if ($('#dueResult').value === 'failed') text = 'Nevyhovělo: termín zůstane nesplněný, dokud nezapíšete úspěšné provedení.';
    else if (!p.interval_months) text = 'Jednorázový termín se tímto ukončí.';
    else text = 'Příští termín bude ' + dateOnly(addMonths($('#dueDone').value, p.interval_months)) + '.';
    setText('#dueNextHint', text);
  }

  async function saveRecord() {
    var p = state.record;
    var file = $('#dueFile').files[0];
    if (!$('#dueDone').value) { toast('Zadejte datum provedení.', false); return; }
    if (file) {
      var check = global.Foto.validateFile(file);
      if (!check.ok) { toast(check.error, false); return; }
    }

    var btn = $('#btnDueRecordSave');
    btn.disabled = true;
    try {
      var saved;
      try {
        saved = await rpc('inspection_record_add', {
          plan_in: p.id, done_in: $('#dueDone').value, result_in: $('#dueResult').value,
          performed_by_in: $('#duePerformedBy').value, note_in: $('#dueRecordNote').value,
          next_due_in: $('#dueOverride').value || null
        });
      } catch (error) {
        fail('Provedení se nepodařilo zapsat', error);
        return;
      }

      var message = saved.active ? 'Zapsáno. Příští termín: ' + dateOnly(saved.next_due_on) + '.' : 'Zapsáno, termín je ukončený.';
      try {
        if (file) await uploadReport(saved.id, file);
        toast(message, true);
      } catch (error) {
        toast('Provedení je zapsané, ale soubor se nenahrál: ' + error.message +
          ' Přidejte ho prosím v detailu termínu.', false);
      }
      await refresh();
      await openDetail(p.id);
      if (saved.result === 'failed' && saved.asset_id && state.canManage) await offerService(saved.asset_id);
    } finally { btn.disabled = false; }
  }

  /** Nevyhovující majetek: nabídnout (ne vynutit) přepnutí karty do opravy. */
  async function offerService(assetId) {
    var ok = await opts.confirm({
      title: 'Označit majetek „v opravě“?',
      text: 'Revize nevyhověla. Majetek v opravě nejde vydat, dokud stav na kartě nezměníte.',
      okLabel: 'Označit v opravě'
    });
    if (!ok) return;
    try {
      var asset = await rpc('asset_save', { payload: { id: assetId, status: 'in_service' } });
      toast('Majetek je označený „v opravě“.', true);
      if (state.asset && state.asset.id === assetId && opts.openAsset) await opts.openAsset(asset.code);
    } catch (error) { fail('Stav karty se nepodařilo změnit', error); }
  }

  async function uploadReport(recordId, file) {
    var check = global.Foto.validateFile(file);
    if (!check.ok) throw new Error(check.error);
    var small = await global.Foto.shrinkImage(file);
    if (small.blob.size > global.Foto.MAX_UPLOAD_BYTES) throw new Error('Soubor je větší než 5 MB.');

    var path = [opts.companyId(), 'inspections', recordId,
      'zprava-' + Date.now() + '-' + Math.random().toString(16).slice(2, 10) + '.' +
      global.Foto.extensionFor(small.mime)].join('/');
    var bucket = opts.getClient().storage.from(BUCKET);
    var up = await bucket.upload(path, small.blob, { contentType: small.mime, upsert: false });
    if (up.error) throw up.error;
    try {
      await rpc('inspection_report_add', { record_in: recordId, storage_path_in: path,
        mime_type_in: small.mime, size_bytes_in: small.blob.size, name_in: file.name });
    } catch (error) {
      await bucket.remove([path]); /* bez záznamu by soubor zůstal osiřelý */
      throw error;
    }
  }

  async function attachFile() {
    var input = $('#dueAttachInput');
    var file = input.files[0];
    input.value = '';
    if (!file || !state.attachTo) return;
    try {
      await uploadReport(state.attachTo, file);
      toast('Soubor přidán.', true);
      await openDetail(state.detail.plan.id);
    } catch (error) { fail('Soubor se nepodařilo nahrát', error); }
  }

  async function openFile(path) {
    /* Okno se otevírá hned při kliknutí, po čekání by ho prohlížeč zablokoval. */
    var win = global.open('', '_blank');
    if (win) win.opener = null;
    var res = await opts.getClient().storage.from(BUCKET).createSignedUrl(path, 300);
    if (res.error) {
      if (win) win.close();
      fail('Soubor se nepodařilo otevřít', res.error);
      return;
    }
    if (win) win.location.href = res.data.signedUrl;
    else toast('Prohlížeč zablokoval nové okno. Povolte ho prosím a zkuste to znovu.', false);
  }

  /* ------------------------------- vlastní druh ----------------------------- */

  function openType() {
    $('#typeName').value = '';
    $('#typeScope').value = 'asset';
    $('#typeInterval').value = '12';
    $('#typeRemind').value = '30';
    openCard('#dueTypeForm');
  }

  async function saveType() {
    var name = $('#typeName').value.trim();
    if (!name) { toast('Zadejte název druhu.', false); return; }
    try {
      var saved = await rpc('inspection_type_save', { payload: {
        company_id: opts.companyId(), name: name, applies_to: $('#typeScope').value,
        default_interval_months: $('#typeInterval').value, default_remind_days: $('#typeRemind').value
      } });
      state.types.push(saved);
      state.types.sort(function (a, b) { return a.name.localeCompare(b.name, 'cs'); });
      toast('Druh uložen.', true);
      closeForms();
    } catch (error) { fail('Druh se nepodařilo uložit', error); }
  }

  /* ------------------------------ vazba na DOM ------------------------------ */

  function rowById(id) {
    return state.rows.filter(function (r) { return r.id === id && r.kind !== 'loan'; })[0];
  }

  function bind() {
    var click = function (sel, fn) { $(sel).addEventListener('click', fn); };
    click('#btnObligationNew', function () { openPlan(null, null); });
    click('#btnInspectionNew', function () { openPlan(null, state.asset); });
    click('#btnTypeNew', openType);
    click('#btnTypeSave', saveType);
    click('#btnDuePlanSave', savePlan);
    click('#btnDueRecordSave', saveRecord);
    click('#btnDueEdit', function () { openPlan(state.detail.plan); });
    click('#btnDueRecord', function () { openRecord(state.detail.plan); });
    click('#btnDueExport', function () {
      global.QrExport.downloadCsv(global.QrExport.toCsv(CSV_COLUMNS, csvRows(currentRows())),
        'terminy-' + todayLocal() + '.csv');
    });
    $('#dueType').addEventListener('change', applyType);
    ['#dueFilterState', '#dueFilterKind', '#dueFilterEntity'].forEach(function (sel) {
      $(sel).addEventListener('change', renderRows);
    });
    ['#dueDone', '#dueResult', '#dueOverride'].forEach(function (sel) {
      $(sel).addEventListener('change', renderNextHint);
    });
    $('#dueAttachInput').addEventListener('change', attachFile);

    $('#assetsMain').addEventListener('click', function (event) {
      var btn = event.target.closest('button');
      if (!btn) return;
      var d = btn.dataset;
      if (d.assetsView || d.dueClose !== undefined) closeForms();
      else if (d.dueRecord) openRecord(rowById(d.dueRecord));
      else if (d.dueDetail) openDetail(d.dueDetail);
      else if (d.dueFile) openFile(d.dueFile);
      else if (d.dueAttach) { state.attachTo = d.dueAttach; $('#dueAttachInput').click(); }
    });
  }

  global.QrRevize = {
    init: function (options) {
      opts = options;
      if (!bound && typeof document !== 'undefined') { bind(); bound = true; }
    },
    load: load,
    refresh: refresh,
    showAsset: showAsset,
    dueStatus: dueStatus,
    addMonths: addMonths,
    daysText: daysText,
    filterRows: filterRows,
    csvRows: csvRows,
    planPayload: planPayload
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrRevize;
}
