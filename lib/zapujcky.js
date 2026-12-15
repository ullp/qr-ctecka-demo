/* QR-Čtečka – zápůjčky majetku (Správa majetku, krok 6.2)
   ---------------------------------------------------------------------------
   Rozšiřuje záložku Majetek:
     • na kartě majetku ukáže, kdo ho má, a nabídne Vydat / Vrátit,
     • výdej a vrácení s podpisem na displeji (RPC loan_issue, loan_return),
     • pohled Zápůjčky: půjčené, po termínu, historie + protokol v PDF,
     • pohled Osoby: kdo si půjčuje a co má u sebe (RPC holder_save).
   Vydávat a vracet smí i inventarizátor, osoby spravuje majitel a účetní. */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var pad = null;
  var state = {
    canWrite: false,
    scope: 'active',
    loans: [],
    holders: [],
    asset: null,      /* karta otevřená v detailu */
    assetLoans: null, /* její zápůjčky (RPC asset_loans) */
    form: null,       /* { mode: 'issue'|'return', asset, loan } */
    holder: null      /* upravovaná osoba, null = nová */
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
    return m ? Number(m[3]) + '. ' + Number(m[2]) + '. ' + m[1] : '';
  }

  function dateShort(value) {
    var d = new Date(value);
    if (!value || isNaN(d.getTime())) return '—';
    return d.getDate() + '. ' + (d.getMonth() + 1) + '. ' + d.getFullYear();
  }

  /** Stav zápůjčky pro přehled: text a barva štítku. */
  function loanStatus(loan) {
    var l = loan || {};
    if (l.returned_at) return { text: 'vráceno ' + dateShort(l.returned_at), pill: 'asset-retired' };
    if (l.overdue) return { text: 'po termínu ' + dateOnly(l.due_on), pill: 'not_found' };
    if (l.due_on) return { text: 'vrátit do ' + dateOnly(l.due_on), pill: 'moved' };
    return { text: 'bez termínu', pill: 'found' };
  }

  /** Proč majetek nejde vydat (prázdné = jde). */
  function issueBlock(asset, loans) {
    var a = asset || {};
    if (loans && loans.active) return 'Majetek je půjčený.';
    if (a.status === 'retired') return 'Vyřazený majetek nelze vydat.';
    if (a.status === 'in_service') return 'Majetek je v opravě.';
    if (a.loanable === false) return 'Tento majetek se nepůjčuje.';
    return '';
  }

  /** Formulář osoby → payload pro holder_save, nebo { error }. */
  function holderPayload(values, ctx) {
    var v = values || {};
    var c = ctx || {};
    var trim = function (x) { return String(x == null ? '' : x).trim(); };
    if (!trim(v.name)) return { error: 'Zadejte jméno osoby.' };
    var payload = {
      name: trim(v.name), email: trim(v.email), phone: trim(v.phone),
      personal_no: trim(v.personal_no)
    };
    if (c.id) {
      payload.id = c.id;
      payload.active = v.active !== false;
    } else {
      payload.company_id = c.companyId;
    }
    return { payload: payload };
  }

  /* --------------------------------- načtení -------------------------------- */

  async function load(canWrite) {
    state.canWrite = !!canWrite;
    show('#btnHolderNew', state.canWrite);
    await Promise.all([loadLoans(), loadHolders()]);
  }

  async function loadLoans() {
    try {
      var data = await rpc('loans_list', { cid: opts.companyId(), scope_in: state.scope });
      state.loans = data.data || [];
      setText('#loansInfo', 'Půjčeno ' + data.active + ' • po termínu ' + data.overdue);
      setText('#loansOverdueCount', data.overdue ? ' (' + data.overdue + ')' : '');
      renderLoans();
    } catch (error) { fail('Zápůjčky se nepodařilo načíst', error); }
  }

  async function loadHolders() {
    try {
      state.holders = (await rpc('holders_list', { cid: opts.companyId(), include_inactive: true })) || [];
      renderHolders();
    } catch (error) { fail('Osoby se nepodařilo načíst', error); }
  }

  /* -------------------------------- vykreslení ------------------------------ */

  function renderLoans() {
    document.querySelectorAll('[data-loan-scope]').forEach(function (btn) {
      btn.classList.toggle('primary', btn.getAttribute('data-loan-scope') === state.scope);
      btn.classList.toggle('ghost', btn.getAttribute('data-loan-scope') !== state.scope);
    });
    show('#loansEmpty', !state.loans.length);
    $('#loansTable tbody').innerHTML = state.loans.map(function (l) {
      var s = loanStatus(l);
      return '<tr><td><b>' + esc(l.asset_code) + '</b><br>' + esc(l.asset_name) + '</td>' +
        '<td>' + esc(l.holder_name) + '</td>' +
        '<td>' + esc(dateShort(l.issued_at)) + '</td>' +
        '<td><span class="pill ' + s.pill + '">' + esc(s.text) + '</span></td>' +
        '<td><button class="btn ghost small" type="button" data-loan-open="' + esc(l.asset_code) + '">Karta</button> ' +
        '<button class="btn ghost small" type="button" data-loan-pdf="' + esc(l.id) + '">Protokol</button></td></tr>';
    }).join('');
  }

  function renderHolders() {
    show('#holdersEmpty', !state.holders.length);
    $('#holdersTable tbody').innerHTML = state.holders.map(function (h) {
      return '<tr><td><b>' + esc(h.name) + '</b>' +
        (h.active ? '' : ' <span class="pill asset-retired">neaktivní</span>') +
        (h.personal_no ? '<br><small class="muted">os. č. ' + esc(h.personal_no) + '</small>' : '') + '</td>' +
        '<td>' + esc([h.email, h.phone].filter(Boolean).join(', ') || '—') + '</td>' +
        '<td>' + esc(h.active_loans) + '</td>' +
        '<td>' + (state.canWrite
          ? '<button class="btn ghost small" type="button" data-holder="' + esc(h.id) + '">Upravit</button>' : '') +
        '</td></tr>';
    }).join('');
  }

  /** Volá majetek.js při otevření karty. */
  async function showAsset(asset) {
    state.asset = asset;
    state.assetLoans = null;
    closeForm();
    show('#btnLoanIssue', false);
    show('#btnLoanReturn', false);
    setText('#assetLoanInfo', 'Načítám…');
    $('#assetLoanHistory').innerHTML = '';

    var data;
    try {
      data = await rpc('asset_loans', { asset_in: asset.id });
    } catch (error) {
      setText('#assetLoanInfo', 'Zápůjčky se nepodařilo načíst.');
      return;
    }
    if (!state.asset || state.asset.id !== asset.id) return; /* mezitím jiná karta */
    state.assetLoans = data;

    var block = issueBlock(asset, data);
    setText('#assetLoanInfo', data.active
      ? 'Půjčeno: ' + data.active.holder_name + ' od ' + dateShort(data.active.issued_at) +
        ' • ' + loanStatus(data.active).text
      : (block || 'Majetek je volný.'));
    show('#btnLoanIssue', data.can_handle && !block);
    show('#btnLoanReturn', data.can_handle && !!data.active);

    var rows = (data.active ? [data.active] : []).concat(data.history || []);
    show('#assetLoanTable', rows.length > 0);
    $('#assetLoanHistory').innerHTML = rows.map(function (l) {
      return '<tr><td>' + esc(l.holder_name) + '</td><td>' + esc(dateShort(l.issued_at)) + '</td>' +
        '<td>' + esc(l.returned_at ? dateShort(l.returned_at) : '—') + '</td>' +
        '<td><button class="btn ghost small" type="button" data-loan-pdf="' + esc(l.id) + '">Protokol</button></td></tr>';
    }).join('');
  }

  /* ----------------------------- výdej a vrácení ---------------------------- */

  function openForm(mode) {
    if (!state.asset) return;
    var active = state.holders.filter(function (h) { return h.active; });
    if (mode === 'issue' && !active.length) {
      toast(state.canWrite ? 'Nejdřív založte osobu v části Osoby.'
        : 'V evidenci není žádná osoba. Založí ji majitel nebo účetní v části Osoby.', false);
      return;
    }

    state.form = { mode: mode, asset: state.asset, loan: state.assetLoans && state.assetLoans.active };
    var issue = mode === 'issue';
    setText('#loanFormTitle', (issue ? 'Vydat ' : 'Vrátit ') + state.asset.code + ' – ' + state.asset.name);
    setText('#loanFormMeta', issue ? 'Vyberte osobu a nechte ji podepsat převzetí'
      : 'Vrací ' + state.form.loan.holder_name);
    setText('#loanConditionLabel', issue ? 'Stav při výdeji' : 'Stav při vrácení');
    setText('#btnLoanSave', issue ? 'Vydat majetek' : 'Zapsat vrácení');
    show('#loanIssueFields', issue);
    $('#loanHolder').innerHTML = '<option value="">— vyberte osobu —</option>' +
      active.map(function (h) {
        return '<option value="' + esc(h.id) + '">' + esc(h.name) +
          (h.personal_no ? ' (' + esc(h.personal_no) + ')' : '') + '</option>';
      }).join('');
    $('#loanDue').value = '';
    $('#loanCondition').value = '1';
    $('#loanNote').value = '';
    if (!pad) pad = global.QrPodpis.create($('#loanSignature'));
    pad.clear();
    show('#loanForm', true);
    $('#loanForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeForm() {
    state.form = null;
    show('#loanForm', false);
  }

  async function saveLoan() {
    var form = state.form;
    if (!form) return;
    var issue = form.mode === 'issue';
    var holder = $('#loanHolder').value;
    if (issue && !holder) { toast('Vyberte osobu, které majetek vydáváte.', false); return; }

    if (pad.isEmpty() && opts.confirm) {
      var ok = await opts.confirm({
        title: 'Pokračovat bez podpisu?',
        text: 'Podpis chybí. V protokolu zůstane linka k podepsání na papíře.',
        okLabel: 'Bez podpisu'
      });
      if (!ok) return;
    }

    var common = {
      condition_in: Number($('#loanCondition').value) || null,
      note_in: $('#loanNote').value,
      signature_in: pad.toDataUrl()
    };
    var btn = $('#btnLoanSave');
    btn.disabled = true;
    try {
      if (issue) {
        await rpc('loan_issue', Object.assign({ asset_in: form.asset.id, holder_in: holder,
          due_in: $('#loanDue').value || null }, common));
      } else {
        await rpc('loan_return', Object.assign({ loan_in: form.loan.id }, common));
      }
    } catch (error) {
      fail(issue ? 'Výdej se nezdařil' : 'Vrácení se nezdařilo', error);
      return;
    } finally {
      btn.disabled = false;
    }

    toast(issue ? 'Majetek je vydaný.' : 'Majetek je vrácený.', true);
    await Promise.all([showAsset(form.asset), loadLoans(), loadHolders()]);
    if (opts.onChanged) opts.onChanged(); /* vrácená zápůjčka zmizí z termínů */
  }

  async function downloadPdf(loanId) {
    try {
      var detail = await rpc('loan_detail', { loan_in: loanId });
      var bytes = await global.QrPredavaciProtokol.build(detail);
      global.QrProtokol.downloadPdf(bytes, 'predavaci-protokol-' +
        String(detail.asset.code).replace(/[^A-Za-z0-9_-]/g, '_') + '.pdf');
    } catch (error) { fail('Protokol se nepodařilo vytvořit', error); }
  }

  /* ---------------------------------- osoby --------------------------------- */

  function openHolder(holder) {
    state.holder = holder;
    var h = holder || {};
    setText('#holderFormTitle', holder ? 'Úprava osoby' : 'Nová osoba');
    $('#holderName').value = h.name || '';
    $('#holderEmail').value = h.email || '';
    $('#holderPhone').value = h.phone || '';
    $('#holderNo').value = h.personal_no || '';
    $('#holderActive').checked = h.active !== false;
    show('#holderActiveWrap', !!holder);
    show('#holderForm', true);
    $('#holderName').focus();
  }

  async function saveHolder() {
    var built = holderPayload({
      name: $('#holderName').value, email: $('#holderEmail').value, phone: $('#holderPhone').value,
      personal_no: $('#holderNo').value, active: $('#holderActive').checked
    }, { id: state.holder && state.holder.id, companyId: opts.companyId() });
    if (built.error) { toast(built.error, false); return; }

    try {
      var saved = await rpc('holder_save', { payload: built.payload });
      show('#holderForm', false);
      toast(!saved.active && saved.active_loans
        ? 'Osoba je deaktivovaná, ale ještě má u sebe nevrácený majetek (' + saved.active_loans + ').'
        : 'Osoba uložena.', saved.active || !saved.active_loans);
    } catch (error) {
      fail('Osobu se nepodařilo uložit', error);
      return;
    }
    await loadHolders();
  }

  /* ------------------------------ vazba na DOM ------------------------------ */

  function switchView(view) {
    ['karty', 'terminy', 'zapujcky', 'osoby'].forEach(function (name) {
      show('#assetsView-' + name, name === view);
    });
    document.querySelectorAll('[data-assets-view]').forEach(function (btn) {
      var on = btn.getAttribute('data-assets-view') === view;
      btn.classList.toggle('primary', on);
      btn.classList.toggle('ghost', !on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (view !== 'karty' && global.QrMajetek) global.QrMajetek.stopCamera();
  }

  function bind() {
    $('#btnLoanIssue').addEventListener('click', function () { openForm('issue'); });
    $('#btnLoanReturn').addEventListener('click', function () { openForm('return'); });
    $('#btnLoanSave').addEventListener('click', saveLoan);
    $('#btnLoanCancel').addEventListener('click', closeForm);
    $('#btnLoanSignClear').addEventListener('click', function () { if (pad) pad.clear(); });
    $('#btnHolderNew').addEventListener('click', function () { openHolder(null); });
    $('#btnHolderSave').addEventListener('click', saveHolder);
    $('#btnHolderCancel').addEventListener('click', function () { show('#holderForm', false); });

    $('#assetsMain').addEventListener('click', function (event) {
      var btn = event.target.closest('button');
      if (!btn) return;
      var d = btn.dataset;
      if (d.assetsView) switchView(d.assetsView);
      else if (d.loanScope) { state.scope = d.loanScope; loadLoans(); }
      else if (d.loanPdf) {
        btn.disabled = true;
        downloadPdf(d.loanPdf).then(function () { btn.disabled = false; });
      } else if (d.loanOpen) { switchView('karty'); global.QrMajetek.openAsset(d.loanOpen); }
      else if (d.holder) openHolder(state.holders.filter(function (h) { return h.id === d.holder; })[0]);
    });
  }

  global.QrZapujcky = {
    init: function (options) {
      opts = options;
      if (!bound && typeof document !== 'undefined') { bind(); bound = true; }
    },
    load: load,
    showAsset: showAsset,
    switchView: switchView,
    loanStatus: loanStatus,
    issueBlock: issueBlock,
    holderPayload: holderPayload
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrZapujcky;
}
