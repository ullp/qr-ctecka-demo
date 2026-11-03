/* QR-Čtečka – záložka „Archiv“: schválení inventury a archiv dokončených
   inventur (FR-43 … FR-46, kapitola 4.3 a 9.5)
   ---------------------------------------------------------------------------
   Účetní tu vidí inventury odeslané ke schválení, zkontroluje **výstup**
   (souhrn, rozdíly, nenalezené kusy – FR-43), inventuru schválí nebo vrátí
   k doplnění s povinným komentářem (FR-44). Schválením se data uzamknou
   (FR-45) a inventura se automaticky zařadí do archivu (FR-46), odkud jde
   stáhnout protokol PDF (FR-47).

   Podklady dodávají RPC `inventory_summaries` a `inventory_protocol`
   (migrace 0028 a 0030). Souhrny a texty pro kontrolu počítají čisté funkce
   testované v Node (tests/unit/archiv.test.js). */
'use strict';

(function (global) {
  var STATUS_LABEL = {
    draft: 'připravuje se',
    qr_generated: 'QR kódy vytvořeny',
    grouped: 'skupiny vytvořeny',
    in_progress: 'probíhá',
    submitted: 'odesláno ke schválení',
    approved: 'schváleno',
    rejected: 'vráceno k doplnění',
    archived: 'archivováno'
  };

  var STATE_LABEL = {
    found: 'nalezeno',
    not_found: 'nenalezeno',
    moved: 'přemístěno',
    surplus: 'přebytek',
    pending: 'nevyhodnoceno'
  };

  var DIFF_LIMIT = 50; /* kolik rozdílových kusů se vypíše v kontrole výstupu */

  var opts = null;
  var bound = false;
  var companyIdCache = null;
  var state = { review: [], archive: [], current: null, scope: null };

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

  function client() { return opts.getClient(); }

  function user() { return (opts.user && opts.user()) || {}; }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  function statusLabel(status) { return STATUS_LABEL[status] || status || '—'; }

  /** České skloňování počtu: 1 kus, 2–4 kusy, 5+ kusů. */
  function plural(n, one, few, many) {
    var value = Math.abs(Number(n) || 0);
    if (value === 1) return n + ' ' + one;
    if (value >= 2 && value <= 4) return n + ' ' + few;
    return n + ' ' + many;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function formatDateTime(value) {
    if (!value) return '—';
    var d = (value instanceof Date) ? value : new Date(value);
    if (isNaN(d.getTime())) return '—';
    return d.getDate() + '. ' + (d.getMonth() + 1) + '. ' + d.getFullYear() +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /** Souhrn stavů jednou větou (FR-43, FR-46). */
  function summaryLine(summary) {
    var s = summary || {};
    var n = function (key) { return Number(s[key] || 0); };

    return plural(n('total'), 'kus', 'kusy', 'kusů') + ' • nalezeno ' + n('found') +
      ' • nenalezeno ' + n('not_found') +
      ' • přemístěno ' + n('moved') +
      ' • přebytek ' + n('surplus') +
      ' • vyhodnoceno ' + n('percent') + ' %';
  }

  /** Rozdíly proti evidenci = kusy, které nejsou ve stavu „nalezeno“ (FR-43). */
  function differenceRows(items) {
    return (items || [])
      .filter(function (item) { return item && item.inv_state !== 'found'; })
      .map(function (item) {
        return {
          code: item.code || '—',
          name: item.name || '',
          location: item.location || '',
          state: STATE_LABEL[item.inv_state] || item.inv_state || '—',
          note: item.note || ''
        };
      });
  }

  /** Upozornění pro kontrolu výstupu; null = bez rozdílů (FR-43). */
  function approvalWarning(protocol) {
    var s = (protocol && protocol.summary) || {};
    var notFound = Number(s.not_found || 0);
    var moved = Number(s.moved || 0);
    var surplus = Number(s.surplus || 0);
    var pending = Number(s.pending || 0);
    var parts = [];

    if (pending > 0) parts.push('nevyhodnoceno ' + plural(pending, 'kus', 'kusy', 'kusů'));
    if (notFound > 0) parts.push('nenalezeno ' + plural(notFound, 'kus', 'kusy', 'kusů'));
    if (moved > 0) parts.push('přemístěno ' + plural(moved, 'kus', 'kusy', 'kusů'));
    if (surplus > 0) parts.push('přebytek ' + plural(surplus, 'kus', 'kusy', 'kusů'));

    if (!parts.length) return null;
    return 'Pozor: ' + parts.join(', ') + '. Zkontrolujte, než inventuru schválíte.';
  }

  /** Kolik rozdílových kusů se vypíše a kolik jich zůstalo skryto. */
  function differenceInfo(items) {
    var rows = differenceRows(items);
    return {
      total: rows.length,
      shown: rows.slice(0, DIFF_LIMIT),
      hidden: Math.max(0, rows.length - DIFF_LIMIT)
    };
  }

  /** Jednořádkové shrnutí pro potvrzovací dialog před schválením (FR-43). */
  function reviewLines(protocol) {
    var inv = (protocol && protocol.inventory) || {};
    var s = (protocol && protocol.summary) || {};
    var lines = [
      'Inventura „' + (inv.name || '—') + '“ (' + summaryLine(s) + ').',
      'Odeslal ' + (inv.submitted_by_name || '—') + ' dne ' +
        formatDateTime(inv.submitted_at) + '.',
      'Schválením se data uzamknou a inventura se zařadí do archivu (FR-45, FR-46).'
    ];
    var warning = approvalWarning(protocol);
    if (warning) lines.splice(1, 0, warning);
    return lines;
  }

  /* ------------------------------- načítání ------------------------------- */

  async function currentCompanyId() {
    if (companyIdCache) return companyIdCache;
    if (!user().id) return null;

    var result = await client().from('profiles')
      .select('company_id')
      .eq('user_id', user().id)
      .maybeSingle();

    if (result.error || !result.data) return null;
    companyIdCache = result.data.company_id;
    return companyIdCache;
  }

  async function summaries(scope) {
    var companyId = await currentCompanyId();
    if (!companyId) return null;

    var result = await client().rpc('inventory_summaries', {
      company_id_in: companyId,
      scope_in: scope
    });

    if (result.error) {
      toast('Přehled se nepodařilo načíst: ' + errorMessage(result.error), false);
      return null;
    }

    return result.data || [];
  }

  async function load() {
    await loadReview();
    await loadArchive();
  }

  async function loadReview() {
    var table = $('#reviewTable');
    var body = table && table.querySelector('tbody');
    if (!body) return;

    var rows = await summaries('review');
    if (rows === null) return;

    state.review = rows;
    body.innerHTML = rows.map(function (entry) {
      var s = entry.summary || {};
      return '<tr>' +
        '<td><strong>' + esc(entry.name) + '</strong>' +
          '<div class="muted small">odeslal ' + esc(entry.submitted_by_name || '—') +
          ' • ' + esc(formatDateTime(entry.submitted_at)) +
          ' • skenů ' + Number(entry.scans || 0) + '</div></td>' +
        '<td>' + esc(summaryLine(s)) +
          '<div class="muted small">individuálně ' +
          Number(s.individual_done || 0) + '/' + Number(s.individual || 0) + '</div></td>' +
        '<td>' +
          '<button class="btn primary" type="button" data-review="' + esc(entry.id) + '">' +
            'Zkontrolovat výstup</button> ' +
          '<button class="btn ghost" type="button" data-reject="' + esc(entry.id) + '">' +
            'Vrátit k doplnění</button>' +
        '</td>' +
      '</tr>';
    }).join('');

    show('#reviewEmpty', rows.length === 0);
    setText('#reviewInfo', rows.length
      ? rows.length + ' inventur čeká na schválení.'
      : 'Žádná inventura nečeká na schválení.');
  }

  async function loadArchive() {
    var table = $('#archiveTable');
    var body = table && table.querySelector('tbody');
    if (!body) return;

    var rows = await summaries('archive');
    if (rows === null) return;

    state.archive = rows;
    body.innerHTML = rows.map(function (entry) {
      var s = entry.summary || {};
      return '<tr>' +
        '<td><strong>' + esc(entry.name) + '</strong>' +
          '<div class="muted small">' + esc(entry.prefix || '') + ' • ' +
          esc(statusLabel(entry.status)) + '</div></td>' +
        '<td>' + esc(formatDateTime(entry.approved_at || entry.submitted_at)) +
          '<div class="muted small">schválil ' + esc(entry.approved_by_name || '—') + '</div></td>' +
        '<td>' + esc(summaryLine(s)) + '</td>' +
        '<td>' +
          '<button class="btn" type="button" data-detail="' + esc(entry.id) + '">' +
            'Detail a protokol</button>' +
        '</td>' +
      '</tr>';
    }).join('');

    show('#archiveEmpty', rows.length === 0);
    setText('#archiveInfo', rows.length
      ? 'Dokončených inventur v archivu: ' + rows.length + '.'
      : 'Archiv je zatím prázdný.');
  }

  async function fetchProtocol(invId) {
    var result = await client().rpc('inventory_protocol', { inv_id: invId });
    if (result.error) {
      toast('Výstup inventury se nepodařilo načíst: ' + errorMessage(result.error), false);
      return null;
    }
    return result.data || {};
  }

  /* ------------------ kontrola výstupu před schválením (FR-43) ------------- */

  async function review(invId) {
    var protocol = await fetchProtocol(invId);
    if (!protocol) return;

    var inv = protocol.inventory || {};
    var s = protocol.summary || {};
    var diff = differenceInfo(protocol.items);

    state.current = invId;
    state.scope = 'review';

    setText('#reviewDetailTitle', 'Kontrola výstupu: ' + (inv.name || '—'));
    setText('#reviewDetailMeta',
      'Odeslal ' + (inv.submitted_by_name || '—') + ' dne ' + formatDateTime(inv.submitted_at) +
      ' • skenů ' + ((protocol.scans || {}).total || 0) +
      ' • individuálně ověřeno ' + Number(s.individual_done || 0) + '/' +
      Number(s.individual || 0) + ' kusů');
    setText('#reviewDetailSummary', summaryLine(s));

    var warning = approvalWarning(protocol);
    var warningEl = $('#reviewWarning');
    if (warningEl) {
      warningEl.textContent = warning || 'Bez rozdílů – všechny kusy jsou vyhodnocené.';
      warningEl.classList.toggle('warn', !!warning);
    }

    var body = $('#reviewDiffBody');
    if (body) {
      body.innerHTML = diff.shown.map(function (row) {
        return '<tr>' +
          '<td>' + esc(row.code) + '</td>' +
          '<td>' + esc(row.name) + '</td>' +
          '<td>' + esc(row.location) + '</td>' +
          '<td>' + esc(row.state) + '</td>' +
          '<td>' + esc(row.note) + '</td>' +
        '</tr>';
      }).join('');
    }

    show('#reviewDiffWrap', diff.total > 0);
    show('#reviewDiffEmpty', diff.total === 0);
    setText('#reviewDiffMore', diff.hidden > 0
      ? '… a dalších ' + diff.hidden + ' kusů (celkem rozdílů: ' + diff.total + ').'
      : '');

    show('#reviewDetail', true);
    if (global.QrExportUi) global.QrExportUi.setInventory(invId, inv.name);
  }

  /** FR-43: schválení inventury účetní – data se uzamknou a jdou do archivu. */
  async function approve(invId) {
    var protocol = await fetchProtocol(invId);
    if (!protocol) return;

    var confirmed = await opts.confirm({
      title: 'Schválit inventarizaci',
      text: reviewLines(protocol).join(' '),
      okLabel: 'Schválit inventarizaci'
    });
    if (!confirmed) return;

    var result = await client().rpc('inventory_approve', { inv_id: invId });
    if (result.error) {
      toast('Schválení se nezdařilo: ' + errorMessage(result.error), false);
      return;
    }

    toast('Inventura schválena, uzamčena a zařazena do archivu (FR-43, FR-46).');
    show('#reviewDetail', false);
    state.current = null;
    await load();
    if (global.QrNotify) global.QrNotify.send(true);
  }

  /** FR-44: vrácení k doplnění – komentář je povinný. */
  async function reject(invId) {
    var entry = state.review.filter(function (item) { return item.id === invId; })[0] || {};
    var note = await opts.prompt({
      title: 'Vrátit k doplnění',
      text: 'Inventura „' + (entry.name || '') + '“ se vrátí inventarizátorovi. ' +
        'Komentář je povinný (FR-44).',
      label: 'Co je potřeba doplnit',
      placeholder: 'např. chybí skeny v přízemí',
      okLabel: 'Vrátit k doplnění',
      required: true
    });

    if (note === null) return;

    var result = await client().rpc('inventory_reject', { inv_id: invId, note_in: note });
    if (result.error) {
      toast('Vrácení se nezdařilo: ' + errorMessage(result.error), false);
      return;
    }

    toast('Inventura vrácena k doplnění.');
    if (state.current === invId) {
      show('#reviewDetail', false);
      state.current = null;
    }
    await load();
    if (global.QrNotify) global.QrNotify.send(true);
  }

  /* --------------------- archiv dokončených inventur (FR-46) --------------- */

  async function detail(invId) {
    var protocol = await fetchProtocol(invId);
    if (!protocol) return;

    var inv = protocol.inventory || {};
    var s = protocol.summary || {};
    var diff = differenceInfo(protocol.items);

    state.current = invId;
    state.scope = 'archive';

    setText('#archiveDetailTitle', 'Archivovaná inventura: ' + (inv.name || '—'));
    setText('#archiveDetailMeta',
      'Stav ' + statusLabel(inv.status) +
      ' • odeslal ' + (inv.submitted_by_name || '—') +
      ' (' + formatDateTime(inv.submitted_at) + ')' +
      ' • schválil ' + (inv.approved_by_name || '—') +
      ' (' + formatDateTime(inv.approved_at) + ')');
    setText('#archiveDetailSummary', summaryLine(s));

    var body = $('#archiveDiffBody');
    if (body) {
      body.innerHTML = diff.shown.map(function (row) {
        return '<tr>' +
          '<td>' + esc(row.code) + '</td>' +
          '<td>' + esc(row.name) + '</td>' +
          '<td>' + esc(row.location) + '</td>' +
          '<td>' + esc(row.state) + '</td>' +
        '</tr>';
      }).join('');
    }

    show('#archiveDiffWrap', diff.total > 0);
    show('#archiveDiffEmpty', diff.total === 0);
    setText('#archiveDiffMore', diff.hidden > 0
      ? '… a dalších ' + diff.hidden + ' kusů (celkem rozdílů: ' + diff.total + ').'
      : '');
    setText('#archiveDetailHint',
      'Data archivované inventury jsou uzamčená (FR-45). Protokol lze stáhnout opakovaně.');

    show('#archiveDetail', true);
    if (global.QrExportUi) global.QrExportUi.setInventory(invId, inv.name);
  }

  /** FR-47: protokol o inventuře v PDF (funguje i pro archivované inventury). */
  async function downloadProtocol() {
    if (!state.current) {
      toast('Nejprve vyberte inventuru.', false);
      return;
    }

    if (!global.QrProtokol) {
      toast('Modul protokolu se nenačetl.', false);
      return;
    }

    var protocol = await fetchProtocol(state.current);
    if (!protocol) return;

    try {
      var bytes = await global.QrProtokol.buildProtocolPdf(protocol);
      global.QrProtokol.downloadPdf(bytes, 'protokol-' +
        String((protocol.inventory || {}).prefix || 'inventura').toLowerCase() + '.pdf');
      toast('Protokol stažen.');
    } catch (error) {
      toast('PDF se nepodařilo vytvořit: ' + errorMessage(error), false);
    }
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    ['#reviewTable', '#archiveTable'].forEach(function (sel) {
      var table = $(sel);
      if (!table) return;

      table.addEventListener('click', function (event) {
        var button = event.target.closest(
          'button[data-review], button[data-reject], button[data-detail]');
        if (!button) return;

        if (button.dataset.review) review(button.dataset.review);
        else if (button.dataset.reject) reject(button.dataset.reject);
        else if (button.dataset.detail) detail(button.dataset.detail);
      });
    });

    [
      ['#btnApprove', function () { if (state.current) approve(state.current); }],
      ['#btnReject', function () { if (state.current) reject(state.current); }],
      ['#btnArchiveProtocol', downloadProtocol],
      ['#btnReviewReload', load],
      ['#btnArchiveReload', load]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });
  }

  global.QrArchiv = {
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    loadReview: loadReview,
    loadArchive: loadArchive,
    review: review,
    approve: approve,
    reject: reject,
    detail: detail,
    downloadProtocol: downloadProtocol,
    statusLabel: statusLabel,
    formatDateTime: formatDateTime,
    summaryLine: summaryLine,
    differenceRows: differenceRows,
    differenceInfo: differenceInfo,
    approvalWarning: approvalWarning,
    reviewLines: reviewLines,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrArchiv;
}
