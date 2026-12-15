/* QR-Čtečka – protokol o inventuře (FR-47)
   ---------------------------------------------------------------------------
   Podklady dodává server (RPC `inventory_protocol`, migrace 0028); tady se
   z nich staví PDF. Rozvržení i texty jsou v čistých funkcích (`metaRows`,
   `summaryRows`, `itemRows`, `paginate`), které se testují v Node
   (tests/unit/protokol.test.js). PDF kreslí pdf-lib z CDN – stejný princip
   jako štítky (app/lib/printing.js), aplikace tak zůstává bez build kroku.

   Diakritika: písmo vkládá app/lib/pdffont.js. Jen když se nenačte, převede
   se text funkcí `ascii` (Helvetica umí jen znaky WinAnsi). Generátor štítků
   zatím diakritiku nemá. */
'use strict';

(function (global) {
  var MM_TO_PT = 72 / 25.4;

  var PDF_LIB_CDN = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';

  var STATE_LABEL = {
    found: 'Nalezeno',
    not_found: 'Nenalezeno',
    moved: 'Přemístěno',
    surplus: 'Přebytek',
    pending: 'Nevyhodnoceno'
  };

  var TECH_LABEL = { '1': '1 – dobrý', '2': '2 – poškozený', '3': '3 – nefunkční' };

  var STATUS_LABEL = {
    draft: 'Připravuje se',
    qr_generated: 'QR kódy vytvořeny',
    grouped: 'Skupiny vytvořeny',
    in_progress: 'Probíhá',
    submitted: 'Odesláno ke schválení',
    approved: 'Schváleno',
    rejected: 'Vráceno k doplnění',
    archived: 'Archivováno'
  };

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
    '–': '-', '—': '-', '…': '...', '×': 'x', '·': '*', '°': ' st.', '§': 'par.'
  };

  function ascii(value) {
    return String(value == null ? '' : value)
      .replace(/[^\u0000-\u007F]/g, function (ch) { return MAP[ch] || '?'; });
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function formatDateTime(value) {
    if (!value) return '-';
    var d = (value instanceof Date) ? value : new Date(value);
    if (isNaN(d.getTime())) return '-';
    return d.getDate() + '. ' + (d.getMonth() + 1) + '. ' + d.getFullYear() +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function stateLabel(state) { return STATE_LABEL[state] || state || '-'; }
  function techLabel(value) {
    return TECH_LABEL[String(value == null ? '' : value)] || '-';
  }
  function statusLabel(status) { return STATUS_LABEL[status] || status || '-'; }

  /* ------------------------ obsah protokolu (FR-47) ------------------------ */

  /** Kdo, co a kdy – hlavička protokolu (FR-47: kdo provedl a kdo schválil, časy). */
  function metaRows(protocol) {
    var inv = (protocol && protocol.inventory) || {};
    var c = (protocol && protocol.company) || {};

    return [
      { label: 'Firma', value: c.name || '-' },
      { label: 'IČO', value: c.ico ? String(c.ico) : '-' },
      { label: 'Inventura', value: inv.name || '-' },
      { label: 'Stav inventury', value: statusLabel(inv.status) },
      { label: 'Zahájeno', value: formatDateTime(inv.started_at) },
      { label: 'Odesláno ke schválení', value: formatDateTime(inv.submitted_at) },
      { label: 'Provedl (odeslal)', value: inv.submitted_by_name || '-' },
      { label: 'Schváleno', value: formatDateTime(inv.approved_at) },
      { label: 'Schválil', value: inv.approved_by_name || '-' },
      { label: 'Poznámka k vrácení', value: inv.reject_note || '-' },
      { label: 'Protokol vytvořen', value: formatDateTime(protocol && protocol.generated_at) }
    ];
  }

  /** Souhrn výsledku inventury (FR-43, FR-47). */
  function summaryRows(protocol) {
    var s = (protocol && protocol.summary) || {};
    var n = function (key) { return Number(s[key] || 0); };

    return [
      { label: 'Celkem kusů', value: String(n('total')) },
      { label: 'Nalezeno', value: String(n('found')) },
      { label: 'Nenalezeno', value: String(n('not_found')) },
      { label: 'Přemístěno', value: String(n('moved')) },
      { label: 'Přebytek', value: String(n('surplus')) },
      { label: 'Nevyhodnoceno', value: String(n('pending')) },
      { label: 'Vyhodnoceno', value: n('percent') + ' %' },
      { label: 'Individuálně ověřené kusy', value: n('individual_done') + ' / ' + n('individual') },
      { label: 'Ověřeno hromadně (skupinou)', value: String(n('group_verified')) }
    ];
  }

  /** Řádky tabulky kusů – včetně způsobu ověření (FR-73). */
  function itemRows(protocol) {
    var items = (protocol && protocol.items) || [];

    return items.map(function (item) {
      return {
        code: item.code || '-',
        name: item.name || '',
        location: item.location || '',
        state: stateLabel(item.inv_state),
        tech: techLabel(item.tech_state),
        verification: item.verification || '',
        note: item.note || ''
      };
    });
  }

  /** Všechny kusy mají vyhodnocený stav? (FR-42, FR-47) */
  function isComplete(protocol) {
    var s = (protocol && protocol.summary) || {};
    return Number(s.pending || 0) === 0 && Number(s.total || 0) > 0;
  }

  /** Kolik stran si vyžádá tabulka kusů (testovatelná aritmetika stránkování). */
  function paginate(count, rowsFirst, rowsNext) {
    if (count <= 0) return 1;
    if (count <= rowsFirst) return 1;
    return 1 + Math.ceil((count - rowsFirst) / rowsNext);
  }

  function mm(value) { return value * MM_TO_PT; }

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

  /* ------------------------------ PDF (pdf-lib) ---------------------------- */

  var PAGE_W = 210, PAGE_H = 297, MARGIN = 15;
  var ROW_H = 5.4, ROWS_FIRST = 33, ROWS_NEXT = 46;
  var META_X = 15, META_VAL_X = 56, SUMMARY_X = 110, SUMMARY_VAL_X = 168;

  var COLUMNS = [
    { key: 'code', label: 'Kód', x: 15, w: 22 },
    { key: 'name', label: 'Název', x: 37, w: 40 },
    { key: 'location', label: 'Umístění', x: 77, w: 25 },
    { key: 'state', label: 'Stav', x: 102, w: 19 },
    { key: 'tech', label: 'Tech.', x: 121, w: 20 },
    { key: 'verification', label: 'Ověření', x: 141, w: 24 },
    { key: 'note', label: 'Poznámka', x: 165, w: 30 }
  ];

  /**
   * PDF protokolu o inventuře (FR-47): souhrn, seznam kusů se stavem
   * a způsobem ověření, kdo provedl a kdo schválil, časy, podpisový blok.
   */
  async function buildProtocolPdf(protocol, options) {
    await loadPdfLib();

    var pdf = global.PDFLib;
    var doc = await pdf.PDFDocument.create();
    var fonts = await global.QrPdfFont.embed(doc, pdf, ascii);
    var font = fonts.font;
    var bold = fonts.bold;
    var black = pdf.rgb(0, 0, 0);
    var gray = pdf.rgb(0.45, 0.45, 0.5);
    var line = pdf.rgb(0.8, 0.8, 0.8);

    var meta = metaRows(protocol);
    var summary = summaryRows(protocol);
    var rows = itemRows(protocol);
    var company = (protocol && protocol.company) || {};
    var inv = (protocol && protocol.inventory) || {};

    var page = null;
    var top = 0;
    var pageNo = 0;
    var used = 0;

    function text(value, x, topMm, size, usedFont, color) {
      page.drawText(fonts.t(value), {
        x: mm(x), y: mm(PAGE_H - topMm), size: size,
        font: usedFont || font, color: color || black
      });
    }

    function fit(value, x, topMm, size, usedFont, widthMm, color) {
      text(fitText(fonts.t(value), usedFont || font, size, mm(widthMm)),
        x, topMm, size, usedFont, color);
    }

    function drawTableHeader(atTop) {
      COLUMNS.forEach(function (col) { text(col.label, col.x, atTop, 7.5, bold); });
      page.drawRectangle({
        x: mm(MARGIN), y: mm(PAGE_H - atTop - 1.4),
        width: mm(PAGE_W - 2 * MARGIN), height: 0.3, color: line
      });
    }

    function newPage(withTableHeader) {
      page = doc.addPage([mm(PAGE_W), mm(PAGE_H)]);
      pageNo++;
      used = 0;

      text('Inventura online – protokol o inventuře', MARGIN, 9, 7, font, gray);
      text('strana ' + pageNo, PAGE_W - MARGIN - 18, 9, 7, font, gray);

      if (withTableHeader) {
        drawTableHeader(20);
        top = 25;
      }
      return page;
    }

    /* ---- strana 1: hlavička, kdo/co/kdy a souhrn (FR-47) ---- */
    newPage(false);

    text('Protokol o inventuře', MARGIN, 20, 15, bold);
    text('Dokument vytvořil systém Inventura online', MARGIN, 26.5, 7.5, font, gray);

    var y0 = 34;
    meta.forEach(function (row, i) {
      var y = y0 + i * 4.6;
      text(row.label, META_X, y, 7.5, bold);
      fit(row.value, META_VAL_X, y, 7.5, font, 51);
    });
    summary.forEach(function (row, i) {
      var y = y0 + i * 4.6;
      text(row.label, SUMMARY_X, y, 7.5, bold);
      text(row.value, SUMMARY_VAL_X, y, 7.5, font);
    });

    top = y0 + Math.max(meta.length, summary.length) * 4.6 + 5;
    drawTableHeader(top);
    top += 5;

    /* ---- tabulka kusů; hlavička se na dalších stranách opakuje ---- */
    rows.forEach(function (row) {
      if (used >= ((pageNo === 1) ? ROWS_FIRST : ROWS_NEXT)) newPage(true);

      COLUMNS.forEach(function (col) { fit(row[col.key], col.x, top, 7, font, col.w - 1.5); });
      page.drawRectangle({
        x: mm(MARGIN), y: mm(PAGE_H - top - 1.2),
        width: mm(PAGE_W - 2 * MARGIN), height: 0.15, color: line
      });

      top += ROW_H;
      used++;
    });

    if (!rows.length) {
      text('Inventura neobsahuje žádné kusy.', MARGIN, top, 8, font, gray);
      top += 6;
    }

    /* ---- podpisový blok: kdo provedl, kdo schválil (FR-47) ---- */
    if (top > PAGE_H - 45) newPage(true);

    var signY = Math.max(top + 12, PAGE_H - 34);
    var rightX = PAGE_W - MARGIN - 80;

    page.drawRectangle({
      x: mm(MARGIN), y: mm(PAGE_H - signY + 2), width: mm(80), height: 0.3, color: black
    });
    text('Provedl: ' + (inv.submitted_by_name || '.....................'),
      MARGIN, signY + 5, 8, font);
    text('Odesláno: ' + formatDateTime(inv.submitted_at), MARGIN, signY + 9.5, 7.5, font, gray);

    page.drawRectangle({
      x: mm(rightX), y: mm(PAGE_H - signY + 2), width: mm(80), height: 0.3, color: black
    });
    text('Schválil: ' + (inv.approved_by_name || '.....................'),
      rightX, signY + 5, 8, font);
    text('Schváleno: ' + formatDateTime(inv.approved_at), rightX, signY + 9.5, 7.5, font, gray);

    doc.setTitle('Protokol o inventuře – ' + (company.name || ''));
    doc.setProducer('Inventura online');
    return doc.save();
  }

  function downloadPdf(bytes, filename) {
    var blob = new Blob([bytes], { type: 'application/pdf' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');

    link.href = url;
    link.download = filename || 'protokol.pdf';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  global.QrProtokol = {
    metaRows: metaRows,
    summaryRows: summaryRows,
    itemRows: itemRows,
    columns: COLUMNS,
    rowsFirst: ROWS_FIRST,
    rowsNext: ROWS_NEXT,
    buildProtocolPdf: buildProtocolPdf,
    downloadPdf: downloadPdf,
    ascii: ascii,
    formatDateTime: formatDateTime,
    stateLabel: stateLabel,
    techLabel: techLabel,
    statusLabel: statusLabel,
    isComplete: isComplete,
    paginate: paginate,
    mm: mm,
    fitText: fitText
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrProtokol;
}
