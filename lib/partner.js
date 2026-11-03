/* QR-Čtečka – partner / účetní režim (FR-56)
   ---------------------------------------------------------------------------
   Nadstavba nad FR-55: účetní kancelář spravuje více firem klientů z jednoho
   účtu. Server dodává `partner_clients()` (stav každého klienta, objem, co
   potřebuje pozornost) a `partner_status()` (má účet partner režim?).

   Modul kreslí záložku „Klienti“: souhrnné karty, tabulku klientů s filtry,
   přepnutí do firmy klienta a ukončení spolupráce (`company_leave`).
   Předání vlastnictví klientovi se dělá v záložce Tým (u konkrétního člena),
   aby se seznam členů nezdvojoval.

   Čisté funkce (popisky, řazení, filtr) testuje tests/unit/partner.test.js. */
'use strict';

(function (global) {
  var STATE_LABEL = {
    active: 'aktivní',
    pending: 'čeká na schválení',
    suspended: 'pozastaveno'
  };

  var ROLE_LABEL = {
    owner: 'majitel',
    accountant: 'účetní',
    inventorist: 'inventarizátor'
  };

  var opts = null;
  var bound = false;
  var state = { status: null, data: null, filter: '', onlyAttention: false, sort: 'name' };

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

  /** Stav klienta pro odznak v tabulce (FR-56). */
  function clientState(row) {
    var c = row || {};

    if (c.company_status === 'pending') return { kind: 'warn', text: STATE_LABEL.pending };
    if (c.company_status === 'suspended') return { kind: 'err', text: STATE_LABEL.suspended };
    if (c.member_status && c.member_status !== 'active') {
      return { kind: 'warn', text: 'členství: ' + c.member_status };
    }
    return { kind: 'ok', text: STATE_LABEL.active };
  }

  /** Využití limitu kusů (FR-56 + FR-62). */
  function usageText(row) {
    var c = row || {};
    var items = Number(c.items) || 0;
    var limit = c.item_limit === null || c.item_limit === undefined ? null : Number(c.item_limit);

    if (limit === null) return items + ' kusů (bez omezení)';
    return items + ' / ' + limit + ' kusů' +
      (c.usage_percent === null || c.usage_percent === undefined
        ? '' : ' (' + c.usage_percent + ' %)');
  }

  /** Co u klienta potřebuje pozornost (prázdné pole = v pořádku). */
  function attention(row) {
    var list = (row || {}).attention;
    return Array.isArray(list) ? list : [];
  }

  function needsAttention(row) {
    return attention(row).length > 0;
  }

  /** Aktivita: naposledy skenováno. */
  function activityText(row) {
    var days = (row || {}).days_inactive;
    if (days === null || days === undefined) return 'zatím bez skenu';
    if (Number(days) === 0) return 'dnes';
    if (Number(days) === 1) return 'včera';
    return 'před ' + days + ' dny';
  }

  /** Souhrn pro karty (FR-56). */
  function totalsText(totals) {
    var t = totals || {};
    return {
      clients: String(t.clients || 0),
      attention: String(t.needs_attention || 0),
      waiting: String(t.waiting_approval || 0),
      running: String(t.running || 0),
      items: String(t.items || 0)
    };
  }

  /** Filtrování a řazení klientů (název, objem, pozornost, aktivita). */
  function visibleClients(clients, filter, onlyAttention, sort) {
    var text = String(filter == null ? '' : filter).trim().toLowerCase();

    var list = (clients || []).filter(function (row) {
      if (onlyAttention && !needsAttention(row)) return false;
      if (!text) return true;

      return String(row.company || '').toLowerCase().indexOf(text) >= 0
        || String(row.ico || '').indexOf(text) >= 0
        || String(row.plan || '').toLowerCase().indexOf(text) >= 0;
    });

    var key = sort || 'name';
    return list.slice().sort(function (a, b) {
      if (key === 'items') return (Number(b.items) || 0) - (Number(a.items) || 0);
      if (key === 'attention') {
        return attention(b).length - attention(a).length
          || String(a.company).localeCompare(String(b.company), 'cs');
      }
      if (key === 'activity') {
        var da = a.days_inactive === null || a.days_inactive === undefined ? -1 : Number(a.days_inactive);
        var db = b.days_inactive === null || b.days_inactive === undefined ? -1 : Number(b.days_inactive);
        return db - da || String(a.company).localeCompare(String(b.company), 'cs');
      }
      return String(a.company).localeCompare(String(b.company), 'cs');
    });
  }

  /** Smí člen firmu opustit? (poslední majitel ne – musí nejprve předat, FR-56) */
  function canLeave(row) {
    var c = row || {};
    if (c.role !== 'owner') return true;
    return Number(c.owners || 0) > 1;
  }

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  /* ------------------------------- vykreslení ------------------------------ */

  function render() {
    var data = state.data || {};
    var totals = totalsText(data.totals);
    var rows = visibleClients(data.clients, state.filter, state.onlyAttention, state.sort);

    setText('#partnerClients', totals.clients);
    setText('#partnerAttention', totals.attention);
    setText('#partnerWaiting', totals.waiting);
    setText('#partnerRunning', totals.running);
    setText('#partnerItems', totals.items);

    var body = $('#partnerBody');
    if (body) {
      body.innerHTML = rows.length
        ? rows.map(function (row) {
            var badge = clientState(row);
            var reasons = attention(row);

            return '<tr>' +
              '<td><strong>' + esc(row.company) + '</strong>' +
                (row.is_primary ? ' <span class="pill">hlavní</span>' : '') +
                '<br><span class="muted small">' + esc(row.ico || 'bez IČO') + ' • ' +
                esc(ROLE_LABEL[row.role] || row.role || '—') + ' • ' + esc(row.plan || '—') +
                '</span></td>' +
              '<td><span class="pill ' + (badge.kind === 'ok' ? 'found' : '') + '">' +
                esc(badge.text) + '</span>' +
                (reasons.length ? '<br><span class="muted small">' + esc(reasons.join(' • ')) +
                  '</span>' : '') + '</td>' +
              '<td>' + esc(usageText(row)) +
                '<br><span class="muted small">' + esc(row.inventories || 0) + ' inventur, ' +
                esc(row.users || 0) + ' uživatelů</span></td>' +
              '<td>' + esc(activityText(row)) + '</td>' +
              '<td class="partner-actions">' +
                '<button type="button" class="btn small" data-switch="' + esc(row.company_id) +
                '">Přepnout</button> ' +
                '<button type="button" class="btn small ghost" data-team="' + esc(row.company_id) +
                '">Předat / tým</button> ' +
                (canLeave(row)
                  ? '<button type="button" class="btn small ghost" data-leave="' +
                    esc(row.company_id) + '" data-name="' + esc(row.company) + '">Opustit</button>'
                  : '') +
              '</td></tr>';
          }).join('')
        : '<tr><td colspan="5" class="muted small">' +
          (data.clients && data.clients.length
            ? 'Filtru neodpovídá žádný klient.'
            : 'Zatím nespravujete žádnou firmu.') + '</td></tr>';
    }

    setText('#partnerInfo', (data.clients ? data.clients.length : 0) + ' firem' +
      (state.onlyAttention ? ' • zobrazeny jen ty, co potřebují pozornost' : '') +
      (data.checked_at ? ' • načteno ' + new Date(data.checked_at).toLocaleTimeString('cs-CZ',
        { hour: '2-digit', minute: '2-digit' }) : ''));
  }

  /* --------------------------------- akce ---------------------------------- */

  async function load() {
    var card = $('#partnerCard');
    if (!card) return;

    try {
      var status = await client().rpc('partner_status');
      if (status.error) throw status.error;
      state.status = status.data || {};

      if (!state.status.partner) {
        setText('#partnerStatus', state.status.message || 'Partner režim není zapnutý.');
        show('#partnerWrap', false);
        if (opts.onStatus) opts.onStatus(false);
        return;
      }

      show('#partnerWrap', true);
      if (opts.onStatus) opts.onStatus(true);

      var res = await client().rpc('partner_clients');
      if (res.error) throw res.error;
      state.data = res.data || {};
      setText('#partnerStatus', '');
      render();
    } catch (error) {
      setText('#partnerStatus', 'Přehled klientů se nepodařilo načíst: ' + errorMessage(error));
    }
  }

  /** Přepne se do firmy klienta (a případně otevře záložku Tým). */
  async function switchTo(cid, openTeam) {
    try {
      await client().rpc('set_primary_company', { cid: cid });
    } catch (error) { /* hlavní firmu drží i prohlížeč níže */ }

    if (global.QrFirmy) global.QrFirmy.rememberCompany(cid);
    if (openTeam && global.sessionStorage) {
      global.sessionStorage.setItem('qr-ctecka.tab', 'tym');
    }
    global.location.reload();
  }

  async function leave(cid, name) {
    var ok = await opts.confirm({
      title: 'Opustit firmu „' + (name || '') + '“?',
      body: 'Přijdete o přístup k jejím datům. Vlastnictví ani data se nemění.'
    });
    if (!ok) return;

    try {
      var res = await client().rpc('company_leave', { cid: cid, note_in: null });
      if (res.error) throw res.error;

      toast(res.data.message || 'Členství ukončeno.', true);
      if (global.QrFirmy) global.QrFirmy.forgetCompany();
      await load();
      if (opts.onChanged) opts.onChanged();
    } catch (error) {
      toast('Firmu nelze opustit: ' + errorMessage(error), false);
    }
  }

  function bind() {
    var body = $('#partnerBody');
    if (body) {
      body.addEventListener('click', function (event) {
        var switchBtn = event.target.closest('[data-switch]');
        if (switchBtn) return switchTo(switchBtn.getAttribute('data-switch'), false);

        var teamBtn = event.target.closest('[data-team]');
        if (teamBtn) return switchTo(teamBtn.getAttribute('data-team'), true);

        var leaveBtn = event.target.closest('[data-leave]');
        if (leaveBtn) {
          return leave(leaveBtn.getAttribute('data-leave'), leaveBtn.getAttribute('data-name'));
        }
      });
    }

    var filter = $('#partnerFilter');
    if (filter) {
      filter.addEventListener('input', function () {
        state.filter = filter.value;
        render();
      });
    }

    var onlyAttention = $('#partnerOnlyAttention');
    if (onlyAttention) {
      onlyAttention.addEventListener('change', function () {
        state.onlyAttention = !!onlyAttention.checked;
        render();
      });
    }

    var sort = $('#partnerSort');
    if (sort) {
      sort.addEventListener('change', function () {
        state.sort = sort.value;
        render();
      });
    }

    var reload = $('#partnerReload');
    if (reload) reload.addEventListener('click', function () { load(); });
  }

  function init(options) {
    opts = options || opts;
    if (bound) return;
    bound = true;
    bind();
  }

  var api = {
    init: init,
    load: load,
    switchTo: switchTo,
    leave: leave,
    render: render,
    getState: function () { return state; },
    /* čisté funkce */
    clientState: clientState,
    usageText: usageText,
    attention: attention,
    needsAttention: needsAttention,
    activityText: activityText,
    totalsText: totalsText,
    visibleClients: visibleClients,
    canLeave: canLeave,
    ROLE_LABEL: ROLE_LABEL
  };

  global.QrPartner = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

