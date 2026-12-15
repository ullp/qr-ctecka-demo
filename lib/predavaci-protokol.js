/* QR-Čtečka – předávací protokol k zápůjčce v PDF (Správa majetku, krok 6.2)
   ---------------------------------------------------------------------------
   Podklady dodává RPC `loan_detail` (migrace 0064). Obsah skládá čistá funkce
   `sections` (testy: tests/unit/zapujcky.test.js), PDF kreslí pdf-lib
   s písmem z app/lib/pdffont.js. */
'use strict';

(function (global) {
  var PDF_LIB_CDN = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
  var CONDITION = { 1: 'dobrý', 2: 'poškozený', 3: 'nefunkční' };
  var MM = 72 / 25.4;

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function dateTime(value) {
    var d = new Date(value);
    if (!value || isNaN(d.getTime())) return '—';
    return d.getDate() + '. ' + (d.getMonth() + 1) + '. ' + d.getFullYear() + ' ' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /* Datum bez času („2026-12-31“) se nesmí převádět přes časové pásmo. */
  function dateOnly(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || '');
    return m ? Number(m[3]) + '. ' + Number(m[2]) + '. ' + m[1] : 'bez termínu';
  }

  /** Obsah protokolu: oddíly s řádky [popisek, hodnota]. */
  function sections(detail) {
    var d = detail || {};
    var l = d.loan || {};
    var a = d.asset || {};
    var h = d.holder || {};
    var c = d.company || {};
    var contact = [h.email, h.phone].filter(Boolean).join(', ');

    var out = [
      { title: 'Předávající', rows: [['Firma', c.name || '—'], ['IČO', c.ico || '—'],
        ['Vydal', l.issued_by_name || '—']] },
      { title: 'Přebírající', rows: [['Jméno', h.name || '—'], ['Osobní číslo', h.personal_no || '—'],
        ['Kontakt', contact || '—']] },
      { title: 'Majetek', rows: [['Kód', a.code || '—'], ['Název', a.name || '—'],
        ['Sériové číslo', a.serial_number || '—']] },
      { title: 'Výdej', rows: [['Vydáno', dateTime(l.issued_at)], ['Vrátit do', dateOnly(l.due_on)],
        ['Stav při výdeji', CONDITION[l.issue_condition] || '—'], ['Poznámka', l.issue_note || '—']] }
    ];
    if (l.returned_at) {
      out.push({ title: 'Vrácení', rows: [['Vráceno', dateTime(l.returned_at)],
        ['Převzal zpět', l.returned_by_name || '—'],
        ['Stav při vrácení', CONDITION[l.return_condition] || '—'], ['Poznámka', l.return_note || '—']] });
    }
    return out;
  }

  /** Zalomení textu na řádky podle šířky (width = funkce text → šířka). */
  function wrap(text, width, max) {
    var lines = [];
    var line = '';
    String(text).split(' ').forEach(function (word) {
      while (width(word) > max && word.length > 1) {
        var cut = word.length - 1;
        while (cut > 1 && width(word.slice(0, cut)) > max) cut--;
        if (line) { lines.push(line); line = ''; }
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      var next = line ? line + ' ' + word : word;
      if (line && width(next) > max) { lines.push(line); line = word; } else { line = next; }
    });
    lines.push(line);
    return lines;
  }

  function loadPdfLib() {
    return new Promise(function (resolve, reject) {
      if (global.PDFLib) return resolve();
      var script = document.createElement('script');
      script.src = PDF_LIB_CDN;
      script.onload = function () { resolve(); };
      script.onerror = function () { reject(new Error('Nepodařilo se načíst knihovnu pro PDF.')); };
      document.head.appendChild(script);
    });
  }

  async function build(detail) {
    await loadPdfLib();
    var pdf = global.PDFLib;
    var doc = await pdf.PDFDocument.create();
    var fonts = await global.QrPdfFont.embed(doc, pdf, global.QrProtokol.ascii);
    var t = fonts.t;
    var gray = pdf.rgb(0.42, 0.45, 0.5);
    var page, y;

    function newPage() { page = doc.addPage([210 * MM, 297 * MM]); y = 22; }
    function text(value, x, size, bold, color, top) {
      page.drawText(t(value), { x: x * MM, y: (297 - (top || y)) * MM, size: size,
        font: bold ? fonts.bold : fonts.font, color: color || pdf.rgb(0, 0, 0) });
    }

    newPage();
    text('Předávací protokol', 20, 18, true);
    y += 7;
    text('Vytvořeno ' + dateTime(detail.generated_at) + ' v aplikaci Inventura online', 20, 8, false, gray);
    y += 12;

    sections(detail).forEach(function (section) {
      if (y > 250) newPage();
      text(section.title, 20, 11, true);
      y += 6.5;
      section.rows.forEach(function (row) {
        var lines = wrap(t(row[1]), function (s) { return fonts.font.widthOfTextAtSize(s, 9.5); }, 125 * MM);
        lines.forEach(function (line, i) {
          if (y > 280) newPage();
          if (i === 0) text(row[0], 20, 9.5, false, gray);
          text(line, 62, 9.5);
          y += 5.5;
        });
      });
      y += 4;
    });

    /* Podpisy: výdej vždy, vrácení jen u vrácené zápůjčky. Bez elektronického
       podpisu zůstane linka k podepsání na papíře. */
    var signs = detail.signatures || {};
    var blocks = [['issue', 'Převzal(a): ' + ((detail.holder || {}).name || '')]];
    if ((detail.loan || {}).returned_at) blocks.push(['return', 'Vrátil(a): ' + ((detail.holder || {}).name || '')]);
    if (y > 235) newPage();
    var base = y + 30;
    for (var i = 0; i < blocks.length; i++) {
      var x = 20 + i * 90;
      if (signs[blocks[i][0]]) {
        var img = await doc.embedPng(signs[blocks[i][0]]);
        page.drawImage(img, { x: x * MM, y: (297 - base + 1) * MM, width: 75 * MM, height: 25 * MM });
      }
      page.drawRectangle({ x: x * MM, y: (297 - base) * MM, width: 80 * MM, height: 0.5, color: pdf.rgb(0, 0, 0) });
      wrap(t(blocks[i][1]), function (s) { return fonts.font.widthOfTextAtSize(s, 8.5); }, 80 * MM)
        .slice(0, 2).forEach(function (line, n) { text(line, x, 8.5, false, null, base + 5 + n * 4.5); });
    }

    doc.setTitle('Předávací protokol ' + ((detail.asset || {}).code || ''));
    doc.setProducer('Inventura online');
    return doc.save();
  }

  global.QrPredavaciProtokol = { sections: sections, wrap: wrap, build: build, dateTime: dateTime, dateOnly: dateOnly };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrPredavaciProtokol;
}
