/* QR-Čtečka – záložka „Přehled“: nástěnka firmy a audit (FR-50, FR-51)
   ---------------------------------------------------------------------------
   Nástěnka (FR-51) ukazuje stav inventur, nenalezený majetek, blížící se
   termíny a aktivitu; upozornění počítá server (RPC `company_dashboard`).
   Audit (FR-50) umí filtry (akce, entita, uživatel, období), stránkování
   a export zobrazených záznamů do CSV – data dodává RPC `company_audit`.

   Čisté funkce (popisky, procenta, CSV sloupce auditu) testuje
   tests/unit/prehled.test.js. */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var companyIdCache = null;
  var state = {
    dashboard: null,
    audit: [],
    auditTotal: 0,
    auditOffset: 0,
    auditLimit: 50,
    filters: {}
  };

  var INV_STATUS_LABEL = {
    draft: 'připravuje se',
    qr_generated: 'QR kódy vytvořeny',
    grouped: 'skupiny vytvořeny',
    in_progress: 'QR validace',
    submitted: 'čeká na schválení',
    approved: 'schváleno',
    rejected: 'vráceno k doplnění',
    archived: 'archivováno'
  };

  var STATE_LABEL = {
    found: 'nalezeno',
    not_found: 'nenalezeno',
    moved: 'přemístěno',
    surplus: 'přebytek',
    pending: 'nevyhodnoceno'
  };

  var AUDIT_COLUMNS = [
    { key: 'at', label: 'Kdy' },
    { key: 'action', label: 'Akce' },
    { key: 'entity', label: 'Entita' },
    { key: 'entity_id', label: 'ID záznamu' },
    { key: 'actor_name', label: 'Kdo' },
    { key: 'actor_role', label: 'Role' },
    { key: 'after', label: 'Data' }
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

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  function toast(message, ok) {
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  function invStatusLabel(status) { return INV_STATUS_LABEL[status] || status || '—'; }
  function stateLabel(state) { return STATE_LABEL[state] || state || '—'; }

  /** CSS třída upozornění podle závažnosti (FR-51). */
  function alertClass(level) {
    return level === 'err' ? 'err' : (level === 'warn' ? 'warn' : 'ok');
  }

  /** Procento vyhodnocených kusů inventury (FR-51). */
  function progressPercent(inventory) {
    var inv = inventory || {};
    var total = Number(inv.items || 0);
    if (!total) return 0;

    return Math.round(((total - Number(inv.pending || 0)) / total) * 100);
  }

  /** Řádky klíčových čísel nástěnky. */
  function kpiRows(dashboard) {
    var d = dashboard || {};
    var items = d.items || {};
    var invs = d.inventories || {};
    var act = d.activity || {};
    var byStatus = invs.by_status || {};
    var byState = items.by_state || {};

    return [
      { label: 'Kusů majetku', value: Number(items.total || 0) },
      { label: 'Nalezeno', value: Number(byState.found || 0) },
      { label: 'Nenalezeno', value: Number(items.not_found || 0) },
      { label: 'Individuálně ověřovaných', value: Number(items.individual_only || 0) },
      { label: 'Inventur celkem', value: Number(invs.total || 0) },
      { label: 'Ke schválení', value: Number(byStatus.submitted || 0) },
      { label: 'Archivováno', value: Number(byStatus.archived || 0) },
      { label: 'Skenů za 7 dní', value: Number(act.scans_7d || 0) },
      { label: 'Uživatelů', value: Number(act.users || 0) }
    ];
  }

  /** Popis aktivity firmy jednou větou (FR-51). */
  function activityLine(activity) {
    var a = activity || {};
    var last = a.last_scan_at ? new Date(a.last_scan_at).toLocaleString('cs-CZ') : '—';

    return 'Skenů za 7 dní: ' + Number(a.scans_7d || 0) +
      ' • za 30 dní: ' + Number(a.scans_30d || 0) +
      ' • poslední sken: ' + last +
      ' • aktivních uživatelů za 30 dní: ' + Number(a.active_users_30d || 0) + '/' +
      Number(a.users || 0) +
      ' • exportů: ' + Number(a.exports || 0) +
      ' • podpůrných vstupů: ' + Number(a.support_visits || 0);
  }

  /** Sloupce CSV pro export auditu (FR-50). */
  function auditColumns() { return AUDIT_COLUMNS; }

  /** Řádky auditu pro CSV – datová část se serializuje do textu. */
  function auditRows(entries) {
    return (entries || []).map(function (entry) {
      return {
        at: entry.at,
        action: entry.action,
        entity: entry.entity,
        entity_id: entry.entity_id,
        actor_name: entry.actor_name,
        actor_role: entry.actor_role,
        after: entry.after ? JSON.stringify(entry.after) : ''
      };
    });
  }

  /* ------------------------------- načítání ------------------------------- */

  function formatDateTime(value) {
    if (!value) return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('cs-CZ');
  }

  async function currentCompanyId() {
    if (companyIdCache) return companyIdCache;

    var user = (opts.user && opts.user()) || {};
    if (!user.id) return null;

    var result = await client().from('profiles')
      .select('company_id').eq('user_id', user.id).maybeSingle();

    if (result.error || !result.data) return null;
    companyIdCache = result.data.company_id;
    return companyIdCache;
  }

  async function load() {
    await loadDashboard();
    await loadAudit(true);
    await loadNotifications();
  }

  async function loadDashboard() {
    var companyId = await currentCompanyId();
    if (!companyId) return;

    var result = await client().rpc('company_dashboard', { cid: companyId });
    if (result.error) {
      setText('#dashboardInfo', 'Nástěnku se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    state.dashboard = result.data || {};
    renderDashboard();
  }

  async function loadAudit(reset) {
    var companyId = await currentCompanyId();
    if (!companyId) return;

    if (reset) state.auditOffset = 0;

    var filters = collectFilters();
    filters.limit = state.auditLimit;
    filters.offset = state.auditOffset;

    var result = await client().rpc('company_audit', { cid: companyId, filters_in: filters });
    if (result.error) {
      toast('Audit se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    var data = result.data || {};
    state.auditTotal = Number(data.total || 0);
    state.audit = reset ? (data.entries || []) : state.audit.concat(data.entries || []);

    renderFilterOptions(data);
    renderAudit();
  }

  /* ------------------------------ vykreslení ------------------------------ */

  function renderDashboard() {
    var d = state.dashboard || {};
    var company = d.company || {};
    var alerts = d.alerts || [];

    setText('#dashboardInfo', (company.name || '—') +
      (company.plan_name ? ' • tarif ' + company.plan_name : '') +
      ' • ' + (company.account_type === 'b2c' ? 'B2C' : 'B2B') +
      ' • stav ' + (company.status || '—'));

    var alertsBox = $('#dashboardAlerts');
    if (alertsBox) {
      alertsBox.innerHTML = alerts.length
        ? alerts.map(function (alert) {
            return '<p class="banner ' + alertClass(alert.level) + ' small">' +
              esc(alert.text) + '</p>';
          }).join('')
        : '<p class="banner ok small">Vše v pořádku – žádná upozornění.</p>';
    }

    var kpi = $('#dashboardKpi');
    if (kpi) {
      kpi.innerHTML = kpiRows(d).map(function (row) {
        return '<div class="kpi"><span class="kpi-value">' + Number(row.value) +
          '</span><span class="kpi-label">' + esc(row.label) + '</span></div>';
      }).join('');
    }

    setText('#dashboardActivity', activityLine(d.activity));

    var open = (d.inventories || {}).open || [];
    var body = $('#dashboardOpenBody');
    if (body) {
      body.innerHTML = open.map(function (inv) {
        return '<tr>' +
          '<td>' + esc(inv.name) + '</td>' +
          '<td>' + esc(invStatusLabel(inv.status)) + '</td>' +
          '<td>' + Number(inv.items || 0) + '</td>' +
          '<td>' + Number(inv.pending || 0) + '</td>' +
          '<td>' + Number(inv.not_found || 0) + '</td>' +
          '<td>' + progressPercent(inv) + ' %</td>' +
          '<td>' + Number(inv.age_days || 0) + ' dní</td>' +
        '</tr>';
      }).join('');
    }

    show('#dashboardOpenEmpty', open.length === 0);
  }

  function fillSelect(sel, values, allLabel) {
    var select = $(sel);
    if (!select) return;

    var keep = select.value;
    select.innerHTML = '<option value="">' + esc(allLabel) + '</option>' +
      values.map(function (value) {
        return '<option value="' + esc(value) + '">' + esc(value) + '</option>';
      }).join('');

    if (values.indexOf(keep) !== -1) select.value = keep;
  }

  function renderFilterOptions(data) {
    fillSelect('#auditActionFilter', data.actions || [], 'všechny akce');
    fillSelect('#auditEntityFilter', data.entities || [], 'všechny entity');

    var actorSelect = $('#auditActorFilter');
    if (!actorSelect) return;

    var keep = actorSelect.value;
    var actors = (data.actors || []).filter(function (a) { return a && a.id; });
    actorSelect.innerHTML = '<option value="">všichni uživatelé</option>' +
      actors.map(function (actor) {
        return '<option value="' + esc(actor.id) + '">' + esc(actor.name || actor.id) + '</option>';
      }).join('');
    actorSelect.value = keep;
  }

  function renderAudit() {
    var body = $('#auditBody');
    if (!body) return;

    body.innerHTML = state.audit.map(function (entry) {
      return '<tr>' +
        '<td>' + esc(formatDateTime(entry.at)) + '</td>' +
        '<td>' + esc(entry.action) + '</td>' +
        '<td>' + esc(entry.entity || '') +
          '<div class="muted small">' + esc(String(entry.entity_id || '').slice(0, 12)) +
          '</div></td>' +
        '<td>' + esc(entry.actor_name || '—') +
          '<div class="muted small">' + esc(entry.actor_role || '') + '</div></td>' +
        '<td>' + esc(entry.after ? JSON.stringify(entry.after) : '') + '</td>' +
      '</tr>';
    }).join('');

    show('#auditEmpty', state.audit.length === 0);
    setText('#auditInfo', state.audit.length + ' z ' + state.auditTotal + ' záznamů auditu' +
      (state.audit.length < state.auditTotal ? ' (načíst lze další)' : ''));

    show('#btnAuditMore', state.audit.length < state.auditTotal);
  }

  /* ------------------- oznámení (FR-52) ------------------------------- */

  /**
   * Odešle čekající e-mailová oznámení (outbox plní trigger na serveru).
   * Volá se po odeslání ke schválení a po schválení/vrácení inventury;
   * když poskytovatel e-mailů není nakonfigurovaný, označí se zprávy jako
   * přeskočené a v přehledu je vidět proč.
   */
  async function sendPending(silent) {
    try {
      var result = await client().functions.invoke('send-notifications', { body: {} });
      var data = result.data || {};

      if (result.error || data.error) {
        if (!silent) {
          toast('Oznámení se nepodařilo odeslat: ' +
            errorMessage(result.error || data.error), false);
        }
        return null;
      }

      if (!silent) {
        toast('Oznámení: odesláno ' + Number(data.sent || 0) +
          ', přeskočeno ' + Number(data.skipped || 0) +
          ', chyb ' + Number(data.failed || 0) + '.');
      }

      await loadNotifications();
      return data;
    } catch (error) {
      if (!silent) toast('Oznámení se nepodařilo odeslat: ' + errorMessage(error), false);
      return null;
    }
  }

  async function loadNotifications() {
    var companyId = await currentCompanyId();
    if (!companyId) return;

    var result = await client().rpc('company_notifications', { cid: companyId, limit_in: 15 });
    if (result.error) {
      setText('#notifyInfo', 'Oznámení se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    var data = result.data || {};
    state.notifications = data.entries || [];

    setText('#notifyInfo', 'Oznámení: ' + Number(data.sent || 0) + ' odesláno, ' +
      Number(data.pending || 0) + ' čeká (' + Number(data.due || 0) + ' na řadě), ' +
      Number(data.failed || 0) + ' neúspěšných' +
      (Number(data.retried || 0) ? ', ' + Number(data.retried) + ' se opakuje' : '') + '.');

    var body = $('#notifyBody');
    if (body) {
      body.innerHTML = state.notifications.map(function (entry) {
        var attempts = Number(entry.attempts || 0);
        return '<tr>' +
          '<td>' + esc(formatDateTime(entry.created_at)) + '</td>' +
          '<td>' + esc(kindLabel(entry.kind)) +
            '<div class="muted small">' + esc(entry.inventory_name || '') + '</div></td>' +
          '<td>' + esc(entry.to_name || '') +
            '<div class="muted small">' + esc(entry.to_email) + '</div></td>' +
          '<td>' + esc(entry.subject) + '</td>' +
          '<td><span class="pill ' + statusPill(entry.status) + '">' +
            esc(notifyStatusLabel(entry.status)) + '</span>' +
            (attempts ? '<div class="muted small">pokusů: ' + attempts + '</div>' : '') +
            (entry.error ? '<div class="muted small">' + esc(entry.error) + '</div>' : '') +
          '</td>' +
        '</tr>';
      }).join('');
    }

    show('#notifyEmpty', state.notifications.length === 0);
    show('#btnNotifySend', Number(data.due || 0) > 0);
    /* Vrácení do fronty má smysl, když něco selhalo nebo bylo přeskočeno. */
    show('#btnNotifyRequeue', Number(data.failed || 0) > 0);
  }

  /**
   * Vrátí neúspěšné a přeskočené zprávy do fronty (FR-52). Používá se po
   * nastavení SMTP – dřív zůstaly zprávy ve stavu „přeskočeno“ navždy.
   */
  async function requeueNotifications() {
    var companyId = await currentCompanyId();
    if (!companyId) return null;

    var result = await client().rpc('notifications_requeue', {
      cid: companyId, only_status: null
    });
    if (result.error) {
      toast('Vrácení do fronty se nezdařilo: ' + errorMessage(result.error), false);
      return null;
    }

    toast((result.data || {}).message || 'Zprávy vráceny do fronty.', true);
    await loadNotifications();
    return result.data;
  }

  /** Popisek druhu oznámení (FR-52). */
  function kindLabel(kind) {
    var labels = {
      submitted: 'odesláno ke schválení',
      approved: 'schváleno',
      rejected: 'vráceno k doplnění',
      limit: 'limit tarifu',
      invited: 'pozvánka',
      company_approved: 'firma aktivována',
      company_suspended: 'firma pozastavena',
      commission: 'provize / vyúčtování',
      due_digest: 'termíny k vyřízení'
    };
    return labels[kind] || kind || '—';
  }

  function notifyStatusLabel(status) {
    var labels = { pending: 'čeká', sent: 'odesláno', failed: 'chyba', skipped: 'přeskočeno' };
    return labels[status] || status || '—';
  }

  function statusPill(status) {
    if (status === 'sent') return 'found';
    if (status === 'pending') return 'moved';
    return 'not_found';
  }

  /* -------------------------------- ovládání ------------------------------- */

  function collectFilters() {
    var from = ($('#auditFrom') && $('#auditFrom').value) || '';
    var to = ($('#auditTo') && $('#auditTo').value) || '';

    return {
      action: ($('#auditActionFilter') && $('#auditActionFilter').value) || '',
      entity: ($('#auditEntityFilter') && $('#auditEntityFilter').value) || '',
      actor_id: ($('#auditActorFilter') && $('#auditActorFilter').value) || '',
      from: from ? new Date(from).toISOString() : '',
      to: to ? new Date(to + 'T23:59:59').toISOString() : ''
    };
  }

  /** Export zobrazených záznamů auditu do CSV (FR-50 – plný audit s exportem). */
  function exportAudit() {
    if (!state.audit.length) {
      toast('Nejsou načtené žádné záznamy k exportu.', false);
      return;
    }

    if (!global.QrExport) {
      toast('Modul exportu se nenačetl.', false);
      return;
    }

    var csv = global.QrExport.toCsv(auditColumns(), auditRows(state.audit), ';');
    global.QrExport.downloadCsv(csv, 'audit-' + new Date().toISOString().slice(0, 10) + '.csv');
    toast('Export auditu stažen (' + state.audit.length + ' záznamů).');
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnDashboardReload', load],
      ['#btnAuditReload', function () { loadAudit(true); }],
      ['#btnAuditExport', exportAudit],
      ['#btnNotifySend', function () { sendPending(false); }],
      ['#btnNotifyRequeue', requeueNotifications],
      ['#btnNotifyReload', loadNotifications],
      ['#btnAuditMore', function () {
        state.auditOffset = state.audit.length;
        loadAudit(false);
      }]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    ['#auditActionFilter', '#auditEntityFilter', '#auditActorFilter', '#auditFrom', '#auditTo']
      .forEach(function (sel) {
        var el = $(sel);
        if (el) el.addEventListener('change', function () { loadAudit(true); });
      });
  }

  global.QrPrehled = {
    INV_STATUS_LABEL: INV_STATUS_LABEL,
    STATE_LABEL: STATE_LABEL,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    loadDashboard: loadDashboard,
    loadAudit: loadAudit,
    loadNotifications: loadNotifications,
    sendPending: sendPending,
    requeueNotifications: requeueNotifications,
    exportAudit: exportAudit,
    kindLabel: kindLabel,
    notifyStatusLabel: notifyStatusLabel,
    statusPill: statusPill,
    invStatusLabel: invStatusLabel,
    stateLabel: stateLabel,
    alertClass: alertClass,
    progressPercent: progressPercent,
    kpiRows: kpiRows,
    activityLine: activityLine,
    auditColumns: auditColumns,
    auditRows: auditRows,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrPrehled;
}

/* Oznámení (FR-52) – tenké rozhraní pro ostatní moduly: po odeslání ke
   schválení, schválení nebo vrácení se čekající e-maily rovnou odešlou. */
(function (global) {
  global.QrNotify = {
    send: function (silent) {
      if (global.QrPrehled && global.QrPrehled.sendPending) {
        return global.QrPrehled.sendPending(silent !== false);
      }
      return Promise.resolve(null);
    },
    load: function () {
      if (global.QrPrehled && global.QrPrehled.loadNotifications) {
        return global.QrPrehled.loadNotifications();
      }
      return Promise.resolve(null);
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
