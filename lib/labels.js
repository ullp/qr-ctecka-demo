/* QR-Čtečka – rozvržení tiskových archů a obsah štítků (FR-20, FR-21, FR-25)
   ---------------------------------------------------------------------------
   Čistě výpočetní část bez DOM a bez PDF knihovny – díky tomu je testovatelná
   v Node (tests/unit/labels.test.js) a používá ji jak náhled v prohlížeči,
   tak generátor PDF. Jednotky jsou milimetry (mm), souřadnice od levého
   horního rohu archu.

   Zdroj pravdy: zadani/qr-ctecka-businesscase.md, kapitola 11.6 (katalog šablon,
   obsah štítku, dvě sady na kus) a NFR-11 (přesnost tisku). */
'use strict';

(function (global) {
  var SHEET_W = 210;
  var SHEET_H = 297;

  function num(value, fallback) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  /** Doplní chybějící hodnoty šablony a převede čísla (řádek z DB má numeric jako text). */
  function normalizeTemplate(template) {
    var t = template || {};
    return {
      name: t.name || 'Vlastní šablona',
      sheet_w_mm: num(t.sheet_w_mm, SHEET_W),
      sheet_h_mm: num(t.sheet_h_mm, SHEET_H),
      label_w_mm: num(t.label_w_mm, 70),
      label_h_mm: num(t.label_h_mm, 37),
      cols: Math.max(1, Math.round(num(t.cols, 3))),
      rows: Math.max(1, Math.round(num(t.rows, 8))),
      margin_top_mm: num(t.margin_top_mm, 0),
      margin_left_mm: num(t.margin_left_mm, 0),
      gap_x_mm: num(t.gap_x_mm, 0),
      gap_y_mm: num(t.gap_y_mm, 0),
      qr_mm: num(t.qr_mm, 25)
    };
  }

  /** Kolik štítků se vejde na jeden arch. */
  function perSheet(template) {
    var t = normalizeTemplate(template);
    return t.cols * t.rows;
  }

  /** Kolik archů je potřeba pro daný počet štítků. */
  function sheetsNeeded(template, count) {
    var total = Math.max(0, Math.round(num(count, 0)));
    if (total === 0) return 0;
    return Math.ceil(total / perSheet(template));
  }

  /**
   * Rozvržení štítků na archy. Vrací pole { index, page, row, col, x, y, w, h }
   * v mm – index 0 je první štítek vlevo nahoře na prvním archu.
   */
  function layout(template, count) {
    var t = normalizeTemplate(template);
    var perPage = perSheet(t);
    var total = Math.max(0, Math.round(num(count, 0)));
    var cells = [];

    for (var i = 0; i < total; i++) {
      var slot = i % perPage;
      var row = Math.floor(slot / t.cols);
      var col = slot % t.cols;

      cells.push({
        index: i,
        page: Math.floor(i / perPage),
        row: row,
        col: col,
        x: round2(t.margin_left_mm + col * (t.label_w_mm + t.gap_x_mm)),
        y: round2(t.margin_top_mm + row * (t.label_h_mm + t.gap_y_mm)),
        w: t.label_w_mm,
        h: t.label_h_mm
      });
    }

    return cells;
  }

  /**
   * Kontrola, že se mřížka vejde na arch (NFR-11) – chrání před tiskem
   * „mimo papír" při vlastních šablonách.
   */
  function fitsSheet(template) {
    var t = normalizeTemplate(template);
    var neededW = t.margin_left_mm + t.cols * t.label_w_mm + (t.cols - 1) * t.gap_x_mm;
    var neededH = t.margin_top_mm + t.rows * t.label_h_mm + (t.rows - 1) * t.gap_y_mm;
    var fits = neededW <= t.sheet_w_mm + 0.01 && neededH <= t.sheet_h_mm + 0.01;

    return {
      fits: fits,
      needed_w: round2(neededW),
      needed_h: round2(neededH),
      message: fits
        ? 'Mřížka se vejde na arch ' + t.sheet_w_mm + ' × ' + t.sheet_h_mm + ' mm.'
        : 'Mřížka je větší než arch (' + round2(neededW) + ' × ' + round2(neededH) +
          ' mm) – zmenšete štítek nebo mezery.'
    };
  }

  /**
   * Obsah štítků kusů (FR-20): na každý kus **dva štítky** – SEZNAM a MAJETEK.
   * Pořadí odpovídá pořadí tisku na archy.
   *   kind: 'both' (výchozí) | 'seznam' | 'majetek'
   */
  function itemLabels(items, options) {
    var kind = (options && options.kind) || 'both';
    var labels = [];

    (items || []).forEach(function (item) {
      if (kind === 'both' || kind === 'seznam') labels.push(itemLabel(item, 'SEZNAM'));
      if (kind === 'both' || kind === 'majetek') labels.push(itemLabel(item, 'MAJETEK'));
    });

    return labels;
  }

  function itemLabel(item, variant) {
    return {
      type: 'item',
      variant: variant,
      code: item.code || '',
      title: item.name || '',
      subtitle: item.location || '',
      qr: item.code || ''
    };
  }

  /** Štítek skupiny (FR-23): QR skupiny + název + „skupina – N kusů“. */
  function groupLabels(groups) {
    return (groups || []).map(function (group) {
      return {
        type: 'group',
        variant: 'SKUPINA',
        code: group.group_code || '',
        title: group.name || '',
        subtitle: group.subtitle || ('skupina – ' + (group.members || 0) + ' kusů'),
        qr: group.group_code || ''
      };
    });
  }

  global.QrLabels = {
    SHEET_W: SHEET_W,
    SHEET_H: SHEET_H,
    normalizeTemplate: normalizeTemplate,
    perSheet: perSheet,
    sheetsNeeded: sheetsNeeded,
    layout: layout,
    fitsSheet: fitsSheet,
    itemLabels: itemLabels,
    groupLabels: groupLabels
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrLabels;
}