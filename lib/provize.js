/* QR-Čtečka – partnerské provize a vyúčtování (FR-56, kapitola 12.4)
   ---------------------------------------------------------------------------
   Obchodní část partnerského programu: 15 % z prvního roku za každého klienta.
   Obrazovka ukazuje souhrn provizí, jejich seznam, připraví podklad vyúčtování
   a nabídne stažení dokladu v PDF.

   **Hranice, kterou držíme záměrně:** aplikace neeviduje platby klientů, proto
   provize vzniká jako „nevyúčtovaná“ a teprve superadmin ji vyúčtováním a
   potvrzením úhrady uzavře (kapitola 11.32). Provize ani doklady se nedají
   měnit z klienta – RLS je jen pro čtení.

   Čisté funkce (formátování částek a období, popisy stavů, řádky dokladu)
   testuje tests/unit/provize.test.js. */
'use strict';

(function (global) {
  var STATUS_LABEL = {
    accrued: 'nevyúčtováno',
    invoiced: 'vyúčtováno',
    paid: 'vyplaceno',
    cancelled: 'zrušeno',
    draft: 'připraveno',
    issued: 'vydáno'
  };

  var opts = null;
  var bound = false;
  var state = {
    program: null,
    commissions: [],
    statements: [],
    lastStatement: null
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

  /** Částka s českým formátem (1 122,00 Kč). */
  function money(value, currency) {
    var number = Number(value || 0);
    var text = number.toFixed(2).replace('.', ',');
    var parts = text.split(',');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return parts.join(',') + ' ' + (currency || 'CZK');
  }

  /** Sazba v procentech (0.15 → „15 %“). */
  function percent(rate) {
    var value = Number(rate || 0) * 100;
    return (Math.round(value * 100) / 100).toString().replace('.', ',') + ' %';
  }

  /** Datum jako 31. 12. 2026 (bez závislosti na časovém pásmu). */
  function dateText(value) {
    if (!value) return '—';
    var parts = String(value).slice(0, 10).split('-');
    if (parts.length !== 3) return String(value);
    return Number(parts[2]) + '. ' + Number(parts[1]) + '. ' + parts[0];
  }

  /** Období „1. 1. 2026 – 31. 3. 2026“. */
  function periodText(from, to) {
    return dateText(from) + ' – ' + dateText(to);
  }

  function statusLabel(status) {
    return STATUS_LABEL[status] || status || '—';
  }

  /** Řádky souhrnu provizí. */
  function summaryRows(program) {
    var p = program || {};
    var s = p.summary || {};
    return [
      ['Sazba', percent(p.rate) + (p.rate_individual ? ' (individuální dohoda)' : '')],
      ['Klientů s provizí', String(s.clients || 0)],
      ['Nevyúčtováno', money(s.accrued, (p.program || {}).currency)],
      ['Čeká na úhradu klientem', money(s.awaiting_client, (p.program || {}).currency) +
        (Number(s.awaiting_client_count || 0) > 0
          ? ' (' + s.awaiting_client_count + '×)' : '')],
      ['Vyúčtováno (čeká na úhradu)', money(s.invoiced, (p.program || {}).currency)],
      ['Vyplaceno', money(s.paid, (p.program || {}).currency)],
      ['Celkem', money(s.total, (p.program || {}).currency)],
      ['Vyplatit', p.payout_due ? 'ano – součet je nad minimální výplatou' : 'ne – pod minimální výplatou']
    ];
  }

  /** Řádky popisu programu (12.4). */
  function programRows(program) {
    var pr = (program || {}).program || {};
    return [
      ['Sazba programu', percent(pr.rate)],
      ['Provizní období', (pr.months || 12) + ' měsíců od prvního předplatného klienta'],
      ['Minimální výplata', money(pr.payout_minimum, pr.currency)],
      ['Měna', pr.currency || 'CZK'],
      ['Vyžadovat úhradu klienta', pr.require_client_payment
        ? 'ano – do vyúčtování jdou jen provize s doloženou úhradou'
        : 'ne – vyúčtují se i provize bez doložené úhrady'],
      ['Poznámka', pr.note || '—']
    ];
  }

  /** Řádek tabulky provizí s informací o úhradě klientem (12.4). */
  /** Stav provize s informací o doložené úhradě klienta (12.4).
     Hint má smysl jen u nevyúčtovaných provizí – u vyúčtovaných už je rozhodnuto. */
  function paymentLabel(commission) {
    var c = commission || {};
    var label = statusLabel(c.status);

    if (c.status !== 'accrued') return label;
    if (c.client_paid || c.client_payment_id) {
      return label + ' · klient uhradil' +
        (c.client_paid_at ? ' ' + dateText(c.client_paid_at) : '');
    }
    return label + ' · bez doložené úhrady klienta';
  }

  function commissionRow(commission, currency) {
    var c = commission || {};
    return [
      c.client || '—',
      periodText(c.period_start, c.period_end),
      money(c.base_amount, currency),
      percent(c.rate),
      money(c.amount, currency),
      paymentLabel(c)
    ];
  }

  /** Doklad (PDF) – řádky položek a souhrn. */
  function statementRows(statement) {
    var st = statement || {};
    var currency = st.currency || 'CZK';

    return {
      head: ['Klient', 'Období', 'Základ', 'Sazba', 'Provize'],
      items: (st.items || []).map(function (item) {
        return [
          item.client || '—',
          periodText(item.period_start, item.period_end),
          money(item.base_amount, currency),
          percent(item.rate),
          money(item.amount, currency)
        ];
      }),
      meta: [
        ['Doklad', st.number || '(koncept)'],
        ['Partner', st.partner || '—'],
        ['IČO', st.partner_ico || '—'],
        ['Období', periodText(st.period_from, st.period_to)],
        ['Položek', String(st.commission_count || 0)],
        ['Stav', statusLabel(st.status)],
        ['Vydáno', st.issued_at ? dateText(st.issued_at) : '—'],
        ['Uhrazeno', st.paid_at ? dateText(st.paid_at) : '—']
      ],
      total: money(st.total, currency),
      currency: currency
    };
  }

  /** Popis seznamu provizí (kolik a za kolik). */
  function listText(commissions, currency) {
    var list = commissions || [];
    if (!list.length) return 'Zatím žádné provize – provize vzniká při založení předplatného klienta.';

    var total = list.reduce(function (sum, c) { return sum + Number(c.amount || 0); }, 0);
    return 'Provizí: ' + list.length + ', celkem ' + money(total, currency) + '.';
  }

  /** Souhrn pro hlavičku karty. */
  function headerText(program) {
    var p = program || {};
    if (!p.enabled) return 'Partnerský režim není zapnutý (12.3/12.4).';
    return p.message || ('Sazba ' + percent(p.rate) + '.');
  }

  /* ------------------- správa programu (superadmin, 12.4) ------------------ */

  /** Načte nastavení programu a přehled všech partnerů. */
  async function loadAdmin() {
    if (!opts || !opts.cloud) return null;

    var overview = await client().rpc('admin_partner_overview', {});
    if (overview.error) throw new Error(errorMessage(overview.error));

    state.overview = overview.data;
    var program = (overview.data || {}).program || {};

    if ($('#partneriRate')) $('#partneriRate').value = Number(program.rate || 0) * 100;
    if ($('#partneriMonths')) $('#partneriMonths').value = program.months || 12;
    if ($('#partneriPayoutMin')) $('#partneriPayoutMin').value = program.payout_minimum || 0;

    setText('#partneriInfo', overview.data.message);

    var currency = program.currency || 'CZK';
    var body = $('#partneriBody');
    if (body) {
      body.innerHTML = (overview.data.partners || []).map(function (p) {
        return '<tr>' +
          '<td class="nowrap">' + esc(p.company) + '</td>' +
          '<td class="nowrap">' + esc(percent(p.rate)) +
            (p.rate_individual ? ' <span class="small muted">(dohoda)</span>' : '') + '</td>' +
          '<td>' + esc(p.clients) + '</td>' +
          '<td class="nowrap">' + esc(money(p.accrued, currency)) + '</td>' +
          '<td class="nowrap">' + esc(money(p.invoiced, currency)) + '</td>' +
          '<td class="nowrap">' + esc(money(p.paid, currency)) + '</td>' +
          '<td>' + esc(p.statements) + '</td>' +
          '<td class="nowrap">' +
            '<button class="btn small ghost" type="button" data-rate="' + esc(p.company_id) + '">Sazba</button> ' +
            '<button class="btn small ghost" type="button" data-reset-rate="' + esc(p.company_id) + '">Sazba programu</button>' +
          '</td></tr>';
      }).join('');
    }

    /* Doklady, které čekají na vydání nebo úhradu. */
    var statements = await client().rpc('admin_partner_statements', { status_in: null });
    state.adminStatements = (statements.error ? [] : statements.data) || [];

    var stBody = $('#partneriStatementsBody');
    if (stBody) {
      stBody.innerHTML = state.adminStatements.map(function (st) {
        var actions = [];
        if (st.status === 'draft') {
          actions.push('<button class="btn small primary" type="button" data-issue="' + esc(st.id) + '">Vydat</button>');
          actions.push('<button class="btn small ghost" type="button" data-cancel="' + esc(st.id) + '">Zrušit</button>');
        } else if (st.status === 'issued') {
          actions.push('<button class="btn small primary" type="button" data-paid="' + esc(st.id) + '">Potvrdit úhradu</button>');
        }
        return '<tr>' +
          '<td class="nowrap">' + esc(st.number || '(koncept)') + '</td>' +
          '<td class="nowrap">' + esc(st.partner) + '</td>' +
          '<td class="nowrap">' + esc(periodText(st.period_from, st.period_to)) + '</td>' +
          '<td class="nowrap">' + esc(money(st.total, currency)) + '</td>' +
          '<td>' + esc(statusLabel(st.status)) + '</td>' +
          '<td class="nowrap">' + actions.join(' ') + '</td></tr>';
      }).join('');
    }

    return overview.data;
  }

  /** Uloží nastavení programu (sazba v procentech → podíl). */
  async function saveAdminSettings() {
    var ratePercent = Number((($('#partneriRate') || {}).value || '15').replace(',', '.'));
    var months = Number((($('#partneriMonths') || {}).value || '12'));
    var payoutMin = Number((($('#partneriPayoutMin') || {}).value || '0').replace(',', '.'));

    if (!isFinite(ratePercent) || ratePercent < 0 || ratePercent > 100) {
      throw new Error('Sazba musí být v procentech (0–100).');
    }

    var result = await client().rpc('admin_partner_settings', {
      rate_in: ratePercent / 100,
      months_in: months,
      payout_min_in: payoutMin,
      note_in: null
    });
    if (result.error) throw new Error(errorMessage(result.error));

    await loadAdmin();
    return result.data;
  }

  /** Individuální sazba partnera (nebo návrat k sazbě programu). */
  async function setRate(partnerCid, ratePercent) {
    var result = await client().rpc('admin_set_partner_rate', {
      partner_cid: partnerCid,
      rate_in: ratePercent === null ? null : ratePercent / 100,
      note_in: null
    });
    if (result.error) throw new Error(errorMessage(result.error));

    await loadAdmin();
    return result.data;
  }

  /** Vydání / úhrada / zrušení dokladu. */
  async function statementAction(action, statementId) {
    var fn = action === 'issue' ? 'partner_statement_issue'
      : action === 'paid' ? 'partner_statement_paid'
      : 'partner_statement_cancel';

    var result = await client().rpc(fn, { statement_id_in: statementId, note_in: null });
    if (result.error) throw new Error(errorMessage(result.error));

    await loadAdmin();
    return result.data;
  }

  /* ------------------------------- načtení -------------------------------- */

  async function load() {
    if (!opts || !opts.cloud) return null;

    var program = await client().rpc('partner_program', { partner_cid: null });
    if (program.error) {
      setText('#provizeInfo', 'Partnerský režim není pro tento účet dostupný.');
      return null;
    }

    state.program = program.data;
    setText('#provizeInfo', headerText(program.data));
    renderTable('#provizeSummaryBody', summaryRows(program.data));
    renderTable('#provizeProgramBody', programRows(program.data));

    var status = ($('#provizeStatus') || {}).value || null;
    var list = await client().rpc('partner_commissions_list', {
      partner_cid: null, status_in: status || null, limit_in: 200
    });
    state.commissions = (list.error ? [] : list.data) || [];

    var currency = (program.data.program || {}).currency || 'CZK';
    var body = $('#provizeBody');
    if (body) {
      body.innerHTML = state.commissions.map(function (c) {
        var row = commissionRow(c, currency);
        return '<tr>' + row.map(function (cell) {
          return '<td>' + esc(cell) + '</td>';
        }).join('') + '</tr>';
      }).join('');
    }
    setText('#provizeListInfo', listText(state.commissions, currency));

    var statements = await client().rpc('partner_statements_list', {
      partner_cid: null, limit_in: 50
    });
    state.statements = (statements.error ? [] : statements.data) || [];
    renderStatements(currency);

    /* Výchozí období podkladu: aktuální měsíc. */
    var from = $('#provizeFrom');
    var to = $('#provizeTo');
    if (from && !from.value) from.value = firstDayOfMonth();
    if (to && !to.value) to.value = today();

    return program.data;
  }

  function renderTable(selector, rows) {
    var body = $(selector);
    if (!body) return;
    body.innerHTML = (rows || []).map(function (row) {
      return '<tr><th class="nowrap">' + esc(row[0]) + '</th><td>' + esc(row[1]) + '</td></tr>';
    }).join('');
  }

  function renderStatements(currency) {
    var body = $('#provizeStatementsBody');
    if (!body) return;

    body.innerHTML = (state.statements || []).map(function (st) {
      return '<tr>' +
        '<td class="nowrap">' + esc(st.number || '(koncept)') + '</td>' +
        '<td class="nowrap">' + esc(periodText(st.period_from, st.period_to)) + '</td>' +
        '<td>' + esc(st.commission_count) + '</td>' +
        '<td class="nowrap">' + esc(money(st.total, st.currency || currency)) + '</td>' +
        '<td>' + esc(statusLabel(st.status)) + '</td>' +
        '<td class="nowrap">' +
          '<button class="btn small ghost" type="button" data-statement="' + esc(st.id) + '">PDF</button>' +
        '</td></tr>';
    }).join('');

    setText('#provizeStatementInfo', state.statements.length
      ? 'Vyúčtování: ' + state.statements.length + '.'
      : 'Zatím žádné vyúčtování – připravte podklad za období.');
  }

  function today() {
    return new Date().toISOString().slice(0, 10);
  }

  function firstDayOfMonth() {
    var now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
  }



  /* ------------------------------ akce ------------------------------------ */

  /** Připraví podklad vyúčtování za zadané období (12.4). */
  async function prepare() {
    var from = (($('#provizeFrom') || {}).value || '').trim();
    var to = (($('#provizeTo') || {}).value || '').trim();

    if (!from || !to) throw new Error('Zadejte prosím období vyúčtování.');
    if (to < from) throw new Error('Konec období nesmí být před začátkem.');

    var result = await client().rpc('partner_statement_prepare', {
      partner_cid: null, period_from_in: from, period_to_in: to, note_in: null
    });
    if (result.error) throw new Error(errorMessage(result.error));

    state.lastStatement = result.data;
    await load();
    return result.data;
  }

  /** Stáhne doklad vyúčtování v PDF (FR-56). */
  async function download(statementId) {
    if (!global.QrVyuctovani) throw new Error('Modul pro PDF není načtený.');

    var statement = (state.statements || []).filter(function (st) {
      return st.id === statementId;
    })[0];

    if (!statement) throw new Error('Vyúčtování nenalezeno.');

    return global.QrVyuctovani.download(statement);
  }

  /* ------------------------------- vazby ---------------------------------- */

  function bind() {
    if (bound) return;
    bound = true;

    var reload = $('#provizeReload');
    if (reload) {
      reload.addEventListener('click', function () {
        load().catch(function (error) { toast(errorMessage(error), false); });
      });
    }

    var statusSel = $('#provizeStatus');
    if (statusSel) {
      statusSel.addEventListener('change', function () {
        load().catch(function (error) { toast(errorMessage(error), false); });
      });
    }

    var prepareBtn = $('#btnProvizePrepare');
    if (prepareBtn) {
      prepareBtn.addEventListener('click', async function () {
        prepareBtn.disabled = true;
        try {
          var data = await prepare();
          toast(data.message || 'Podklad připraven.', true);
        } catch (error) {
          toast(errorMessage(error), false);
        } finally {
          prepareBtn.disabled = false;
        }
      });
    }

    var body = $('#provizeStatementsBody');
    if (body) {
      body.addEventListener('click', async function (event) {
        var button = event.target.closest('button[data-statement]');
        if (!button) return;
        try {
          await download(button.getAttribute('data-statement'));
          toast('Doklad se stáhl.', true);
        } catch (error) {
          toast(errorMessage(error), false);
        }
      });
    }

    /* --- správa programu superadminem (12.4) --- */
    var saveBtn = $('#btnPartneriSave');
    if (saveBtn) {
      saveBtn.addEventListener('click', async function () {
        saveBtn.disabled = true;
        try {
          var data = await saveAdminSettings();
          toast(data.message || 'Nastavení programu uloženo.', true);
        } catch (error) {
          toast(errorMessage(error), false);
        } finally {
          saveBtn.disabled = false;
        }
      });
    }

    var partnersBody = $('#partneriBody');
    if (partnersBody) {
      partnersBody.addEventListener('click', async function (event) {
        var reset = event.target.closest('button[data-reset-rate]');
        var rateBtn = event.target.closest('button[data-rate]');

        try {
          if (reset) {
            var back = await setRate(reset.getAttribute('data-reset-rate'), null);
            toast(back.message || 'Platí sazba programu.', true);
          } else if (rateBtn) {
            /* Přednost má jednotný dialog aplikace; nativní prompt je jen záloha. */
            var value = opts.prompt
              ? await opts.prompt({
                  title: 'Individuální sazba partnera',
                  text: 'Sazba provize v procentech (např. 20). Platí pro tohoto partnera místo sazby programu.',
                  value: '15',
                  required: true
                })
              : global.prompt('Individuální sazba partnera v procentech (např. 20):', '15');
            if (value === null) return;
            var parsed = Number(String(value).replace(',', '.'));
            if (!isFinite(parsed) || parsed < 0 || parsed > 100) {
              throw new Error('Sazba musí být v procentech (0–100).');
            }
            var res = await setRate(rateBtn.getAttribute('data-rate'), parsed);
            toast(res.message || 'Sazba uložena.', true);
          }
        } catch (error) {
          toast(errorMessage(error), false);
        }
      });
    }

    var adminStatements = $('#partneriStatementsBody');
    if (adminStatements) {
      adminStatements.addEventListener('click', async function (event) {
        var issue = event.target.closest('button[data-issue]');
        var paid = event.target.closest('button[data-paid]');
        var cancel = event.target.closest('button[data-cancel]');

        try {
          if (issue) {
            var issued = await statementAction('issue', issue.getAttribute('data-issue'));
            toast(issued.message || 'Vyúčtování vydáno.', true);
          } else if (paid) {
            var paidRes = await statementAction('paid', paid.getAttribute('data-paid'));
            toast(paidRes.message || 'Úhrada potvrzena.', true);
          } else if (cancel) {
            var ok = opts.confirm
              ? await opts.confirm({
                  title: 'Zrušit podklad vyúčtování?',
                  text: 'Provize zůstanou nevyúčtované a můžete připravit nový podklad.',
                  okLabel: 'Zrušit podklad'
                })
              : true;
            if (!ok) return;
            var cancelled = await statementAction('cancel', cancel.getAttribute('data-cancel'));
            toast(cancelled.message || 'Podklad zrušen.', true);
          }
        } catch (error) {
          toast(errorMessage(error), false);
        }
      });
    }
  }

  /** Inicializace (volá app.js po přihlášení). */
  function init(options) {
    opts = options || {};
    bind();
  }

  global.QrProvize = {
    /* čisté funkce */
    money: money,
    percent: percent,
    dateText: dateText,
    periodText: periodText,
    statusLabel: statusLabel,
    summaryRows: summaryRows,
    programRows: programRows,
    commissionRow: commissionRow,
    paymentLabel: paymentLabel,
    statementRows: statementRows,
    listText: listText,
    headerText: headerText,
    /* stav */
    getState: function () { return state; },
    /* API */
    init: init,
    load: load,
    prepare: prepare,
    download: download,
    loadAdmin: loadAdmin,
    saveAdminSettings: saveAdminSettings,
    setRate: setRate,
    statementAction: statementAction
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrProvize;
}
