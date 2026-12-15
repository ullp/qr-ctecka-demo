/* QR-Čtečka – doklad o vyúčtování provizí (FR-56, 12.4)
   ---------------------------------------------------------------------------
   Podklady dodává server (RPC `partner_statements_list`, migrace 0048); tady se
   z nich staví PDF doklad. Rozvržení i texty jsou v čistých funkcích
   (`metaRows`, `itemRows`, `totalText`), které se testují v Node
   (tests/unit/vyuctovani.test.js). PDF kreslí pdf-lib z CDN – stejný princip
   jako protokol (app/lib/protokol.js), aplikace tak zůstává bez build kroku.

   Poznámka k diakritice: standardní fonty PDF (Helvetica) umí jen znaky
   WinAnsi, proto se text transliteruje funkcí `ascii`. */
'use strict';

(function (global) {
  var MM_TO_PT = 72 / 25.4;
  var PDF_LIB_CDN = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';

  /* Transliterace pro standardní PDF fonty (WinAnsi). */
  var MAP = {
    'á': 'a', 'ä': 'a', 'à': 'a', 'â': 'a', 'č': 'c', 'ć': 'c', 'ď': 'd',
    'é': 'e', 'ě': 'e', 'è': 'e', 'ê': 'e', 'í': 'i', 'ï': 'i', 'ľ': 'l', 'ĺ': 'l',
    'ň': 'n', 'ń': 'n', 'ó': 'o', 'ö': 'o', 'ô': 'o', 'ř': 'r', 'ŕ': 'r',
    'š': 's', 'ś': 's', 'ť': 't', 'ú': 'u', 'ů': 'u', 'ü': 'u', 'ý': 'y',
    'ž': 'z', 'ź': 'z',
    'Á': 'A', 'Ä': 'A', 'Č': 'C', 'Ď': 'D', 'É': 'E', 'Ě': 'E', 'Í': 'I',
    'Ň': 'N', 'Ó': 'O', 'Ö': 'O', 'Ř': 'R', 'Š': 'S', 'Ť': 'T', 'Ú': 'U',
    'Ů': 'U', 'Ý': 'Y', 'Ž': 'Z',
    '„': '"', '“': '"', '”': '"', '‚': ',', '‘': "'", '’': "'",
    '–': '-', '—': '-', '…': '...', '×': 'x', '·': '*', '°': ' st.', '§': 'par.',
    'Kč': 'Kc'
  };

  function ascii(value) {
    return String(value == null ? '' : value)
      .replace(/[^\u0000-\u007F]/g, function (ch) { return MAP[ch] || '?'; });
  }

  function mm(value) { return value * MM_TO_PT; }

  function money(value, currency) {
    var number = Number(value || 0);
    var parts = number.toFixed(2).split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return parts.join(',') + ' ' + (currency || 'CZK');
  }

  function percent(rate) {
    var value = Math.round(Number(rate || 0) * 10000) / 100;
    return String(value).replace('.', ',') + ' %';
  }

  function dateText(value) {
    if (!value) return '-';
    var parts = String(value).slice(0, 10).split('-');
    if (parts.length !== 3) return String(value);
    return Number(parts[2]) + '. ' + Number(parts[1]) + '. ' + parts[0];
  }

  function periodText(from, to) {
    return dateText(from) + ' - ' + dateText(to);
  }

  function statusLabel(status) {
    var map = {
      draft: 'Pripraveno k vydani',
      issued: 'Vydano',
      paid: 'Uhrazeno',
      cancelled: 'Zruseno'
    };
    return map[status] || status || '-';
  }

  /** Hlavička dokladu (kdo, co, kdy). */
  function metaRows(statement) {
    var st = statement || {};
    return [
      ['Doklad', st.number || '(koncept)'],
      ['Partner', st.partner || '-'],
      ['ICO', st.partner_ico || '-'],
      ['Adresa', st.partner_address || '-'],
      ['Obdobi', periodText(st.period_from, st.period_to)],
      ['Stav', statusLabel(st.status)],
      ['Vydano', st.issued_at ? dateText(st.issued_at) : '-'],
      ['Uhrazeno', st.paid_at ? dateText(st.paid_at) : '-']
    ];
  }

  /** Položky dokladu pro tabulku. */
  function itemRows(statement) {
    var st = statement || {};
    var currency = st.currency || 'CZK';

    return (st.items || []).map(function (item) {
      return [
        item.client || '-',
        periodText(item.period_start, item.period_end),
        money(item.base_amount, currency),
        percent(item.rate),
        money(item.amount, currency)
      ];
    });
  }

  /** Souhrn dokladu (počet položek a celkem). */
  function totalText(statement) {
    var st = statement || {};
    return {
      count: (st.items || []).length,
      total: money(st.total, st.currency),
      note: st.note || ''
    };
  }

  /** Název souboru dokladu (bez diakritiky). */
  function fileName(statement) {
    var st = statement || {};
    var base = st.number ? String(st.number) : 'koncept';
    return 'vyuctovani-' + base.replace(/[^A-Za-z0-9._-]/g, '-') + '.pdf';
  }

  function loadPdfLib() {
    return new Promise(function (resolve, reject) {
      if (global.PDFLib) return resolve(global.PDFLib);

      var script = document.createElement('script');
      script.src = PDF_LIB_CDN;
      script.onload = function () {
        if (global.PDFLib) resolve(global.PDFLib);
        else reject(new Error('Knihovna se nenačetla: ' + PDF_LIB_CDN));
      };
      script.onerror = function () {
        reject(new Error('Nepodařilo se načíst knihovnu z CDN: ' + PDF_LIB_CDN));
      };
      document.head.appendChild(script);
    });
  }

  /* ------------------------------ PDF (pdf-lib) ---------------------------- */

  var PAGE_W = 210, PAGE_H = 297, MARGIN = 15;
  var ROW_H = 6.2, ROWS_FIRST = 30, ROWS_NEXT = 42;

  var COLUMNS = [
    { key: 'client', label: 'Klient', x: 15, w: 58 },
    { key: 'period', label: 'Obdobi', x: 73, w: 42 },
    { key: 'base', label: 'Zaklad', x: 115, w: 26 },
    { key: 'rate', label: 'Sazba', x: 141, w: 18 },
    { key: 'amount', label: 'Provize', x: 159, w: 36 }
  ];

  function fitText(text, font, size, maxWidthPt) {
    var value = String(text == null ? '' : text);
    if (!value) return '';
    if (font.widthOfTextAtSize(value, size) <= maxWidthPt) return value;

    var trimmed = value;
    while (trimmed.length > 1 && font.widthOfTextAtSize(trimmed + '...', size) > maxWidthPt) {
      trimmed = trimmed.slice(0, -1);
    }
    return trimmed + '...';
  }

  /**
   * PDF dokladu o vyúčtování provizí (FR-56, 12.4): hlavička, údaje partnera,
   * tabulka položek (s opakovanou hlavičkou na dalších stranách), součet
   * a poznámka. Vrací Uint8Array.
   */
  async function buildStatementPdf(statement) {
    await loadPdfLib();

    var PDFLib = global.PDFLib;
    var doc = await PDFLib.PDFDocument.create();
    var font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    var bold = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);

    var st = statement || {};
    var currency = st.currency || 'CZK';
    var items = itemRows(st);

    var pages = [];
    var page = null;
    var y = 0;

    function newPage() {
      page = doc.addPage([mm(PAGE_W), mm(PAGE_H)]);
      pages.push(page);
      y = PAGE_H - MARGIN;
      return page;
    }

    function text(value, x, yPos, size, useBold, maxWidth) {
      var content = fitText(ascii(value), useBold ? bold : font, size || 9,
        mm(maxWidth || (PAGE_W - MARGIN - x)));
      page.drawText(content, {
        x: mm(x), y: mm(yPos), size: size || 9, font: useBold ? bold : font,
        color: PDFLib.rgb(0.1, 0.12, 0.16)
      });
    }

    function line(yPos) {
      page.drawLine({
        start: { x: mm(MARGIN), y: mm(yPos) },
        end: { x: mm(PAGE_W - MARGIN), y: mm(yPos) },
        thickness: 0.5, color: PDFLib.rgb(0.75, 0.79, 0.85)
      });
    }

    function header() {
      text('Vyuctovani provizi', MARGIN, y, 16, true);
      y -= 7;
      text('Partnersky program Inventura online (15 % z prvniho roku za klienta)', MARGIN, y, 9, false);
      y -= 4;
      line(y);
      y -= 7;
    }

    function tableHeader() {
      COLUMNS.forEach(function (col) {
        text(col.label, col.x, y, 8.5, true, col.w);
      });
      y -= 2;
      line(y);
      y -= 5.5;
    }

    /* --- strana 1: hlavička a údaje --- */
    newPage();
    header();

    metaRows(st).forEach(function (row) {
      text(row[0], MARGIN, y, 9, false, 30);
      text(row[1], MARGIN + 32, y, 9, false, 100);
      y -= 5.4;
    });

    y -= 4;
    tableHeader();

    /* --- položky --- */
    var rowsOnPage = 0;
    var limit = ROWS_FIRST;

    items.forEach(function (row) {
      if (rowsOnPage >= limit) {
        newPage();
        text('Vyuctovani provizi (pokracovani)', MARGIN, y, 11, true);
        y -= 8;
        tableHeader();
        rowsOnPage = 0;
        limit = ROWS_NEXT;
      }

      COLUMNS.forEach(function (col, index) {
        text(row[index], col.x, y, 8.5, false, col.w);
      });

      y -= ROW_H;
      rowsOnPage += 1;
    });

    /* --- součet a poznámka --- */
    y -= 2;
    line(y);
    y -= 7;

    var total = totalText(st);
    text('Polozek: ' + total.count, MARGIN, y, 9, false, 60);
    text('Celkem k uhrade: ' + total.total, MARGIN + 60, y, 11, true, 90);
    y -= 8;

    if (total.note) {
      text('Poznamka: ' + total.note, MARGIN, y, 8.5, false, PAGE_W - 2 * MARGIN);
      y -= 6;
    }

    text('Doklad vygenerovala aplikace Inventura online. Provize se uctuje na zaklade partnerske smlouvy (12.4).',
      MARGIN, MARGIN - 6 > 0 ? MARGIN - 6 : 10, 7.5, false, PAGE_W - 2 * MARGIN);

    doc.setTitle(ascii('Vyuctovani provizi ' + (st.number || '')));
    doc.setProducer('Inventura online');

    return doc.save();
  }

  /** Stáhne doklad v PDF (FR-56). */
  async function download(statement) {
    var bytes = await buildStatementPdf(statement);
    var blob = new Blob([bytes], { type: 'application/pdf' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');

    link.href = url;
    link.download = fileName(statement);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    return { file: fileName(statement), pages: null, bytes: bytes.length };
  }

  global.QrVyuctovani = {
    /* čisté funkce */
    ascii: ascii,
    money: money,
    percent: percent,
    dateText: dateText,
    periodText: periodText,
    statusLabel: statusLabel,
    metaRows: metaRows,
    itemRows: itemRows,
    totalText: totalText,
    fileName: fileName,
    columns: COLUMNS,
    /* PDF */
    buildStatementPdf: buildStatementPdf,
    download: download,
    mm: mm,
    fitText: fitText
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrVyuctovani;
}

