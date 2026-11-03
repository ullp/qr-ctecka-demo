/* QR-Čtečka – import seznamu majetku (klientská část, FR-11 … FR-15, FR-19)
   ---------------------------------------------------------------------------
   Zajišťuje to, co se má dít v prohlížeči před odesláním na server:
     • načtení CSV (oddělovač, uvozovky, BOM) – šablona v kapitole 11.8
     • automatické i ruční mapování sloupců (FR-12) a uložení profilu
     • rozpad řádku podle počtu na kusy (FR-14) a validace řádek po řádku (FR-13)
     • šablona ke stažení (FR-11)
   Server (RPC inventory_import_items) zůstává jediná autorita – klient jen
   připraví data a ukáže chyby před odesláním.

   Zdroj pravdy: zadani/qr-ctecka-businesscase.md, kapitola 11.8. */
'use strict';

(function (global) {
  /* Kanonické sloupce šablony (kapitola 11.8). `required` = povinný na serveru. */
  var FIELDS = [
    { key: 'umisteni',            label: 'Umístění',             required: false },
    { key: 'nazev',               label: 'Název',                required: true  },
    { key: 'pocet',               label: 'Počet',                required: false },
    { key: 'technicky_stav',      label: 'Technický stav (1–3)', required: false },
    { key: 'inventarizacni_stav', label: 'Inventarizační stav',  required: false },
    { key: 'doba_odpisovani',     label: 'Doba odpisování',      required: false },
    { key: 'inventarni_kod',      label: 'Inventární kód',       required: false },
    { key: 'poznamky',            label: 'Poznámky',             required: false }
  ];

  /* Povolené inventarizační stavy (shodné s DB, kapitola 11.2). */
  var STATES = ['pending', 'found', 'not_found', 'moved', 'surplus'];

  /* Rozpoznávané varianty hlaviček (bez diakritiky, malými písmeny). */
  var ALIASES = {
    umisteni: ['umisteni', 'location', 'misto', 'budova', 'mistnost', 'kancelar', 'sklad', 'lokalita'],
    nazev: ['nazev', 'name', 'majetek', 'predmet', 'popis', 'druh'],
    pocet: ['pocet', 'count', 'ks', 'kusu', 'mnozstvi', 'pocet ks'],
    technicky_stav: ['technicky_stav', 'tech_state', 'technicky stav', 'stav'],
    inventarizacni_stav: ['inventarizacni_stav', 'inv_state', 'inventarizacni stav'],
    doba_odpisovani: ['doba_odpisovani', 'years', 'odpisovani', 'odpisy', 'let', 'roky', 'doba odpisovani'],
    inventarni_kod: ['inventarni_kod', 'code', 'kod', 'inv_kod', 'cislo', 'inventarni kod', 'inventar'],
    poznamky: ['poznamky', 'note', 'komentar', 'comment', 'popis detail']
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

  /** Odhad oddělovače podle prvních řádků (výchozí je středník). */
  function detectDelimiter(text) {
    var sample = String(text == null ? '' : text).split(/\r?\n/).slice(0, 5).join('\n');
    var candidates = [';', '\t', ','];
    var best = ';';
    var bestCount = -1;

    candidates.forEach(function (delimiter) {
      var count = sample.split(delimiter).length - 1;
      if (count > bestCount) { bestCount = count; best = delimiter; }
    });
    return best;
  }

  /** Rozparsuje CSV na hlavičku a řádky (uvozovky, escapované uvozovky, BOM). */
  function parseDelimited(text, delimiter, hasHeader) {
    var src = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    var sep = delimiter || detectDelimiter(src);
    var rows = [];
    var row = [];
    var field = '';
    var inQuotes = false;
    var i;
    var ch;

    for (i = 0; i < src.length; i++) {
      ch = src.charAt(i);

      if (inQuotes) {
        if (ch === '"') {
          if (src.charAt(i + 1) === '"') { field += '"'; i++; }
          else { inQuotes = false; }
        } else {
          field += ch;
        }
        continue;
      }

      if (ch === '"') { inQuotes = true; continue; }
      if (ch === sep) { row.push(field); field = ''; continue; }
      if (ch === '\r') { continue; }
      if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
      field += ch;
    }

    row.push(field);
    rows.push(row);

    rows = rows.filter(function (cells) {
      return cells.some(function (c) { return String(c).trim() !== ''; });
    });

    var headers = [];
    if (hasHeader !== false && rows.length) {
      headers = rows.shift().map(function (h) { return String(h).trim(); });
    }

    return { headers: headers, rows: rows, delimiter: sep };
  }

  /** Rozpozná hlavičku sloupce → kanonický klíč (nebo null). */
  function normalizeHeader(text) {
    var n = norm(text);
    var keys;
    var i;
    var a;

    if (!n) return null;

    keys = Object.keys(ALIASES);
    for (i = 0; i < keys.length; i++) {
      if (ALIASES[keys[i]].indexOf(n) !== -1) return keys[i];
    }

    /* částečná shoda (např. „inventární kód (ks)") */
    for (i = 0; i < keys.length; i++) {
      for (a = 0; a < ALIASES[keys[i]].length; a++) {
        var alias = ALIASES[keys[i]][a];
        if (alias.length >= 3 && n.indexOf(alias) !== -1) return keys[i];
      }
    }
    return null;
  }

  /** Automatické mapování: { kanonický klíč: index sloupce }. */
  function autoMap(headers) {
    var map = {};
    (headers || []).forEach(function (header, index) {
      var key = normalizeHeader(header);
      if (key && map[key] === undefined) map[key] = index;
    });
    return map;
  }

  /** Převede rozparsované řádky na kanonické objekty podle mapování. */
  function buildRows(parsed, mapping) {
    var map = mapping || {};
    return (parsed && parsed.rows ? parsed.rows : []).map(function (cells) {
      var out = {};
      FIELDS.forEach(function (field) {
        var index = map[field.key];
        out[field.key] = (index === undefined || index === null || index === '')
          ? ''
          : String(cells[index] == null ? '' : cells[index]).trim();
      });
      return out;
    });
  }

  /**
   * Validace řádek po řádku před odesláním (FR-13) – stejná pravidla jako na
   * serveru. Vrací { valid, errors, total, rows }.
   *   valid  … [{ row, data, count }] řádky k odeslání
   *   errors … [{ row, message }] chyby s číslem řádku dat (1 = první datový)
   *   total  … kolik kusů po rozpadu na kusy (FR-14)
   */
  function validateRows(rows, options) {
    var opts = options || {};
    var usedCodes = {};
    var valid = [];
    var errors = [];
    var totalItems = 0;

    (opts.existingCodes || []).forEach(function (code) {
      usedCodes[String(code).toUpperCase()] = true;
    });

    (rows || []).forEach(function (row, index) {
      var rowNo = index + 1;
      var name = String(row.nazev || '').trim();
      var countText = String(row.pocet || '').trim();
      var tech = String(row.technicky_stav || '').trim();
      var state = String(row.inventarizacni_stav || '').trim();
      var code = String(row.inventarni_kod || '').trim().toUpperCase();
      var count = 1;

      if (!name) {
        errors.push({ row: rowNo, message: 'chybí název kusu (povinný údaj)' });
        return;
      }

      if (countText !== '') {
        if (!/^[0-9]+$/.test(countText)) {
          errors.push({ row: rowNo, message: 'počet kusů musí být celé číslo' });
          return;
        }
        count = Number(countText);
        if (count < 1) {
          errors.push({ row: rowNo, message: 'počet kusů musí být kladné číslo' });
          return;
        }
      }

      if (tech !== '' && !/^[123]$/.test(tech)) {
        errors.push({ row: rowNo, message: 'technický stav musí být 1, 2 nebo 3' });
        return;
      }

      if (state !== '' && STATES.indexOf(state) === -1) {
        errors.push({ row: rowNo, message: 'neznámý inventarizační stav: ' + state });
        return;
      }

      if (code) {
        if (usedCodes[code]) {
          errors.push({ row: rowNo, message: 'duplicitní inventární kód: ' + code });
          return;
        }
        usedCodes[code] = true;
      }

      totalItems += count;
      valid.push({ row: rowNo, data: row, count: count });
    });

    return { valid: valid, errors: errors, total: totalItems, rows: (rows || []).length };
  }

  /**
   * Mapování podle indexů → podle názvů hlaviček (FR-12, profil mapování).
   * Ukládání podle názvů je odolné vůči změně pořadí sloupců v exportu.
   */
  function mappingToNames(headers, mapping) {
    var byName = {};
    var list = headers || [];

    Object.keys(mapping || {}).forEach(function (key) {
      var index = mapping[key];
      if (list[index]) byName[key] = list[index];
    });
    return byName;
  }

  /**
   * Mapování podle názvů → indexy sloupců aktuálního souboru.
   * Vrací { mapping, missing } – `missing` jsou sloupce, které v souboru nejsou.
   */
  function namesToMapping(headers, byName) {
    var list = headers || [];
    var mapping = {};
    var missing = [];

    Object.keys(byName || {}).forEach(function (key) {
      var wanted = norm(byName[key]);
      var index = -1;

      list.forEach(function (header, i) {
        if (index === -1 && norm(header) === wanted) index = i;
      });

      if (index === -1) missing.push(key);
      else mapping[key] = index;
    });

    return { mapping: mapping, missing: missing };
  }

  /** Obsah šablony ke stažení (FR-11) – hlavička + vzorové řádky. */
  function templateCsv(delimiter) {
    var d = delimiter || ';';
    var lines = [
      FIELDS.map(function (f) { return f.key; }).join(d),
      ['Učebna 1', 'Židle školní', '30', '2', 'pending', '6', '', 'ze seznamu 2026'].join(d),
      ['Učebna 1', 'Učitelský stůl', '1', '1', 'pending', '10', 'SK-9001', ''].join(d),
      ['Kabinet IT', 'Notebook Dell Latitude', '2', '1', 'pending', '4', '', 'individuální ověření']
        .join(d)
    ];
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  global.QrImport = {
    FIELDS: FIELDS,
    STATES: STATES,
    norm: norm,
    detectDelimiter: detectDelimiter,
    parseDelimited: parseDelimited,
    normalizeHeader: normalizeHeader,
    autoMap: autoMap,
    buildRows: buildRows,
    validateRows: validateRows,
    mappingToNames: mappingToNames,
    namesToMapping: namesToMapping,
    templateCsv: templateCsv
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrImport;
}
