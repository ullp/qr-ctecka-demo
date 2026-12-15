/* QR-Čtečka – karta „Ceník“ pro superadmina (FR-58 … FR-60, FR-68)
   ---------------------------------------------------------------------------
   Superadmin je jediná role, která smí měnit tarify, limity, funkce a ceny
   (kapitola 11.12). Ceny a limity jsou **konfigurace v databázi**, nikoli kód
   (kapitola 11.11) – proto je celý ceník editovatelný v aplikaci a každou
   změnu verzuje trigger `trg_plans_history` do `plan_history` (FR-63).

   Ukládá se přes RPC `admin_save_plan` (validace na serveru). Čisté funkce
   (limity, funkce, porovnání verzí) testuje tests/unit/cenik.test.js. */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var state = { plans: [], history: [] };

  /* Limity tarifu (FR-59) – klíče odpovídají tomu, co čte plan_limit() na serveru. */
  var LIMIT_FIELDS = [
    { key: 'items', label: 'Kusů majetku' },
    { key: 'users', label: 'Uživatelů' },
    { key: 'inventories', label: 'Inventur' },
    { key: 'groups', label: 'Skupin' },
    { key: 'companies', label: 'Firem' },
    { key: 'retention_days', label: 'Retence (dny)' }
  ];

  /* Funkce tarifu (FR-60) – příznaky, které server vyhodnocuje přes plan_allows(). */
  var FEATURE_FIELDS = [
    { key: 'workflow', label: 'Schvalovací workflow' },
    { key: 'protocol', label: 'Protokol o inventuře' },
    { key: 'audit', label: 'Audit log' },
    { key: 'photos', label: 'Foto u položky' },
    { key: 'offline', label: 'Offline režim' },
    { key: 'individual_only', label: 'Individuální ověření' },
    { key: 'api', label: 'API' },
    { key: 'integrations', label: 'Napojení na účetnictví' },
    { key: 'sso', label: 'SSO' },
    { key: 'sla', label: 'SLA' },
    { key: 'assets', label: 'Evidence majetku (zápůjčky a revize)' }
  ];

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

  function toast(message, ok) {
    if (opts.toast) opts.toast(message, ok);
  }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function client() { return opts.getClient(); }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Hodnota limitu: prázdné pole = bez omezení (null), jinak kladné číslo. */
  function parseLimit(value) {
    if (value === null || value === undefined) return null;
    var text = String(value).trim();
    if (text === '') return null;
    if (!/^[0-9]+$/.test(text)) return NaN;
    return Number(text);
  }

  /** Limity jednou větou; null = bez omezení (FR-59). */
  function limitsToText(limits) {
    var source = limits || {};
    return LIMIT_FIELDS.map(function (field) {
      var value = source[field.key];
      return field.label + ': ' +
        (value === null || value === undefined ? 'bez omezení' : String(value));
    }).join(' • ');
  }

  /** Zapnuté funkce tarifu (FR-60) jako seznam popisků. */
  function enabledFeatures(features) {
    var source = features || {};
    return FEATURE_FIELDS.filter(function (field) {
      return source[field.key] === true;
    }).map(function (field) { return field.label; });
  }

  /** Cena měsíc/rok pro zobrazení (FR-58). */
  function priceText(plan) {
    var p = plan || {};
    var month = Number(p.price_month || 0);
    var year = Number(p.price_year || 0);
    if (month === 0 && year === 0) return 'zdarma';
    return month + ' ' + (p.currency || 'CZK') + ' / měsíc • ' +
      year + ' ' + (p.currency || 'CZK') + ' / rok';
  }

  /** Sestaví vstup pro RPC admin_save_plan z hodnot formuláře (FR-68). */
  function buildPlanPayload(values, limits, features) {
    var v = values || {};
    return {
      code_in: String(v.code == null ? '' : v.code).trim().toLowerCase(),
      name_in: String(v.name == null ? '' : v.name).trim(),
      audience_in: v.audience === 'b2c' ? 'b2c' : 'b2b',
      price_month_in: Number(v.price_month === '' || v.price_month == null ? 0 : v.price_month),
      price_year_in: Number(v.price_year === '' || v.price_year == null ? 0 : v.price_year),
      currency_in: String(v.currency || 'CZK').trim().toUpperCase() || 'CZK',
      limits_in: limits || {},
      features_in: features || {},
      active_in: v.active !== false,
      sort_in: Number(v.sort == null || v.sort === '' ? 100 : v.sort)
    };
  }

  /** Rozdíl dvou verzí tarifu pro potvrzení a historii (FR-63). */
  function diffPlan(before, after) {
    var a = before || {};
    var b = after || {};
    var changes = [];

    ['name', 'audience', 'price_month', 'price_year', 'currency', 'active'].forEach(function (key) {
      if (String(a[key]) !== String(b[key])) {
        changes.push({ field: key, from: a[key], to: b[key] });
      }
    });

    LIMIT_FIELDS.forEach(function (field) {
      var from = (a.limits || {})[field.key];
      var to = (b.limits || {})[field.key];
      if (String(from) !== String(to)) {
        changes.push({
          field: field.label,
          from: from === null || from === undefined ? 'bez omezení' : from,
          to: to === null || to === undefined ? 'bez omezení' : to
        });
      }
    });

    FEATURE_FIELDS.forEach(function (field) {
      var from = (a.features || {})[field.key] === true;
      var to = (b.features || {})[field.key] === true;
      if (from !== to) {
        changes.push({ field: field.label, from: from ? 'zapnuto' : 'vypnuto',
          to: to ? 'zapnuto' : 'vypnuto' });
      }
    });

    return changes;
  }

  /** Popis jedné změny ceníku jednou větou (do dialogu před uložením). */
  function describeChanges(changes) {
    if (!changes || !changes.length) return 'Bez změn.';
    return changes.slice(0, 12).map(function (change) {
      return change.field + ': ' + change.from + ' → ' + change.to;
    }).join('; ') + (changes.length > 12 ? ' …' : '');
  }

  /* ------------------------------- načítání ------------------------------- */

  function formatTime(value) {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleString('cs-CZ');
    } catch (error) {
      return String(value);
    }
  }

  async function load() {
    var plans = await client().from('plans')
      .select('id, code, name, audience, price_month, price_year, currency, limits, ' +
        'features, active, sort, valid_from')
      .order('audience', { ascending: true })
      .order('sort', { ascending: true })
      .order('price_month', { ascending: true });

    if (plans.error) {
      setText('#cenikInfo', 'Ceník se nepodařilo načíst: ' + errorMessage(plans.error));
      return;
    }

    state.plans = plans.data || [];
    renderPlans();
    await loadHistory();
  }

  async function loadHistory() {
    var body = $('#cenikHistoryBody');
    if (!body) return;

    var result = await client().from('plan_history')
      .select('id, plan_id, changed_at, changed_by, before, after, note, plans:plan_id (code, name)')
      .order('changed_at', { ascending: false })
      .limit(20);

    if (result.error) {
      body.innerHTML = '<tr><td colspan="4">Historie se nepodařila načíst: ' +
        esc(errorMessage(result.error)) + '</td></tr>';
      return;
    }

    state.history = result.data || [];

    body.innerHTML = state.history.map(function (entry) {
      var changes = diffPlan(entry.before, entry.after);
      return '<tr>' +
        '<td>' + esc(formatTime(entry.changed_at)) + '</td>' +
        '<td>' + esc((entry.plans && (entry.plans.code || entry.plans.name)) || '—') + '</td>' +
        '<td>' + esc(changes.length ? describeChanges(changes) : 'založení tarifu') + '</td>' +
        '<td>' + esc(entry.note || '—') + '</td>' +
      '</tr>';
    }).join('');

    setText('#cenikHistoryInfo', state.history.length
      ? 'Posledních ' + state.history.length + ' změn ceníku.'
      : 'Zatím žádná změna ceníku.');
  }

  /* ------------------------------ vykreslení ------------------------------ */

  function renderPlans() {
    var body = $('#cenikTable') && $('#cenikTable').querySelector('tbody');
    if (!body) return;

    body.innerHTML = state.plans.map(function (plan) {
      return '<tr>' +
        '<td><strong>' + esc(plan.code) + '</strong>' +
          '<div class="muted small">' + esc(plan.name) + '</div></td>' +
        '<td>' + esc(plan.audience === 'b2c' ? 'B2C' : 'B2B') + '</td>' +
        '<td>' + esc(priceText(plan)) + '</td>' +
        '<td>' + esc(enabledFeatures(plan.features).join(', ') || '—') + '</td>' +
        '<td><span class="pill ' + (plan.active ? 'found' : 'not_found') + '">' +
          (plan.active ? 'aktivní' : 'neaktivní') + '</span></td>' +
        '<td>' +
          '<button class="btn small" type="button" data-edit="' + esc(plan.code) + '">Upravit</button> ' +
          '<button class="btn ghost small" type="button" data-toggle="' + esc(plan.code) + '">' +
            (plan.active ? 'Deaktivovat' : 'Aktivovat') + '</button>' +
        '</td>' +
      '</tr>';
    }).join('');

    setText('#cenikInfo', state.plans.length
      ? state.plans.length + ' tarifů (ceny a limity jsou konfigurace, ne kód – kapitola 11.11).'
      : 'Ceník je prázdný – založte první tarif.');
  }

  function planByCode(code) {
    return state.plans.filter(function (plan) { return plan.code === code; })[0] || null;
  }

  /* --------------------------- editor tarifu (FR-68) ---------------------- */

  function openEditor(code) {
    var plan = code ? planByCode(code) : null;
    var limits = (plan && plan.limits) || {};
    var features = (plan && plan.features) || {};

    setText('#planEditorTitle', plan ? 'Úprava tarifu ' + plan.code : 'Nový tarif');
    $('#planCode').value = plan ? plan.code : '';
    $('#planCode').readOnly = !!plan;
    $('#planName').value = plan ? plan.name : '';
    $('#planAudience').value = plan ? plan.audience : 'b2b';
    $('#planPriceMonth').value = plan ? plan.price_month : 0;
    $('#planPriceYear').value = plan ? plan.price_year : 0;
    $('#planCurrency').value = plan ? plan.currency : 'CZK';
    $('#planSort').value = plan ? plan.sort : 100;
    $('#planActive').checked = plan ? !!plan.active : true;

    LIMIT_FIELDS.forEach(function (field) {
      var input = $('#limit_' + field.key);
      if (!input) return;
      var value = limits[field.key];
      input.value = value === null || value === undefined ? '' : value;
    });

    FEATURE_FIELDS.forEach(function (field) {
      var input = $('#feature_' + field.key);
      if (input) input.checked = features[field.key] === true;
    });

    show('#planEditor', true);
    if ($('#planCode') && !plan) $('#planCode').focus();
  }

  function collectEditor() {
    var limits = {};
    var features = {};

    LIMIT_FIELDS.forEach(function (field) {
      var input = $('#limit_' + field.key);
      if (input) limits[field.key] = parseLimit(input.value);
    });

    FEATURE_FIELDS.forEach(function (field) {
      var input = $('#feature_' + field.key);
      if (input) features[field.key] = !!input.checked;
    });

    var values = {
      code: $('#planCode') && $('#planCode').value,
      name: $('#planName') && $('#planName').value,
      audience: $('#planAudience') && $('#planAudience').value,
      price_month: $('#planPriceMonth') && $('#planPriceMonth').value,
      price_year: $('#planPriceYear') && $('#planPriceYear').value,
      currency: $('#planCurrency') && $('#planCurrency').value,
      sort: $('#planSort') && $('#planSort').value,
      active: $('#planActive') ? $('#planActive').checked : true
    };

    return buildPlanPayload(values, limits, features);
  }

  async function savePlan() {
    var payload = collectEditor();
    var existing = planByCode(payload.code_in);

    var invalidLimit = LIMIT_FIELDS.filter(function (field) {
      return Number.isNaN(payload.limits_in[field.key]);
    })[0];

    if (invalidLimit) {
      toast('Limit „' + invalidLimit.label +
        '“ musí být celé číslo nebo prázdné (bez omezení).', false);
      return;
    }

    var changes = existing
      ? diffPlan({ name: existing.name, audience: existing.audience,
          price_month: existing.price_month, price_year: existing.price_year,
          currency: existing.currency, active: existing.active,
          limits: existing.limits, features: existing.features }, payload)
      : [];

    var confirmed = await opts.confirm({
      title: existing ? 'Uložit změnu tarifu' : 'Založit tarif',
      text: existing
        ? 'Změny: ' + describeChanges(changes) +
          ' Změna se verzuje do historie ceníku; stávajícím firmám drží uzamčenou cenu.'
        : 'Vznikne nový tarif ' + payload.code_in +
          '. Ceny a limity jsou konfigurace (kapitola 11.11).',
      okLabel: existing ? 'Uložit změnu' : 'Založit tarif'
    });
    if (!confirmed) return;

    var result = await client().rpc('admin_save_plan', {
      code_in: payload.code_in,
      name_in: payload.name_in,
      audience_in: payload.audience_in,
      price_month_in: payload.price_month_in,
      price_year_in: payload.price_year_in,
      currency_in: payload.currency_in,
      limits_in: payload.limits_in,
      features_in: payload.features_in,
      active_in: payload.active_in,
      sort_in: payload.sort_in
    });

    if (result.error) {
      toast('Ceník se nepodařilo uložit: ' + errorMessage(result.error), false);
      return;
    }

    toast(existing ? 'Tarif uložen (změna je v historii ceníku).' : 'Tarif založen.');
    show('#planEditor', false);
    await load();
  }

  async function togglePlan(code) {
    var plan = planByCode(code);
    if (!plan) return;

    var result = await client().rpc('admin_save_plan', {
      code_in: plan.code,
      name_in: plan.name,
      audience_in: plan.audience,
      price_month_in: Number(plan.price_month || 0),
      price_year_in: Number(plan.price_year || 0),
      currency_in: plan.currency,
      limits_in: plan.limits || {},
      features_in: plan.features || {},
      active_in: !plan.active,
      sort_in: Number(plan.sort || 100)
    });

    if (result.error) {
      toast('Tarif se nepodařilo změnit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Tarif „' + plan.name + '“ je nyní ' + (plan.active ? 'neaktivní' : 'aktivní') + '.');
    await load();
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    var table = $('#cenikTable');
    if (table) {
      table.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-edit], button[data-toggle]');
        if (!button) return;

        if (button.dataset.edit) openEditor(button.dataset.edit);
        else togglePlan(button.dataset.toggle);
      });
    }

    [
      ['#btnPlanNew', function () { openEditor(null); }],
      ['#btnPlanSave', savePlan],
      ['#btnPlanCancel', function () { show('#planEditor', false); }],
      ['#btnCenikReload', load]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });
  }

  global.QrCenik = {
    LIMIT_FIELDS: LIMIT_FIELDS,
    FEATURE_FIELDS: FEATURE_FIELDS,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    loadHistory: loadHistory,
    renderPlans: renderPlans,
    openEditor: openEditor,
    savePlan: savePlan,
    togglePlan: togglePlan,
    parseLimit: parseLimit,
    limitsToText: limitsToText,
    enabledFeatures: enabledFeatures,
    priceText: priceText,
    buildPlanPayload: buildPlanPayload,
    diffPlan: diffPlan,
    describeChanges: describeChanges,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrCenik;
}
