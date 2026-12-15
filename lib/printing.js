/* QR-Čtečka – generátor PDF štítků na A4 archy (FR-21, FR-25)
   ---------------------------------------------------------------------------
   PDF je primární výstup (kapitola 11.6): přesná geometrie v mm nezávislá na
   nastavení prohlížeče a tiskárny. QR se kreslí jako **vektorové čtverečky**
   (ostré v tisku), nikdy ne jako obrázek. Rozvržení počítá app/lib/labels.js.

   Knihovny se načítají z CDN až při prvním použití (stejný princip jako
   Supabase SDK) – aplikace tak zůstává bez build kroku. */
'use strict';

(function (global) {
  var MM_TO_PT = 72 / 25.4; /* 1 mm = 2,8346 pt */

  var PDF_LIB_CDN = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
  var QR_LIB_CDN = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';

  function mm(value) {
    return value * MM_TO_PT;
  }

  function loadScript(src, ready) {
    return new Promise(function (resolve, reject) {
      if (ready()) return resolve();

      var script = document.createElement('script');
      script.src = src;
      script.onload = function () {
        if (ready()) resolve();
        else reject(new Error('Knihovna se nenačetla: ' + src));
      };
      script.onerror = function () {
        reject(new Error('Nepodařilo se načíst knihovnu z CDN: ' + src));
      };
      document.head.appendChild(script);
    });
  }

  function loadPdfLib() {
    return loadScript(PDF_LIB_CDN, function () { return !!global.PDFLib; });
  }

  function loadQrLib() {
    return loadScript(QR_LIB_CDN, function () { return typeof global.qrcode === 'function'; });
  }

  /**
   * QR matice (true = tmavý modul). Korekce chyb M, u malých štítků Q
   * (kapitola 11.6 – QR 25 × 25 mm a menší).
   */
  function qrMatrix(text, level) {
    var qr = global.qrcode(0, level || 'M');
    qr.addData(String(text == null ? '' : text));
    qr.make();

    var count = qr.getModuleCount();
    var matrix = [];
    var row;
    var col;

    for (row = 0; row < count; row++) {
      var line = [];
      for (col = 0; col < count; col++) line.push(qr.isDark(row, col));
      matrix.push(line);
    }
    return matrix;
  }

  /**
   * Vykreslí QR do stránky. `sizeMm` je vnější rozměr včetně quiet zone
   * (4 moduly na každé straně, kapitola 11.6), tmavé moduly jsou čtverečky.
   */
  function drawQr(page, matrix, xMm, yMm, sizeMm, sheetHeightMm) {
    var count = matrix.length;
    var modules = count + 8; /* 4 moduly quiet zone na každé straně */
    var module = sizeMm / modules;
    var row;
    var col;

    for (row = 0; row < count; row++) {
      for (col = 0; col < count; col++) {
        if (!matrix[row][col]) continue;

        page.drawRectangle({
          x: mm(xMm + (col + 4) * module),
          y: mm(sheetHeightMm - (yMm + (row + 4) * module) - module),
          width: mm(module),
          height: mm(module),
          color: global.PDFLib.rgb(0, 0, 0)
        });
      }
    }
  }

  /** Zkrátí text tak, aby se vešel do šířky (jinak by přetekl mimo štítek). */
  /* Standardní PDF fonty (WinAnsi) neumí českou diakritiku – text před
     vykreslením převedeme na bezpečnou ASCII podobu. Bez toho pdf-lib
     vyhazuje chybu („WinAnsi cannot encode") a kalibrační arch ani štítky
     se nevygenerují (upravaFaziCline.md – „opravit kalibrační arch"). */
  var ASCII_MAP = {
    'á': 'a', 'ä': 'a', 'à': 'a', 'â': 'a', 'č': 'c', 'ć': 'c', 'ď': 'd',
    'é': 'e', 'ě': 'e', 'è': 'e', 'ê': 'e', 'í': 'i', 'ì': 'i', 'ľ': 'l',
    'ĺ': 'l', 'ň': 'n', 'ń': 'n', 'ó': 'o', 'ô': 'o', 'ö': 'o', 'ř': 'r',
    'ŕ': 'r', 'š': 's', 'ś': 's', 'ť': 't', 'ú': 'u', 'ů': 'u', 'ü': 'u',
    'ý': 'y', 'ž': 'z', 'ź': 'z', 'ż': 'z',
    'Á': 'A', 'Ä': 'A', 'Č': 'C', 'Ď': 'D', 'É': 'E', 'Ě': 'E', 'Í': 'I',
    'Ľ': 'L', 'Ň': 'N', 'Ó': 'O', 'Ö': 'O', 'Ř': 'R', 'Š': 'S', 'Ť': 'T',
    'Ú': 'U', 'Ů': 'U', 'Ü': 'U', 'Ý': 'Y', 'Ž': 'Z',
    '…': '...', '•': '-', '·': '-', '×': 'x', '–': '-', '—': '-', '„': '"',
    '“': '"', '”': '"', '’': "'", '‘': "'", '°': ' deg', '€': 'EUR'
  };

  function ascii(text) {
    return String(text == null ? '' : text).replace(/[^\x20-\x7E]/g, function (ch) {
      return Object.prototype.hasOwnProperty.call(ASCII_MAP, ch) ? ASCII_MAP[ch] : '?';
    });
  }

  function fitText(text, font, size, maxWidthPt) {
    var value = ascii(text);
    if (!value) return '';
    if (font.widthOfTextAtSize(value, size) <= maxWidthPt) return value;

    var trimmed = value;
    while (trimmed.length > 1 && font.widthOfTextAtSize(trimmed + '...', size) > maxWidthPt) {
      trimmed = trimmed.slice(0, -1);
    }
    return trimmed + '...';
  }

  /** QR jako <canvas> pro náhled v HTML (šířka v pixelech). */
  function qrCanvas(matrix, pixels) {
    var canvas = document.createElement('canvas');
    var count = matrix.length + 8; /* včetně quiet zone, stejně jako v PDF */
    var module = Math.max(1, Math.floor((pixels || 140) / count));
    var ctx;

    canvas.width = module * count;
    canvas.height = module * count;
    ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';

    for (var row = 0; row < matrix.length; row++) {
      for (var col = 0; col < matrix.length; col++) {
        if (!matrix[row][col]) continue;
        ctx.fillRect((col + 4) * module, (row + 4) * module, module, module);
      }
    }

    return canvas;
  }

  /** Stáhne PDF v prohlížeči. */
  function downloadPdf(bytes, filename) {
    var blob = new Blob([bytes], { type: 'application/pdf' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');

    link.href = url;
    link.download = filename || 'stitky.pdf';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  /**
   * Sestaví PDF s archy štítků (FR-20, FR-21).
   *   options.template  šablona z `label_templates`
   *   options.labels    [{ variant, code, title, subtitle, qr }]
   *   options.qrMm      velikost QR v mm (výchozí z šablony)
   *   options.title     titulek dokumentu (metadata)
   * Vrací Uint8Array s PDF.
   */
  async function buildLabelsPdf(options) {
    var opts = options || {};
    var labelsLib = global.QrLabels;

    await loadPdfLib();
    await loadQrLib();

    var pdf = global.PDFLib;
    var template = labelsLib.normalizeTemplate(opts.template);
    var items = opts.labels || [];
    var qrMm = Number(opts.qrMm) > 0 ? Number(opts.qrMm) : template.qr_mm;
    var qrLevel = qrMm < 25 ? 'Q' : 'M'; /* u malých štítků vyšší korekce (kap. 11.6) */

    var doc = await pdf.PDFDocument.create();
    var font = await doc.embedFont(pdf.StandardFonts.Helvetica);
    var bold = await doc.embedFont(pdf.StandardFonts.HelveticaBold);
    var sheetW = mm(template.sheet_w_mm);
    var sheetH = mm(template.sheet_h_mm);
    var cells = labelsLib.layout(template, items.length);
    var pages = [];

    function pageFor(pageNo) {
      while (pages.length <= pageNo) pages.push(doc.addPage([sheetW, sheetH]));
      return pages[pageNo];
    }

    /* prázdný dokument musí mít aspoň jednu stránku */
    if (!items.length) pageFor(0);

    items.forEach(function (label, index) {
      var cell = cells[index];
      if (!cell) return;

      var page = pageFor(cell.page);
      var pad = Math.max(1.5, Math.min(3, cell.h / 8));
      var qrSize = Math.min(qrMm, cell.h - 2 * pad);
      var textLeft = cell.x + pad + qrSize + pad;
      var maxWidth = mm(cell.x + cell.w - pad - textLeft);
      var cursor = cell.y + pad;

      /* rámeček štítku – pomáhá při kontrole a střihu na předřez */
      page.drawRectangle({
        x: mm(cell.x),
        y: mm(template.sheet_h_mm - cell.y - cell.h),
        width: mm(cell.w),
        height: mm(cell.h),
        borderColor: pdf.rgb(0.85, 0.85, 0.85),
        borderWidth: 0.3
      });

      if (label.qr) {
        drawQr(page, qrMatrix(label.qr, qrLevel), cell.x + pad, cell.y + pad, qrSize,
          template.sheet_h_mm);
      }

      function line(text, size, usedFont, color, gap) {
        page.drawText(fitText(text, usedFont, size, maxWidth), {
          x: mm(textLeft),
          y: mm(template.sheet_h_mm - cursor - size / MM_TO_PT),
          size: size,
          font: usedFont,
          color: color
        });
        cursor += size / MM_TO_PT + gap;
      }

      line(label.variant || '', 6.5, bold, pdf.rgb(0.35, 0.35, 0.45), 0.8);
      line(label.code || '', 10, bold, pdf.rgb(0, 0, 0), 1);
      line(label.title || '', 7.5, font, pdf.rgb(0, 0, 0), 0.6);
      line(label.subtitle || '', 6.5, font, pdf.rgb(0.4, 0.4, 0.45), 0);
    });

    doc.setTitle(opts.title || 'Inventura online – štítky');
    doc.setProducer('Inventura online');
    return doc.save();
  }

  /**
   * Kalibrační arch (FR-25, NFR-11): referenční rám 100 × 100 mm s měřítkem
   * po 10 mm + obrysy štítků podle šablony. Ověří, že tiskárna tiskne v měřítku
   * 100 % (bez „přizpůsobit stránce") a že štítky sedí na předřez.
   */
  async function buildCalibrationPdf(template) {
    await loadPdfLib();

    var pdf = global.PDFLib;
    var labelsLib = global.QrLabels;
    var t = labelsLib.normalizeTemplate(template);
    var doc = await pdf.PDFDocument.create();
    var font = await doc.embedFont(pdf.StandardFonts.Helvetica);
    var bold = await doc.embedFont(pdf.StandardFonts.HelveticaBold);
    var page = doc.addPage([mm(t.sheet_w_mm), mm(t.sheet_h_mm)]);
    var i;

    /* obrysy štítků podle šablony (světle) – kontrola polohy na předřezu */
    labelsLib.layout(t, labelsLib.perSheet(t)).forEach(function (cell) {
      page.drawRectangle({
        x: mm(cell.x),
        y: mm(t.sheet_h_mm - cell.y - cell.h),
        width: mm(cell.w),
        height: mm(cell.h),
        borderColor: pdf.rgb(0.85, 0.85, 0.85),
        borderWidth: 0.3
      });
    });

    /* referenční rám 100 × 100 mm s měřítkem po 10 mm */
    var originX = 8;
    var originY = t.sheet_h_mm - 8 - 100;

    page.drawRectangle({
      x: mm(originX), y: mm(originY), width: mm(100), height: mm(100),
      borderColor: pdf.rgb(0, 0, 0), borderWidth: 0.6
    });

    for (i = 1; i <= 9; i++) {
      page.drawRectangle({
        x: mm(originX + i * 10), y: mm(originY), width: 0.35, height: mm(5),
        color: pdf.rgb(0, 0, 0)
      });
      page.drawRectangle({
        x: mm(originX), y: mm(originY + i * 10), width: mm(5), height: 0.35,
        color: pdf.rgb(0, 0, 0)
      });
    }

    var textY = originY - 8;
    page.drawText(ascii('Kalibrační arch Inventura online'), {
      x: mm(originX), y: mm(textY), size: 12, font: bold, color: pdf.rgb(0, 0, 0)
    });
    page.drawText(ascii('Rám výše uvedený má mít přesně 100 x 100 mm (měřeno pravítkem).'), {
      x: mm(originX), y: mm(textY - 6), size: 8, font: font, color: pdf.rgb(0.2, 0.2, 0.2)
    });
    page.drawText(ascii('Tisk: 100 %, bez "Prizpusobit strance"; pri odchylce upravte okraje sablony.'), {
      x: mm(originX), y: mm(textY - 10), size: 8, font: font, color: pdf.rgb(0.2, 0.2, 0.2)
    });
    page.drawText(ascii('Šablona: ' + t.name + ' • štítek ' + t.label_w_mm + ' x ' + t.label_h_mm +
      ' mm • mřížka ' + t.cols + ' x ' + t.rows + ' (' + labelsLib.perSheet(t) + ' na arch)'), {
      x: mm(originX), y: mm(textY - 16), size: 8, font: font, color: pdf.rgb(0.2, 0.2, 0.2)
    });

    doc.setTitle('Inventura online – kalibrační arch');
    return doc.save();
  }

  global.QrPrinting = {
    mm: mm,
    ascii: ascii,
    loadQrLib: loadQrLib,
    qrMatrix: qrMatrix,
    qrCanvas: qrCanvas,
    fitText: fitText,
    downloadPdf: downloadPdf,
    buildLabelsPdf: buildLabelsPdf,
    buildCalibrationPdf: buildCalibrationPdf
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrPrinting;
}
