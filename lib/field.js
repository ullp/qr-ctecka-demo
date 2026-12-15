/* QR-Čtečka – terén: průběh inventury a hlášky skenu (FR-28, FR-31, FR-36)
   ---------------------------------------------------------------------------
   Čistě výpočetní funkce bez DOM – testovatelné v Node (tests/unit/field.test.js)
   a používané záložkou „Inventura“ i přehledem průběhu. */
'use strict';

(function (global) {
  var STATE_LABEL = {
    pending: 'nevyhodnoceno',
    found: 'nalezeno',
    not_found: 'nenalezeno',
    moved: 'přemístěno',
    surplus: 'přebytek'
  };

  /**
   * Průběh inventury (FR-28): kolik kusů je vyhodnoceno, rozpad podle stavů
   * a kolik individuálně ověřovaných kusů už má vlastní sken (FR-72).
   */
  function progress(items) {
    var list = items || [];
    var byState = { pending: 0, found: 0, not_found: 0, moved: 0, surplus: 0 };

    list.forEach(function (item) {
      var state = byState[item.inv_state] === undefined ? 'pending' : item.inv_state;
      byState[state] += 1;
    });

    var total = list.length;
    var done = total - byState.pending;

    return {
      total: total,
      done: done,
      pending: byState.pending,
      byState: byState,
      percent: total ? Math.round((done / total) * 100) : 0,
      individual: list.filter(function (item) { return item.individual_only; }).length,
      individualDone: list.filter(function (item) {
        return item.individual_only && item.inv_state === 'found' &&
          item.found_mode === 'individual';
      }).length
    };
  }

  /**
   * Hláška k výsledku skenu (FR-36). Vrací druh odezvy (`ok` / `warn` / `err`)
   * a text – UI podle toho zobarví banner, pípne a zavibruje.
   */
  function scanMessage(result) {
    var data = result || {};
    var kind = data.result || 'unknown';

    if (kind === 'found') {
      return {
        kind: 'ok',
        text: 'Nalezeno: ' + (data.name || data.code || '') + ' (' + (data.code || '') + ')' +
          (data.upgraded
            ? ' – doplněno individuální ověření'
            : (data.individual_only ? ' – vyžaduje vlastní sken' : ''))
      };
    }

    if (kind === 'duplicate') {
      return {
        kind: 'warn',
        text: 'Už bylo nalezeno: ' + (data.name || data.code || '') + ' • stav: ' +
          (STATE_LABEL[data.inv_state] || data.inv_state || '?')
      };
    }

    if (kind === 'group_bulk') {
      var changed = Number(data.changed || 0);
      var already = Number(data.already_found || 0);
      var name = data.group || data.group_code || '';

      if (changed === 0 && already > 0) {
        return {
          kind: 'warn',
          text: 'Skupina ' + name + ': nic nového – všech ' + already +
            ' kusů už bylo ověřeno dříve'
        };
      }

      return {
        kind: 'ok',
        text: 'Skupina ' + name + ': označeno ' + changed + ' kusů' +
          (already ? ' • ' + already + ' už bylo ověřeno dříve' : '')
      };
    }

    return {
      kind: 'err',
      text: 'Neznámý kód: ' + (data.code || '') + ' – v této firmě neexistuje'
    };
  }

  /** Krátký popisek výsledku pro historii skenů (FR-37). */
  function scanResultLabel(result) {
    var labels = {
      found: 'nalezeno',
      duplicate: 'duplikát',
      unknown: 'neznámý kód',
      group_bulk: 'hromadně (skupina)',
      not_found: 'nenalezeno',
      moved: 'přemístěno',
      surplus: 'přebytek'
    };
    return labels[result] || result || '—';
  }

  global.QrField = {
    STATE_LABEL: STATE_LABEL,
    progress: progress,
    scanMessage: scanMessage,
    scanResultLabel: scanResultLabel
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrField;
}
