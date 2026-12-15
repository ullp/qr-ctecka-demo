/* QR-Čtečka – přebytek na místě (FR-35)
   ---------------------------------------------------------------------------
   Kus, který na místě je, ale v seznamu není. Zakládá se rovnou jako ověřený
   (`surplus`) a to buď s **vlastním kódem** (typicky naskenovaný neznámý kód),
   nebo s nově vygenerovaným kódem (FR-15). Limit kusů tarifu hlídá server
   (FR-62) – chybu zobrazujeme tak, jak přišla.

   Čisté funkce (validace, sestavení volání, popis výsledku) testuje
   tests/unit/prebytek.test.js. */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var state = { inventoryId: null, prefix: null, lastCode: null };

  function $(sel) { return document.querySelector(sel); }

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

  /** Kód se sjednocuje na velká písmena bez mezer (shodně se serverem). */
  function normalizeCode(code) {
    return String(code == null ? '' : code).trim().toUpperCase();
  }

  /**
   * Validace formuláře přebytku (FR-35).
   * Vrací seznam chyb – prázdný znamená, že lze odeslat.
   */
  function validate(form) {
    var f = form || {};
    var errors = [];
    var name = String(f.name == null ? '' : f.name).trim();

    if (name.length < 2) errors.push('Zadejte název přebytku (alespoň 2 znaky).');
    if (name.length > 120) errors.push('Název je příliš dlouhý (max. 120 znaků).');

    var tech = String(f.techState == null ? '' : f.techState).trim();
    if (tech && ['1', '2', '3'].indexOf(tech) === -1) {
      errors.push('Technický stav musí být 1, 2 nebo 3.');
    }

    var code = normalizeCode(f.code);
    if (code && !/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(code)) {
      errors.push('Kód smí obsahovat jen velká písmena, číslice, pomlčku a podtržítko (2–40 znaků).');
    }

    return { ok: errors.length === 0, errors: errors };
  }

  /** Argumenty pro RPC `item_create_surplus` (FR-35). */
  function surplusPayload(inventoryId, form) {
    var f = form || {};
    var code = normalizeCode(f.code);
    var tech = String(f.techState == null ? '' : f.techState).trim();

    return {
      inv_id: inventoryId,
      name_in: String(f.name == null ? '' : f.name).trim(),
      location_in: String(f.location == null ? '' : f.location).trim() || null,
      code_in: code || null,
      tech_state_in: tech ? Number(tech) : null,
      note_in: String(f.note == null ? '' : f.note).trim() || null,
      /* Když uživatel kód nezadal, server kód vygeneruje (FR-15). */
      generate_code_in: code ? false : f.generateCode !== false
    };
  }

  /** Popis výsledku pro uživatele (FR-35). */
  function describe(result) {
    var r = result || {};
    var code = r.code ? String(r.code) : null;

    return {
      kind: 'ok',
      text: 'Přebytek „' + (r.name || 'kus') + '“ zaevidován' +
        (code ? ' s kódem ' + code : ' bez kódu') +
        (r.code_generated ? ' (kód přidělen automaticky)' : '') + '.'
    };
  }

  /* -------------------------------- UI ---------------------------------- */

  function readForm() {
    return {
      name: ($('#surplusName') || {}).value,
      location: ($('#surplusLocation') || {}).value,
      code: ($('#surplusCode') || {}).value,
      techState: ($('#surplusTech') || {}).value,
      note: ($('#surplusNote') || {}).value,
      generateCode: ($('#surplusGenerate') || {}).checked
    };
  }

  function renderHint() {
    var hint = $('#surplusHint');
    if (!hint) return;

    if (state.lastCode) {
      hint.textContent = 'Předvyplněn naskenovaný kód ' + state.lastCode +
        ' – zkontrolujte prosím název a uložte.';
      return;
    }

    hint.textContent = state.inventoryId
      ? 'Kód se přidělí automaticky s prefixem ' + (state.prefix || '—') +
        ' (stejný jako seznam); vlastní kód můžete zadat.'
      : 'Nejprve vyberte inventuru v kartě 1.';
  }

  function setEnabled(enabled) {
    ['#surplusName', '#surplusLocation', '#surplusCode', '#surplusTech',
     '#surplusNote', '#surplusGenerate', '#surplusSave'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.disabled = !enabled;
    });
  }

  function clearForm() {
    ['#surplusName', '#surplusLocation', '#surplusCode', '#surplusNote'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.value = '';
    });
    var tech = $('#surplusTech');
    if (tech) tech.value = '';
    var gen = $('#surplusGenerate');
    if (gen) {
      gen.checked = true;
      var code = $('#surplusCode');
      if (code) code.disabled = true;
    }
    state.lastCode = null;
    renderHint();
  }

  /** Inventura se změnila (volá terén při výběru) – včetně prefixu seznamu. */
  function setInventory(inventoryId, prefix) {
    state.inventoryId = inventoryId || null;
    state.prefix = String(prefix == null ? '' : prefix).toUpperCase() || null;

    /* Prefix přebytku musí odpovídat seznamu (upravaFaziCline.md) – ukážeme ho. */
    var field = $('#surplusCode');
    if (field) {
      field.placeholder = state.prefix ? state.prefix + '-XXXX' : 'např. SK-9001';
    }

    setEnabled(!!state.inventoryId);
    renderHint();
  }

  /** Po skenu neznámého kódu nabídneme zaevidování přebytku (FR-35). */
  function suggestCode(code) {
    var normalized = normalizeCode(code);
    if (!normalized) return;

    var gen = $('#surplusGenerate');
    if (gen) gen.checked = false;
    var field = $('#surplusCode');
    if (field) {
      field.disabled = false;
      field.value = normalized;
    }

    state.lastCode = normalized;
    renderHint();

    var box = $('#surplusCard');
    if (box && box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    var name = $('#surplusName');
    if (name && name.focus) name.focus();
  }

  async function save() {
    if (!state.inventoryId) return toast('Nejprve vyberte inventuru.', false);

    var form = readForm();
    var check = validate(form);
    if (!check.ok) return toast(check.errors[0], false);

    var button = $('#surplusSave');
    if (button) button.disabled = true;
    setText('#surplusStatus', 'Ukládám…');

    try {
      var res = await client().rpc('item_create_surplus', surplusPayload(state.inventoryId, form));
      if (res.error) throw res.error;

      var message = describe(res.data);
      toast(message.text, true);
      setText('#surplusStatus', message.text);
      clearForm();

      /* Terén si po přebytku obnoví seznam i průběh (FR-28, FR-38). */
      if (opts.onSaved) opts.onSaved(res.data);
    } catch (error) {
      var text = 'Přebytek se nepodařilo uložit: ' + errorMessage(error);
      toast(text, false);
      setText('#surplusStatus', text);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function init(options) {
    opts = options || opts;
    if (bound) return;
    bound = true;

    var saveBtn = $('#surplusSave');
    if (saveBtn) saveBtn.addEventListener('click', save);

    var clearBtn = $('#surplusClear');
    if (clearBtn) clearBtn.addEventListener('click', clearForm);

    var gen = $('#surplusGenerate');
    if (gen) {
      gen.addEventListener('change', function () {
        var code = $('#surplusCode');
        if (code) code.disabled = gen.checked;
      });
    }

    setEnabled(false);
    clearForm();
  }

  var api = {
    init: init,
    setInventory: setInventory,
    suggestCode: suggestCode,
    clearForm: clearForm,
    /* čisté funkce */
    normalizeCode: normalizeCode,
    validate: validate,
    surplusPayload: surplusPayload,
    describe: describe
  };

  global.QrPrebytek = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
