/* QR-Čtečka – obchodní doúčtnění partnerského programu (FR-56, kapitola 12.4)
   ---------------------------------------------------------------------------
   Doplňuje partnerský program o to, co 11.32 označovala za „mimo rozsah“:

     1. **platby klientů** (naše pohledávky) a jejich párování na provize,
     2. **propojení vyúčtování** partnera s naším fakturačním systémem –
        číslo našeho dokladu, export podkladu a import úhrad z účetnictví.

   Obrazovka je pro superadmina (záložka Partneři): evidence a import plateb,
   a u vyúčtování nastavení našeho dokladu, export a import úhrad.

   Čisté funkce (mapování sloupců, převod částek a dat, kontrola řádků,
   sestavení CSV) testuje tests/unit/doucneni.test.js. */
'use strict';

(function (global) {
  /* Kanonická pole importu plateb + rozpoznávané varianty hlaviček
     (bez diakritiky, malými písmeny) – stejná zásada jako FR-12. */
  var PAYMENT_FIELDS = [
    { key: 'invoice_no', label: 'Číslo faktury', required: false,
      aliases: ['cislo faktury', 'faktura', 'cislo dokladu', 'doklad', 'invoice', 'invoice_no'] },
    { key: 'company_ico', label: 'IČO', required: false,
      aliases: ['ico', 'i co', 'ic', 'company_ico'] },
    { key: 'company_name', label: 'Firma', required: false,
      aliases: ['firma', 'nazev firmy', 'obchodni nazev', 'klient', 'company', 'company_name'] },
    { key: 'amount', label: 'Částka', required: true,
      aliases: ['castka', 'castka k uhrade', 'uhrazeno', 'suma', 'celkem', 'amount', 'castka vcetne dph'] },
    { key: 'paid_at', label: 'Datum úhrady', required: false,
      aliases: ['datum uhrady', 'datum', 'uhrazeno dne', 'paid_at', 'paid', 'datum platby'] },
    { key: 'variable_symbol', label: 'Variabilní symbol', required: false,
      aliases: ['variabilni symbol', 'vs', 'var symbol', 'variable_symbol'] },
    { key: 'period_from', label: 'Období od', required: false,
      aliases: ['obdobi od', 'od', 'period from', 'period_from'] },
    { key: 'period_to', label: 'Období do', required: false,
      aliases: ['obdobi do', 'do', 'period to', 'period_to'] },
    { key: 'method', label: 'Způsob platby', required: false,
      aliases: ['zpusob platby', 'zpusob', 'forma uhrady', 'method'] },
    { key: 'external_ref', label: 'Odkaz v systému', required: false,
      aliases: ['odkaz v systemu', 'odkaz', 'external_ref', 'ref', 'cislo dokladu v systemu'] },
    { key: 'note', label: 'Poznámka', required: false,
      aliases: ['poznamka', 'note', 'komentar'] }
  ];

  /* Pole importu úhrad partnerům z našeho účetnictví. */
  var PAYOUT_FIELDS = [
    { key: 'document', label: 'Doklad', required: true,
      aliases: ['doklad', 'cislo dokladu', 'nase cislo', 'document', 'doklad nas'] },
    { key: 'paid_at', label: 'Datum úhrady', required: false,
      aliases: ['datum uhrady', 'datum', 'paid_at', 'uhrazeno dne'] },
    { key: 'payment_ref', label: 'Odkaz na úhradu', required: false,
      aliases: ['odkaz na uhradu', 'payment_ref', 'vypis', 'platebni prikaz', 'ref'] }
  ];

  var METHOD_LABEL = {
    bank: 'převodem',
    card: 'kartou',
    cash: 'hotově',
    other: 'jinak'
  };

  /** Normalizace textu pro porovnání (bez diakritiky, malá písmena). */
  function norm(text) {
    return String(text == null ? '' : text)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim()
      .replace(/\s+/g, ' ');
  }

  /** Částka z textu: „1 234,50 Kč“ → 1234.5; nečíselný vstup → null. */
  function amountValue(text) {
    var raw = String(text == null ? '' : text).replace(/\s/g, '').replace(/Kč/gi, '');
    var normalized;

    if (!raw) return null;

    /* Český formát: tečka jako oddělovač tisíců, čárka jako desetinná. */
    if (raw.indexOf(',') !== -1) {
      normalized = raw.replace(/\./g, '').replace(',', '.');
    } else {
      normalized = raw;
    }

    normalized = normalized.replace(/[^0-9.\-]/g, '');
    if (!normalized || !/^-?\d*\.?\d*$/.test(normalized)) return null;

    var value = Number(normalized);
    return isFinite(value) ? value : null;
  }

  /** Ověří, že jde o skutečné datum (např. 31. 2. neexistuje) a vrátí ISO tvar. */
  function isoDate(year, month, day) {
    var date = new Date(Date.UTC(year, month - 1, day));

    if (date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day) {
      return null;
    }

    return year + '-' + pad(month) + '-' + pad(day);
  }

  /** Datum z textu → `YYYY-MM-DD`; podporuje ISO a český tvar.
     Jiné tvary (např. `8/15/2026`) záměrně odmítáme – jsou nejednoznačné a
     špatně zapsané datum v účetnictví je horší než odmítnutý řádek. */
  function dateValue(text) {
    var raw = String(text == null ? '' : text).trim();
    var match;

    if (!raw) return null;

    match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) return isoDate(Number(match[1]), Number(match[2]), Number(match[3]));

    match = raw.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/);
    if (match) return isoDate(Number(match[3]), Number(match[2]), Number(match[1]));

    return null;
  }

  function pad(value) {
    return String(value).length < 2 ? '0' + value : String(value);
  }

  function methodLabel(method) {
    return METHOD_LABEL[method] || method || '—';
  }

  /** Dnešní datum v ISO tvaru (výchozí hodnota polí). */
  function today() {
    var now = new Date();
    return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Rozpozná hlavičku sloupce → kanonický klíč (nebo null). */
  function headerKey(text, fields) {
    var n = norm(text);
    var list = fields || PAYMENT_FIELDS;
    var i;
    var a;

    if (!n) return null;

    for (i = 0; i < list.length; i++) {
      if (list[i].aliases.indexOf(n) !== -1) return list[i].key;
    }
    for (i = 0; i < list.length; i++) {
      for (a = 0; a < list[i].aliases.length; a++) {
        if (list[i].aliases[a].length >= 3 && n.indexOf(list[i].aliases[a]) !== -1) {
          return list[i].key;
        }
      }
    }
    return null;
  }

  /** Automatické mapování sloupců souboru na kanonická pole. */
  function mapHeaders(headers, fields) {
    var mapping = {};
    (headers || []).forEach(function (header) {
      var key = headerKey(header, fields);
      if (key && !mapping[key]) mapping[key] = header;
    });
    return mapping;
  }

  /** Hodnota sloupce podle mapování (mapování drží název hlavičky). */
  function cellValue(parsed, row, mapping, key) {
    var header = mapping ? mapping[key] : null;
    var index;
    if (!header) return '';
    index = (parsed.headers || []).indexOf(header);
    if (index === -1) return '';
    return row[index] == null ? '' : String(row[index]).trim();
  }

  /** Převede načtený soubor na řádky pro RPC (částky a data normalizované). */
  function rowsFromParsed(parsed, mapping, fields) {
    var list = fields || PAYMENT_FIELDS;
    return (parsed.rows || []).map(function (row) {
      var out = {};
      list.forEach(function (field) {
        var raw = cellValue(parsed, row, mapping, field.key);
        if (!raw) return;

        if (field.key === 'amount') {
          var amount = amountValue(raw);
          if (amount !== null) out.amount = amount;
          return;
        }
        if (field.key === 'paid_at' || field.key === 'period_from' || field.key === 'period_to') {
          var date = dateValue(raw);
          if (date) out[field.key] = date;
          return;
        }
        out[field.key] = raw;
      });
      return out;
    });
  }

  /** Kontrola řádků před importem – chyby se hlásí po řádcích (FR-13). */
  function validateRows(rows, fields) {
    var list = fields || PAYMENT_FIELDS;
    var ok = [];
    var errors = [];

    (rows || []).forEach(function (row, index) {
      var messages = [];

      list.forEach(function (field) {
        if (field.required && (row[field.key] === undefined || row[field.key] === '')) {
          messages.push('chybí ' + field.label.toLowerCase());
        }
      });

      if (row.amount !== undefined &&
          (typeof row.amount !== 'number' || !isFinite(row.amount) || row.amount < 0)) {
        messages.push('částka musí být nezáporné číslo');
      }
      if (row.period_from && row.period_to && row.period_to < row.period_from) {
        messages.push('konec období je před začátkem');
      }
      if (list === PAYMENT_FIELDS && !row.company_id && !row.company_ico && !row.company_name) {
        messages.push('chybí firma (IČO nebo název)');
      }

      if (messages.length) {
        errors.push({ row: index + 1, message: messages.join('; '), data: row });
      } else {
        ok.push(row);
      }
    });

    return { ok: ok, errors: errors, total: (rows || []).length };
  }

  /** Escapování hodnoty pro CSV (uvozovky, oddělovač, nové řádky). */
  function csvEscape(value, delimiter) {
    var text = value == null ? '' : String(value);
    var sep = delimiter || ';';
    if (text.indexOf('"') !== -1 || text.indexOf(sep) !== -1 ||
        text.indexOf('\n') !== -1 || text.indexOf('\r') !== -1) {
      return '"' + text.replace(/"/g, '""') + '"';
    }
    return text;
  }

  /** CSV ze `columns`/`rows` (výstup RPC, např. export vyúčtování). */
  function csvFromColumns(exported, delimiter) {
    var sep = delimiter || ';';
    var columns = (exported && exported.columns) || [];
    var rows = (exported && exported.rows) || [];
    var lines = [];

    lines.push(columns.map(function (column) {
      return csvEscape(column.label || column.key, sep);
    }).join(sep));

    rows.forEach(function (row) {
      lines.push(columns.map(function (column) {
        return csvEscape(row[column.key], sep);
      }).join(sep));
    });

    return lines.join('\r\n');
  }

  /** Vzorový CSV pro import (FR-11). */
  function templateCsv(fields, delimiter) {
    var list = fields || PAYMENT_FIELDS;
    var sep = delimiter || ';';
    var header = list.map(function (field) { return csvEscape(field.label, sep); }).join(sep);
    var example;

    if (list === PAYOUT_FIELDS) {
      example = [csvEscape('FV-2026-0007', sep), csvEscape('05.10.2026', sep),
                 csvEscape('výpis 10/2026', sep)].join(sep);
    } else {
      example = list.map(function (field) {
        if (field.key === 'company_ico') return '12345679';
        if (field.key === 'company_name') return csvEscape('DEMO Firma Alfa a.s.', sep);
        if (field.key === 'amount') return '1234,50';
        if (field.key === 'paid_at') return '15.08.2026';
        if (field.key === 'period_from') return '01.08.2026';
        if (field.key === 'period_to') return '31.08.2026';
        if (field.key === 'invoice_no') return 'FV-2026-0001';
        if (field.key === 'variable_symbol') return '2026000001';
        if (field.key === 'method') return 'bank';
        return '';
      }).join(sep);
    }

    return header + '\r\n' + example + '\r\n';
  }

  /** Souhrn plateb (počet, součet, spárované provize). */
  function paymentsSummary(payments) {
    return (payments || []).reduce(function (acc, payment) {
      acc.count += 1;
      acc.amount += Number(payment.amount || 0);
      acc.matched += Number(payment.matched_commissions || 0);
      acc.matched_amount += Number(payment.matched_amount || 0);
      return acc;
    }, { count: 0, amount: 0, matched: 0, matched_amount: 0 });
  }

  /** Popis párování platby pro tabulku. */
  function matchText(payment) {
    var matched = Number((payment && payment.matched_commissions) || 0);
    if (!matched) return 'bez provize';
    return matched + '× provize (' + money(payment.matched_amount) + ')';
  }

  /** Částka česky (tisíce mezerou, desetinná čárka) – stejná zásada jako
     v app/lib/provize.js, aby se v tabulce nerozešlo formátování. */
  function money(value) {
    var text = Number(value || 0).toFixed(2).replace('.', ',');
    var parts = text.split(',');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return parts.join(',') + ' Kč';
  }

  /** Datum v českém tvaru (15. 8. 2026); prázdná hodnota → „—“. */
  function dateText(value) {
    var text;
    var parts;
    if (!value) return '—';
    text = String(value).slice(0, 10);
    parts = text.split('-');
    if (parts.length !== 3) return text;
    return Number(parts[2]) + '. ' + Number(parts[1]) + '. ' + parts[0];
  }

  /* ------------------------------- UI ------------------------------------- */

  var opts = null;
  var bound = false;
  var state = {
    payments: [],
    companies: [],
    statements: [],
    importPreview: null,
    payoutPreview: null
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

  function setHtml(sel, html) {
    var el = $(sel);
    if (el) el.innerHTML = html;
  }

  function toast(message, ok) {
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function downloadFile(text, filename, mime) {
    var blob = new Blob([text], { type: mime || 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  /** Načte soubor jako text (CSV) a rozparsuje ho. */
  function readFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('Soubor se nepodařilo načíst.')); };
      reader.onload = function () {
        try {
          resolve(global.QrImport.parseDelimited(String(reader.result || ''), null, true));
        } catch (error) {
          reject(error);
        }
      };
      reader.readAsText(file, 'utf-8');
    });
  }

  /** Vykreslí tabulku plateb. */
  function renderPayments() {
    var summary = paymentsSummary(state.payments);
    setText('#doucneniSummary', summary.count + ' plateb, celkem ' + money(summary.amount) +
      ', spárováno ' + summary.matched + ' provizí (' + money(summary.matched_amount) + ')');

    if (!state.payments.length) {
      setHtml('#doucneniPaymentsBody',
        '<tr><td colspan="8" class="muted">Zatím žádné platby klientů.</td></tr>');
      return;
    }

    setHtml('#doucneniPaymentsBody', state.payments.map(function (payment) {
      return '<tr>' +
        '<td>' + esc(payment.client) + '</td>' +
        '<td>' + esc(payment.invoice_no || '—') + '</td>' +
        '<td>' + dateText(payment.paid_at) + '</td>' +
        '<td>' + esc(payment.period_from ? dateText(payment.period_from) + ' – ' + dateText(payment.period_to) : '—') + '</td>' +
        '<td class="nowrap">' + money(payment.amount) + '</td>' +
        '<td>' + esc(methodLabel(payment.method)) + (payment.source === 'import' ? ' <span class="small muted">(import)</span>' : '') + '</td>' +
        '<td>' + esc(matchText(payment)) + '</td>' +
        '<td><button class="btn ghost" type="button" data-remove="' + esc(payment.id) + '">Odstranit</button></td>' +
      '</tr>';
    }).join(''));
  }

  /** Vykreslí tabulku vyúčtování s propojením na náš systém. */
  function renderStatements() {
    var list = (state.statements || []).filter(function (st) {
      return st.status === 'issued' || st.status === 'paid';
    });

    if (!list.length) {
      setHtml('#doucneniStatementsBody',
        '<tr><td colspan="7" class="muted">Žádné vydané vyúčtování k doúčtování.</td></tr>');
      return;
    }

    setHtml('#doucneniStatementsBody', list.map(function (st) {
      return '<tr>' +
        '<td>' + esc(st.number || '—') + '</td>' +
        '<td>' + esc(st.partner) + '</td>' +
        '<td>' + esc(dateText(st.period_from)) + ' – ' + esc(dateText(st.period_to)) + '</td>' +
        '<td class="nowrap">' + money(st.total) + '</td>' +
        '<td>' + esc(st.our_document_no || '—') + '</td>' +
        '<td>' + esc(st.status === 'paid' ? 'uhrazeno ' + dateText(st.paid_at) : 'k úhradě') +
          (st.exported_at ? ' <span class="small muted">(export ' + dateText(st.exported_at) + ')</span>' : '') + '</td>' +
        '<td class="nowrap">' +
          '<button class="btn ghost" type="button" data-document="' + esc(st.id) + '">Náš doklad</button> ' +
          '<button class="btn ghost" type="button" data-export="' + esc(st.id) + '">Export</button>' +
        '</td>' +
      '</tr>';
    }).join(''));
  }

  /** Naplní výběr firem (pro ruční evidenci platby). */
  function renderCompanies() {
    var select = $('#doucneniCompany');
    if (!select) return;
    select.innerHTML = '<option value="">— vyberte firmu —</option>' +
      state.companies.map(function (company) {
        return '<option value="' + esc(company.id) + '">' + esc(company.name) + '</option>';
      }).join('');
  }

  /* ------------------------------- API ------------------------------------ */

  function load() {
    var db = client();
    var jobs = [
      db.rpc('client_payments_list', { company_id_in: null, limit_in: 200 }),
      db.rpc('admin_partner_statements', { status_in: null, limit_in: 100 })
    ];

    /* Seznam firem stačí načíst jednou – slouží k výběru u ruční evidence. */
    jobs.push(state.companies.length
      ? Promise.resolve({ data: { companies: state.companies } })
      : db.rpc('admin_platform_overview', {}));

    return Promise.all(jobs).then(function (results) {
      if (results[0].error) throw results[0].error;
      if (results[1].error) throw results[1].error;

      state.payments = results[0].data || [];
      state.statements = results[1].data || [];

      if (!state.companies.length) {
        state.companies = ((results[2].data || {}).companies || []).map(function (row) {
          return { id: row.id, name: row.name };
        });
      }

      renderCompanies();
      renderPayments();
      renderStatements();
      return state;
    });
  }

  /** Ruční evidence platby z formuláře. */
  function addPayment() {
    var companyId = $('#doucneniCompany') ? $('#doucneniCompany').value : '';
    var amount = amountValue($('#doucneniAmount') ? $('#doucneniAmount').value : '');
    var paidAt = $('#doucneniPaidAt') ? $('#doucneniPaidAt').value : '';
    var invoiceNo = $('#doucneniInvoice') ? $('#doucneniInvoice').value : '';
    var from = $('#doucneniPeriodFrom') ? $('#doucneniPeriodFrom').value : '';
    var to = $('#doucneniPeriodTo') ? $('#doucneniPeriodTo').value : '';
    var method = $('#doucneniMethod') ? $('#doucneniMethod').value : 'bank';

    if (!companyId) throw new Error('Vyberte firmu, které se platba týká.');
    if (amount === null) throw new Error('Zadejte částku platby (např. 1234,50).');

    return client().rpc('client_payment_add', {
      company_id_in: companyId,
      amount_in: amount,
      paid_at_in: paidAt || null,
      invoice_no_in: invoiceNo || null,
      period_from_in: from || null,
      period_to_in: to || null,
      method_in: method || 'bank'
    }).then(function (result) {
      if (result.error) throw result.error;
      return load().then(function () { return result.data; });
    });
  }

  function removePayment(id) {
    return client().rpc('client_payment_remove', { payment_id_in: id })
      .then(function (result) {
        if (result.error) throw result.error;
        return load().then(function () { return result.data; });
      });
  }

  /** Načte soubor plateb a připraví náhled (kolik projde a co je špatně). */
  function previewImport(file) {
    return readFile(file).then(function (parsed) {
      var mapping = mapHeaders(parsed.headers, PAYMENT_FIELDS);
      var rows = rowsFromParsed(parsed, mapping, PAYMENT_FIELDS);
      var checked = validateRows(rows, PAYMENT_FIELDS);

      state.importPreview = { rows: checked.ok, checked: checked, mapping: mapping };
      setText('#doucneniImportInfo', 'Soubor ' + file.name + ': ' + checked.total + ' řádků, ' +
        checked.ok.length + ' k importu, ' + checked.errors.length + ' s chybou.' +
        (checked.errors.length ? ' První chyba (řádek ' + checked.errors[0].row + '): ' +
          checked.errors[0].message : ''));

      return state.importPreview;
    });
  }

  function runImport() {
    if (!state.importPreview || !state.importPreview.rows.length) {
      throw new Error('Nejdřív vyberte soubor s platbami.');
    }

    return client().rpc('client_payments_import', { rows_in: state.importPreview.rows })
      .then(function (result) {
        if (result.error) throw result.error;
        state.importPreview = null;
        return load().then(function () { return result.data; });
      });
  }

  /** Propojí vyúčtování s naším dokladem (číslo se zadává ručně). */
  async function setDocument(statementId) {
    var statement = (state.statements || []).filter(function (st) {
      return st.id === statementId;
    })[0] || {};
    var question = 'Číslo našeho dokladu (faktura nebo závazek) pro ' +
      (statement.number || 'vyúčtování') + ':';
    var value = opts && opts.prompt
      ? await opts.prompt({
          title: 'Náš doklad',
          text: question + ' Podle něj se doúčtuje i úhrada partnerovi.',
          value: statement.our_document_no || '',
          required: true
        })
      : global.prompt(question, statement.our_document_no || '');

    if (value === null) return null;
    if (!String(value).trim()) throw new Error('Zadejte číslo našeho dokladu.');

    return client().rpc('partner_statement_document', {
      statement_id_in: statementId,
      our_document_no_in: String(value).trim()
    }).then(function (result) {
      if (result.error) throw result.error;
      return load().then(function () { return result.data; });
    });
  }

  /** Stáhne podklad vyúčtování pro náš fakturační systém (CSV). */
  function exportStatement(statementId) {
    return client().rpc('partner_statement_export', {
      statement_id_in: statementId,
      format_in: 'csv'
    }).then(function (result) {
      if (result.error) throw result.error;
      /* BOM kvůli Excelu (stejná zásada jako u exportu majetku, FR-48). */
      downloadFile('\ufeff' + csvFromColumns(result.data, ';'), result.data.filename);
      return load().then(function () { return result.data; });
    });
  }

  /** Načte soubor úhrad z účetnictví a připraví náhled. */
  function previewPayouts(file) {
    return readFile(file).then(function (parsed) {
      var mapping = mapHeaders(parsed.headers, PAYOUT_FIELDS);
      var rows = rowsFromParsed(parsed, mapping, PAYOUT_FIELDS);
      var checked = validateRows(rows, PAYOUT_FIELDS);

      state.payoutPreview = { rows: checked.ok, checked: checked };
      setText('#doucneniPayoutInfo', 'Soubor ' + file.name + ': ' + checked.total + ' řádků, ' +
        checked.ok.length + ' k importu, ' + checked.errors.length + ' s chybou.' +
        (checked.errors.length ? ' První chyba (řádek ' + checked.errors[0].row + '): ' +
          checked.errors[0].message : ''));

      return state.payoutPreview;
    });
  }

  function runPayoutImport() {
    if (!state.payoutPreview || !state.payoutPreview.rows.length) {
      throw new Error('Nejdřív vyberte soubor s úhradami.');
    }

    return client().rpc('partner_statement_payout_import', { rows_in: state.payoutPreview.rows })
      .then(function (result) {
        if (result.error) throw result.error;
        state.payoutPreview = null;
        return load().then(function () { return result.data; });
      });
  }

  /* ------------------------------- vazby ---------------------------------- */

  function bind() {
    if (bound) return;
    bound = true;

    var reload = $('#doucneniReload');
    if (reload) {
      reload.addEventListener('click', function () {
        load().catch(function (error) { toast(errorMessage(error), false); });
      });
    }

    var addBtn = $('#btnDoucneniAdd');
    if (addBtn) {
      addBtn.addEventListener('click', async function () {
        addBtn.disabled = true;
        try {
          var data = await addPayment();
          toast(data.message || 'Platba evidována.', true);
        } catch (error) {
          toast(errorMessage(error), false);
        } finally {
          addBtn.disabled = false;
        }
      });
    }

    var paymentsBody = $('#doucneniPaymentsBody');
    if (paymentsBody) {
      paymentsBody.addEventListener('click', async function (event) {
        var button = event.target.closest('button[data-remove]');
        if (!button) return;
        try {
          var ok = opts && opts.confirm
            ? await opts.confirm({
                title: 'Odstranit platbu z evidence?',
                text: 'Vazba na provize se uvolní – u vyúčtování se mohou jevit jako neuhrazené.',
                okLabel: 'Odstranit'
              })
            : true;
          if (!ok) return;
          var res = await removePayment(button.getAttribute('data-remove'));
          toast(res.message || 'Platba odstraněna.', true);
        } catch (error) {
          toast(errorMessage(error), false);
        }
      });
    }

    var templateBtn = $('#btnDoucneniTemplate');
    if (templateBtn) {
      templateBtn.addEventListener('click', function () {
        downloadFile('\ufeff' + templateCsv(PAYMENT_FIELDS, ';'), 'vzor-plateb-klientu.csv');
      });
    }

    var importFile = $('#doucneniImportFile');
    if (importFile) {
      importFile.addEventListener('change', async function () {
        if (!importFile.files || !importFile.files[0]) return;
        try {
          await previewImport(importFile.files[0]);
        } catch (error) {
          toast(errorMessage(error), false);
        }
      });
    }

    var importBtn = $('#btnDoucneniImport');
    if (importBtn) {
      importBtn.addEventListener('click', async function () {
        importBtn.disabled = true;
        try {
          var data = await runImport();
          toast(data.message || 'Platby naimportovány.', true);
        } catch (error) {
          toast(errorMessage(error), false);
        } finally {
          importBtn.disabled = false;
        }
      });
    }

    var statementsBody = $('#doucneniStatementsBody');
    if (statementsBody) {
      statementsBody.addEventListener('click', async function (event) {
        var documentBtn = event.target.closest('button[data-document]');
        var exportBtn = event.target.closest('button[data-export]');

        try {
          if (documentBtn) {
            var res = await setDocument(documentBtn.getAttribute('data-document'));
            if (res) toast(res.message || 'Doklad propojen.', true);
          } else if (exportBtn) {
            var exported = await exportStatement(exportBtn.getAttribute('data-export'));
            toast(exported.message || 'Export připraven.', true);
          }
        } catch (error) {
          toast(errorMessage(error), false);
        }
      });
    }

    var payoutFile = $('#doucneniPayoutFile');
    if (payoutFile) {
      payoutFile.addEventListener('change', async function () {
        if (!payoutFile.files || !payoutFile.files[0]) return;
        try {
          await previewPayouts(payoutFile.files[0]);
        } catch (error) {
          toast(errorMessage(error), false);
        }
      });
    }

    var payoutBtn = $('#btnDoucneniPayouts');
    if (payoutBtn) {
      payoutBtn.addEventListener('click', async function () {
        payoutBtn.disabled = true;
        try {
          var data = await runPayoutImport();
          toast(data.message || 'Úhrady naimportovány.', true);
        } catch (error) {
          toast(errorMessage(error), false);
        } finally {
          payoutBtn.disabled = false;
        }
      });
    }
  }

  /** Inicializace (volá app.js po přihlášení superadmina). */
  function init(options) {
    opts = options || {};
    bind();
  }

  global.QrDoucneni = {
    /* čisté funkce */
    PAYMENT_FIELDS: PAYMENT_FIELDS,
    PAYOUT_FIELDS: PAYOUT_FIELDS,
    norm: norm,
    amountValue: amountValue,
    dateValue: dateValue,
    methodLabel: methodLabel,
    headerKey: headerKey,
    mapHeaders: mapHeaders,
    rowsFromParsed: rowsFromParsed,
    validateRows: validateRows,
    csvEscape: csvEscape,
    csvFromColumns: csvFromColumns,
    templateCsv: templateCsv,
    paymentsSummary: paymentsSummary,
    matchText: matchText,
    money: money,
    dateText: dateText,
    today: today,
    /* stav a API */
    getState: function () { return state; },
    init: init,
    load: load,
    addPayment: addPayment,
    removePayment: removePayment,
    previewImport: previewImport,
    runImport: runImport,
    setDocument: setDocument,
    exportStatement: exportStatement,
    previewPayouts: previewPayouts,
    runPayoutImport: runPayoutImport
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrDoucneni;
}







