/* QR-Čtečka – entity (organizační jednotky firmy)
   ---------------------------------------------------------------------------
   Zadání zadani/upravaFaziCline.md: entita představuje oddělení, department,
   budovu, provoz, pobočku nebo jinou organizační jednotku v rámci firmy.
   Entita je povinným nadřazeným objektem každé inventury.

   Modul načítá číselník entit firmy (`public.entities`), plní přepínač
   v záložce Příprava a zakládá nové entity přes RPC `entity_create`
   (o oprávněních rozhoduje server).

   Čisté funkce (kindLabel, optionLabel, sortEntities, hasEntities) testuje
   tests/unit/entity.test.js. */
'use strict';

(function (global) {
  /* Druhy entity podle zadání – popisky pro UI i zápis do DB. */
  var KINDS = [
    { value: 'oddeleni', label: 'Oddělení' },
    { value: 'department', label: 'Department' },
    { value: 'budova', label: 'Budova' },
    { value: 'provoz', label: 'Provoz' },
    { value: 'pobocka', label: 'Pobočka' },
    { value: 'jina', label: 'Jiná jednotka' }
  ];

  var KIND_LABEL = {
    oddeleni: 'Oddělení',
    department: 'Department',
    budova: 'Budova',
    provoz: 'Provoz',
    pobocka: 'Pobočka',
    jina: 'Jiná jednotka'
  };

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Lidský popisek druhu entity. */
  function kindLabel(kind) {
    return KIND_LABEL[kind] || KIND_LABEL.jina;
  }

  /** Má firma aspoň jednu entitu? (rozhoduje o prázdném stavu) */
  function hasEntities(list) {
    return Array.isArray(list) && list.length > 0;
  }

  /** Popisek entity v přepínači (název + druh). */
  function optionLabel(entity) {
    var e = entity || {};
    return (e.name || '—') + ' (' + kindLabel(e.kind) + ')';
  }

  /** Entity seřazené podle názvu (stabilní, bez mutace vstupu). */
  function sortEntities(list) {
    return (list || []).slice().sort(function (a, b) {
      return String((a && a.name) || '').localeCompare(String((b && b.name) || ''), 'cs');
    });
  }

  /* ------------------------------- UI modul -------------------------------- */

  var opts = null;
  var bound = false;
  var state = { entities: [], entity: null };

  function $(sel) { return document.querySelector(sel); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function client() { return opts.getClient(); }
  function toast(message, ok) { if (opts.toast) opts.toast(message, ok); }

  function errorMessage(error) {
    if (!error) return 'neznámá chyba';
    return error.message || error.details || error.hint || String(error);
  }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  function currentCompanyId() {
    return opts.companyId ? opts.companyId() : null;
  }

  /* Naplní přepínač druhů entity (jednorázově při inicializaci). */
  function fillKinds() {
    var select = $('#entityKind');
    if (!select || select.dataset.filled) return;
    select.innerHTML = KINDS.map(function (kind) {
      return '<option value="' + esc(kind.value) + '">' + esc(kind.label) + '</option>';
    }).join('');
    select.dataset.filled = '1';
  }

  function render() {
    var select = $('#entitySelect');
    var list = sortEntities(state.entities);

    if (select) {
      select.innerHTML = list.length
        ? list.map(function (entity) {
            return '<option value="' + esc(entity.id) + '">' + esc(optionLabel(entity)) + '</option>';
          }).join('')
        : '<option value="">— žádná entita —</option>';

      if (state.entity) select.value = state.entity.id;
    }

    var empty = !hasEntities(state.entities);
    show('#entityEmpty', empty);
    show('#entityForm', false);

    setText('#entityInfo', empty
      ? 'Zatím nemáte žádnou entitu.'
      : 'Vybráno: ' + optionLabel(state.entity) +
        (state.entity && state.entity.note ? ' • ' + state.entity.note : ''));
  }

  async function load() {
    var select = $('#entitySelect');
    var companyId = currentCompanyId();

    if (!companyId) {
      state.entities = [];
      state.entity = null;
      render();
      return;
    }

    var result = await client().from('entities')
      .select('id, name, kind, note, created_at')
      .eq('company_id', companyId)
      .order('name', { ascending: true })
      .limit(500);

    if (result.error) {
      if (window.console) console.warn('Entity se nepodařilo načíst: ' + errorMessage(result.error));
      state.entities = [];
      state.entity = null;
      render();
      return;
    }

    state.entities = result.data || [];

    /* Zachováme dříve zvolenou entitu, jinak vezmeme první. */
    var keep = state.entity ? state.entity.id : (select && select.value);
    state.entity = state.entities.filter(function (e) { return e.id === keep; })[0]
      || state.entities[0] || null;

    render();
  }

  function toggleForm(visible) {
    var form = $('#entityForm');
    if (!form) return;
    var show2 = visible === undefined ? form.classList.contains('hidden') : visible;
    form.classList.toggle('hidden', !show2);
    if (show2) {
      var input = $('#entityName');
      if (input) input.focus();
    }
  }

  async function create() {
    var companyId = currentCompanyId();
    if (!companyId) {
      toast('Nejste členem žádné firmy. Dokončete prosím registraci firmy, nebo se přihlaste účtem, který firmu má.', false);
      return;
    }

    var name = ($('#entityName') && $('#entityName').value.trim()) || '';
    var kind = ($('#entityKind') && $('#entityKind').value) || 'oddeleni';

    if (!name) {
      toast('Zadejte název entity (např. „Budova A“ nebo „Sklad“).', false);
      return;
    }

    var result = await client().rpc('entity_create', {
      cid: companyId,
      name_in: name,
      kind_in: kind,
      note_in: null
    });

    if (result.error) {
      toast('Entitu nelze založit: ' + errorMessage(result.error), false);
      return;
    }

    if ($('#entityName')) $('#entityName').value = '';
    state.entity = result.data || null;
    toast('Entita „' + name + '“ založena.');

    await load();
  }

  function bind() {
    var addBtn = $('#btnEntityAdd');
    if (addBtn) addBtn.addEventListener('click', function () { toggleForm(true); });

    var createBtn = $('#btnEntityCreate');
    if (createBtn) createBtn.addEventListener('click', function () { toggleForm(true); });

    var saveBtn = $('#btnEntitySave');
    if (saveBtn) saveBtn.addEventListener('click', function () { create(); });

    var nameInput = $('#entityName');
    if (nameInput) {
      nameInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') { event.preventDefault(); create(); }
      });
    }

    var select = $('#entitySelect');
    if (select) {
      select.addEventListener('change', function () {
        state.entity = state.entities.filter(function (e) { return e.id === select.value; })[0] || null;
        render();
      });
    }
  }

  var api = {
    KINDS: KINDS,
    kindLabel: kindLabel,
    hasEntities: hasEntities,
    optionLabel: optionLabel,
    sortEntities: sortEntities,
    init: function (options) {
      opts = options;
      fillKinds();
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    create: create,
    selectedEntityId: function () { return state.entity ? state.entity.id : null; },
    getState: function () { return state; }
  };

  global.QrEntity = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

