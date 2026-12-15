/* QR-Čtečka – záložka „Platforma“ pro superadmina (FR-64 … FR-68)
   ---------------------------------------------------------------------------
   Kapitola 9.8 (modul H) a 11.12 (superadmin a správa firem):

     FR-64  přehled všech firem + souhrnné metriky platformy (i základ FR-69)
     FR-65  administrace firmy: stav, tarif s limity, uživatelé, inventury
     FR-66  správa uživatelů: role, deaktivace, reset hesla, opakovaná pozvánka
     FR-67  auditovaný vstup do firemních dat (podpůrná relace s důvodem)
     FR-68  správa ceníku (samostatná karta, app/lib/cenik.js)

   Zásada: superadmin **není** členem firmy. Metadata (název, IČO, stav, tarif,
   uživatelé) vidí pro přehled vždy; **data** firmy (majetek, skeny, inventury,
   audit) jen s otevřenou podpůrnou relací, která má povinný důvod, expiraci
   a je viditelná zákazníkovi (FR-67). */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var state = {
    companies: [],
    totals: null,
    selected: null,
    detail: null,
    supportMinutes: 60,
    health: null,
    runs: [],
    leads: []
  };

  var STATUS_LABEL = {
    pending: 'čeká na schválení',
    active: 'aktivní',
    suspended: 'pozastavená'
  };

  var USER_STATUS_LABEL = {
    invited: 'pozvaný',
    active: 'aktivní',
    disabled: 'deaktivovaný'
  };

  var ROLE_LABEL = {
    owner: 'majitel',
    accountant: 'účetní',
    inventorist: 'inventarizátor'
  };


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
    if (opts.toast) opts.toast(message, ok);
  }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function client() { return opts.getClient(); }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  function statusLabel(status) { return STATUS_LABEL[status] || status || '—'; }
  function userStatusLabel(status) { return USER_STATUS_LABEL[status] || status || '—'; }
  function roleLabel(role) { return ROLE_LABEL[role] || role || '—'; }

  function pillClass(status) {
    if (status === 'active') return 'found';
    if (status === 'pending') return 'moved';
    return 'not_found';
  }

  function formatDateTime(value) {
    if (!value) return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('cs-CZ');
  }

  /** Objem firmy pro přehled (FR-64: filtr i podle objemu). */
  function volumeLabel(company) {
    var c = company || {};
    return Number(c.items || 0) + ' kusů • ' + Number(c.users || 0) + ' uživatelů • ' +
      Number(c.inventories || 0) + ' inventur';
  }

  /** Filtr přehledu firem: hledaný text, stav, tarif a minimální objem (FR-64). */
  function matchesFilters(company, filters) {
    var f = filters || {};
    var c = company || {};
    var text = String(f.text || '').trim().toLowerCase();

    if (f.status && c.status !== f.status) return false;
    if (f.plan && c.plan_code !== f.plan) return false;
    if (f.minItems && Number(c.items || 0) < Number(f.minItems)) return false;

    if (!text) return true;
    return [c.name, c.ico, c.contact_email, c.plan_code, c.plan_name].some(function (value) {
      return String(value || '').toLowerCase().indexOf(text) !== -1;
    });
  }

  /** Souhrnné metriky platformy jednou větou (FR-64, základ FR-69). */
  function metricsLine(totals) {
    var t = totals || {};
    return Number(t.companies || 0) + ' firem (' + Number(t.b2b || 0) + ' B2B, ' +
      Number(t.b2c || 0) + ' B2C) • ' + Number(t.users || 0) + ' uživatelů • ' +
      Number(t.items || 0) + ' kusů majetku • ' + Number(t.inventories || 0) + ' inventur • ' +
      Number(t.scans || 0) + ' skenů' +
      (Number(t.pending || 0) ? ' • ' + Number(t.pending) + ' čeká na schválení' : '');
  }

  /** Popis podpůrné relace (FR-67). */
  function sessionLabel(session) {
    var s = session || {};
    var open = s.open ? 'otevřená' : (s.ended_at ? 'ukončená' : 'vypršelá');
    return open + ' • ' + (s.scope === 'write' ? 'zápis' : 'čtení') +
      ' • od ' + formatDateTime(s.started_at) + ' do ' + formatDateTime(s.expires_at) +
      ' • ' + (s.reason || '');
  }

  /* ------------------ provozní přehledy (FR-69) ---------------------------- */

  /** Velikost v bajtech čitelně (kB, MB, GB). */
  function formatBytes(bytes) {
    var value = Number(bytes || 0);
    if (!value) return '0 B';
    if (value < 1024) return value + ' B';
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' kB';
    if (value < 1024 * 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB';
    return (value / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  /** Provozní čísla platformy (FR-69). */
  function opsRows(totals) {
    var t = totals || {};
    return [
      { label: 'Aktivní firmy (30 dní)', value: Number(t.active_companies_30d || 0) },
      { label: 'Skenů (30 dní)', value: Number(t.scans_last_30d || 0) },
      { label: 'Skenů celkem', value: Number(t.scans || 0) },
      { label: 'Chybovost skenů', value: Number(t.error_rate || 0) + ' %' },
      { label: 'Neznámé kódy', value: Number(t.unknown_scans || 0) },
      { label: 'Úložiště', value: formatBytes(t.storage_bytes) },
      { label: 'MRR', value: Number(t.mrr || 0) + ' Kč' },
      { label: 'ARR (odhad)', value: Number(t.arr || 0) + ' Kč' },
      { label: 'Obnovení do 30 dní', value: Number(t.expiring_30d || 0) },
      { label: 'Předplatná', value: Number(t.monthly_subscriptions || 0) + ' měsíčních / ' +
        Number(t.yearly_subscriptions || 0) + ' ročních' },
      { label: 'Podpůrné vstupy (30 dní)', value: Number(t.support_visits_30d || 0) },
      { label: 'Exportů', value: Number(t.exports || 0) }
    ];
  }

  /** Provozní popis firmy jednou větou (FR-69). */
  function opsCompanyLine(company) {
    var c = company || {};
    var renewal = c.days_to_renewal === null || c.days_to_renewal === undefined
      ? 'bez období'
      : (Number(c.days_to_renewal) < 0
          ? 'období po konci (' + Math.abs(Number(c.days_to_renewal)) + ' dní)'
          : 'obnovení za ' + Number(c.days_to_renewal) + ' dní');

    return formatBytes(c.storage_bytes) + ' • skeny 30 dní: ' + Number(c.scans_30d || 0) +
      ' • neznámé kódy: ' + Number(c.unknown_scans || 0) +
      ' • ' + (c.period === 'yearly' ? 'ročně' : 'měsíčně') + ' • ' + renewal;
  }

  /* ------------------------------- načítání ------------------------------- */

  async function load() {
    var result = await client().rpc('admin_platform_overview', {});

    if (result.error) {
      setText('#platformInfo', 'Přehled se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    var data = result.data || {};
    state.companies = data.companies || [];
    state.totals = data.totals || {};

    setText('#platformMetrics', metricsLine(state.totals));
    renderPlanFilter();
    render();
    renderOps();

    /* Poptávky z business webu – vlastní chyba nesmí shodit přehled firem. */
    try {
      await loadLeads();
    } catch (error) {
      setText('#leadsInfo', 'Poptávky se nepodařilo načíst: ' + errorMessage(error));
    }

    /* Monitoring plánovače oznámení (FR-69) – vlastní chyba nesmí shodit
       celý přehled platformy. */
    try {
      await loadHealth();
    } catch (error) {
      setText('#notifyHealthInfo', 'Stav plánovače se nepodařilo načíst: ' +
        errorMessage(error));
    }
  }

  /* --------------------------- poptávky z webu ----------------------------- */

  var LEAD_KIND = { lead: 'poptávka', registration: 'registrace', contact: 'kontakt' };
  var LEAD_STATUS = {
    new: 'nová', contacted: 'kontaktováno', converted: 'převedeno', archived: 'archiv'
  };

  async function loadLeads() {
    var filter = ($('#leadsStatusFilter') && $('#leadsStatusFilter').value) || null;
    var result = await client().rpc('admin_leads_list', { status_in: filter, limit_in: 100 });
    if (result.error) throw result.error;

    state.leads = result.data || [];
    renderLeads();
  }

  function renderLeads() {
    var table = $('#leadsTable');
    var body = table && table.querySelector('tbody');
    if (!body) return;

    var fresh = state.leads.filter(function (l) { return l.status === 'new'; }).length;

    setText('#leadsInfo', state.leads.length + ' záznamů' + (fresh ? ' • ' + fresh + ' nových' : ''));
    show('#leadsEmpty', state.leads.length === 0);

    body.innerHTML = state.leads.map(function (lead) {
      var contact = esc(lead.email || '—') +
        (lead.name ? '<div class="muted small">' + esc(lead.name) + '</div>' : '') +
        (lead.phone ? '<div class="muted small">' + esc(lead.phone) + '</div>' : '');

      var company = lead.company ? '<div class="muted small">' + esc(lead.company) + '</div>' : '';
      if (lead.ico) company += '<div class="muted small">IČO ' + esc(lead.ico) + '</div>';

      var plan = lead.plan_code
        ? esc(lead.plan_code) + (lead.account_type ? ' (' + esc(String(lead.account_type).toUpperCase()) + ')' : '')
        : '—';

      var SERVICE_LABEL = {
        software: 'software', onsite: 'inventura na klíč', both: 'obojí', support: 'podpora'
      };
      var service = lead.service
        ? '<div><span class="pill moved">' + esc(SERVICE_LABEL[lead.service] || lead.service) + '</span></div>'
        : '';

      var message = lead.message ? esc(lead.message).slice(0, 160) : '—';

      var actions = ['new', 'contacted', 'converted', 'archived'].map(function (status) {
        if (status === lead.status) return '';
        return '<button class="btn ghost small" type="button" data-lead-status="' + status +
          '" data-lead="' + esc(lead.id) + '">' + esc(LEAD_STATUS[status]) + '</button>';
      }).join('');

      return '<tr>' +
        '<td>' + esc(formatDateTime(lead.created_at)) + '</td>' +
        '<td>' + esc(LEAD_KIND[lead.kind] || lead.kind) + '</td>' +
        '<td>' + contact + company + '</td>' +
        '<td>' + plan + service + '</td>' +
        '<td class="muted small">' + message + '</td>' +
        '<td><span class="pill ' + (lead.status === 'new' ? 'moved' :
          (lead.status === 'converted' ? 'found' : 'not_found')) + '">' +
          esc(LEAD_STATUS[lead.status] || lead.status) + '</span></td>' +
        '<td><div class="platform-actions">' + actions + '</div></td>' +
      '</tr>';
    }).join('');
  }

  async function setLeadStatus(leadId, status) {
    var result = await client().rpc('admin_set_lead_status', {
      lead_id: leadId,
      status_in: status
    });

    if (result.error) {
      toast('Stav poptávky nelze změnit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Stav poptávky změněn.');
    await loadLeads();
  }

  /** Provozní přehledy platformy (FR-69) – KPI a tabulka firem. */
  function renderOps() {
    var kpi = $('#opsKpi');
    if (kpi) {
      kpi.innerHTML = opsRows(state.totals).map(function (row) {
        return '<div class="kpi"><span class="kpi-value">' + esc(String(row.value)) +
          '</span><span class="kpi-label">' + esc(row.label) + '</span></div>';
      }).join('');
    }

    var body = $('#opsBody');
    if (body) {
      var rows = state.companies.slice().sort(function (a, b) {
        var av = a.days_to_renewal === null || a.days_to_renewal === undefined
          ? 9999 : Number(a.days_to_renewal);
        var bv = b.days_to_renewal === null || b.days_to_renewal === undefined
          ? 9999 : Number(b.days_to_renewal);
        return av - bv;
      });

      body.innerHTML = rows.map(function (company) {
        var renewal = company.days_to_renewal;
        var soon = renewal !== null && renewal !== undefined && Number(renewal) <= 30;

        return '<tr>' +
          '<td>' + esc(company.name) +
            '<div class="muted small">' + esc(company.plan_code || '—') + '</div></td>' +
          '<td>' + esc(opsCompanyLine(company)) + '</td>' +
          '<td>' + (soon ? '<span class="pill moved">' + Number(renewal) + ' dní</span>'
                         : esc(company.period_end || '—')) + '</td>' +
          '<td>' + esc(company.last_activity_at ? formatDateTime(company.last_activity_at)
                                                : '—') + '</td>' +
        '</tr>';
      }).join('');
    }

    setText('#opsInfo', 'Provozní přehledy platformy: úložiště, skeny, chybovost, ' +
      'aktivita a fakturační období. Souhrny neobsahují obsah firem.');
  }

  /* --------------- monitoring plánovače oznámení (FR-52, FR-69) ----------- */

  var RUN_STATUS_LABEL = {
    running: 'probíhá',
    ok: 'dokončeno',
    error: 'chyba'
  };

  function runStatusLabel(status) {
    return RUN_STATUS_LABEL[status] || status || '—';
  }

  /** Trvání v lidském tvaru (např. „12 s“ nebo „2 min 5 s“). */
  function durationText(ms) {
    var value = Number(ms);
    if (ms === null || ms === undefined || !isFinite(value) || value < 0) return '—';
    if (value < 1000) return value + ' ms';
    if (value < 60000) return Math.round(value / 1000) + ' s';
    return Math.floor(value / 60000) + ' min ' + Math.round((value % 60000) / 1000) + ' s';
  }

  /** Minuty v lidském tvaru (min → hodiny → dny) s českým skloňováním. */
  function minutesText(minutes) {
    var value = Number(minutes);
    var hours;
    var rest;
    var days;

    if (minutes === null || minutes === undefined || minutes === '' || !isFinite(value)) return '—';
    if (value < 60) return value + ' min';

    if (value < 1440) {
      hours = Math.floor(value / 60);
      rest = value % 60;
      return hours + ' h' + (rest ? ' ' + rest + ' min' : '');
    }

    days = Math.floor(value / 1440);
    return days + (days === 1 ? ' den' : days < 5 ? ' dny' : ' dní');
  }

  /** Verdikt stavu plánovače – z RPC, s rozumnou záložní hodnotou. */
  function healthVerdict(health) {
    var h = health || {};
    if (h.verdict) return h.verdict;
    return h.stalled ? 'Pozor: plánovač oznámení je zaseknutý.'
                     : 'Stav plánovače není k dispozici.';
  }

  /** Řádky souhrnu stavu plánovače (FR-69). */
  function healthRows(health) {
    var h = health || {};
    var runs = String(h.runs_24h || 0);

    if (Number(h.failed_runs_24h || 0) > 0) {
      runs += ' (' + h.failed_runs_24h + ' s chybou)';
    }

    return [
      { label: 'Stav', value: h.stalled ? 'zaseknutý' : 'v pořádku' },
      { label: 'Poslední běh', value: h.last_run_at ? formatDateTime(h.last_run_at) : 'nikdy' },
      { label: 'Od posledního běhu', value: minutesText(h.minutes_since_last_run) },
      { label: 'Běhů za 24 h', value: runs },
      { label: 'Ve frontě', value: String(h.pending || 0) + ' (' + Number(h.due || 0) + ' na řadě)' },
      { label: 'Nejstarší čekající', value: h.oldest_pending_minutes === null ||
          h.oldest_pending_minutes === undefined ? '—' : minutesText(h.oldest_pending_minutes) },
      { label: 'Odesláno za 24 h', value: String(h.sent_24h || 0) },
      { label: 'Limit pro zaseknutí', value: minutesText(h.threshold_minutes) }
    ];
  }

  /** Načte stav plánovače a jeho běhy (FR-69). */
  async function loadHealth() {
    var health = await client().rpc('notifications_health', { interval_minutes: 10 });
    if (health.error) {
      setText('#notifyHealthInfo', 'Stav plánovače se nepodařilo načíst: ' +
        errorMessage(health.error));
      return;
    }

    var runs = await client().rpc('notify_runs_list', { limit_in: 20 });
    state.health = health.data || {};
    state.runs = runs.error ? [] : (runs.data || []);
    renderHealth();
  }

  /** Vykreslí stav plánovače a tabulku běhů. */
  function renderHealth() {
    var h = state.health || {};

    setText('#notifyHealthInfo', healthVerdict(h));
    setText('#notifyHealthThreshold', minutesText(h.threshold_minutes));

    var warn = $('#notifyHealthWarn');
    if (warn) {
      warn.textContent = h.reason || '';
      warn.classList.toggle('hidden', !h.reason);
      warn.classList.toggle('warn', !!h.reason);
    }

    var kpi = $('#notifyHealthKpi');
    if (kpi) {
      kpi.innerHTML = healthRows(h).map(function (row) {
        return '<div class="kpi"><span class="kpi-value">' + esc(String(row.value)) +
          '</span><span class="kpi-label">' + esc(row.label) + '</span></div>';
      }).join('');
    }

    var body = $('#notifyRunsBody');
    if (body) {
      body.innerHTML = (state.runs || []).map(function (run) {
        return '<tr>' +
          '<td>' + esc(formatDateTime(run.started_at)) + '</td>' +
          '<td>' + esc(run.caller || '—') + '</td>' +
          '<td>' + esc(durationText(run.duration_ms)) + '</td>' +
          '<td><span class="pill ' + (run.status === 'error' ? 'not_found'
            : run.status === 'running' ? 'moved' : 'found') + '">' +
            esc(runStatusLabel(run.status)) + '</span>' +
            '<div class="muted small">' + Number(run.sent || 0) + ' odesláno, ' +
            Number(run.skipped || 0) + ' přeskočeno, ' + Number(run.failed || 0) + ' selhalo' +
            (run.error ? '<br>' + esc(run.error) : '') + '</div></td>' +
          '<td>' + esc(run.remaining_due === null || run.remaining_due === undefined
            ? '—' : String(run.remaining_due)) + '</td>' +
        '</tr>';
      }).join('');
    }

    show('#notifyRunsEmpty', (state.runs || []).length === 0);
  }

  /** Úklid starých běhů (retence provozních záznamů). */
  async function purgeRuns() {
    var ok = opts && opts.confirm
      ? await opts.confirm({
          title: 'Uklidit staré běhy plánovače?',
          text: 'Smažou se záznamy starší než 90 dní. Stav plánovače se tím nezmění.',
          okLabel: 'Uklidit'
        })
      : true;
    if (!ok) return;

    var result = await client().rpc('notify_runs_purge', { days_in: 90 });
    if (result.error) {
      toast('Úklid se nezdařil: ' + errorMessage(result.error), false);
      return;
    }

    toast((result.data || {}).message || 'Staré běhy uklizeny.');
    await loadHealth();
  }

  function renderPlanFilter() {
    var select = $('#platformPlanFilter');
    if (!select) return;

    var plans = {};
    state.companies.forEach(function (company) {
      if (company.plan_code) plans[company.plan_code] = company.plan_name || company.plan_code;
    });

    var keep = select.value;
    select.innerHTML = '<option value="">všechny tarify</option>' +
      Object.keys(plans).sort().map(function (code) {
        return '<option value="' + esc(code) + '">' + esc(plans[code]) + '</option>';
      }).join('');
    select.value = plans[keep] ? keep : '';
  }

  function filters() {
    return {
      text: ($('#platformFilter') && $('#platformFilter').value) || '',
      status: ($('#platformStatusFilter') && $('#platformStatusFilter').value) || '',
      plan: ($('#platformPlanFilter') && $('#platformPlanFilter').value) || '',
      minItems: Number(($('#platformVolumeFilter') && $('#platformVolumeFilter').value) || 0)
    };
  }

  function filtered() {
    var f = filters();
    return state.companies.filter(function (company) { return matchesFilters(company, f); });
  }

  function render() {
    var body = $('#platformTable') && $('#platformTable').querySelector('tbody');
    if (!body) return;

    var rows = filtered();
    var pending = state.companies.filter(function (c) { return c.status === 'pending'; }).length;

    setText('#platformInfo', state.companies.length + ' firem' +
      (pending ? ' • ' + pending + ' čeká na schválení' : '') +
      (rows.length !== state.companies.length ? ' • zobrazeno ' + rows.length : ''));

    show('#platformEmpty', rows.length === 0);

    body.innerHTML = rows.map(function (company) {
      var actions = [
        '<button class="btn small" type="button" data-detail="' + esc(company.id) + '">Detail</button>'
      ];

      if (company.status !== 'active') {
        actions.push('<button class="btn ghost small" data-status="active" data-id="' +
          esc(company.id) + '">Aktivovat</button>');
      }
      if (company.status !== 'suspended') {
        actions.push('<button class="btn ghost small" data-status="suspended" data-id="' +
          esc(company.id) + '">Pozastavit</button>');
      }

      return '<tr>' +
        '<td><strong>' + esc(company.name) + '</strong>' +
          '<div class="muted small">' + esc(company.contact_email || '—') +
          (company.open_support ? ' • <span class="pill moved">podpůrná relace</span>' : '') +
          '</div></td>' +
        '<td>' + esc(company.account_type === 'b2c' ? 'B2C' : 'B2B') +
          '<div class="muted small">' + esc(company.ico || 'bez IČO') + '</div></td>' +
        '<td>' + esc(company.plan_name || '—') +
          '<div class="muted small">' + esc(company.plan_code || '') +
          (company.period === 'yearly' ? ' • ročně' : '') + '</div></td>' +
        '<td>' + esc(volumeLabel(company)) +
          '<div class="muted small">poslední sken: ' +
          esc(company.last_scan_at ? formatDateTime(company.last_scan_at) : '—') + '</div></td>' +
        '<td>' + esc(company.created_at ? formatDateTime(company.created_at) : '—') + '</td>' +
        '<td><span class="pill ' + pillClass(company.status) + '">' +
          esc(statusLabel(company.status)) + '</span></td>' +
        '<td><div class="platform-actions">' + actions.join('') + '</div></td>' +
      '</tr>';
    }).join('');

    body.querySelectorAll('button[data-status]').forEach(function (button) {
      button.addEventListener('click', function () {
        changeStatus(button.getAttribute('data-id'), button.getAttribute('data-status'));
      });
    });

    body.querySelectorAll('button[data-detail]').forEach(function (button) {
      button.addEventListener('click', function () {
        openDetail(button.getAttribute('data-detail'));
      });
    });
  }

  /* -------------------- detail firmy (FR-65, FR-66, FR-67) ----------------- */

  async function openDetail(cid) {
    var result = await client().rpc('admin_company_detail', { cid: cid });

    if (result.error) {
      toast('Detail firmy se nepodařilo načíst: ' + errorMessage(result.error), false);
      return;
    }

    state.selected = cid;
    state.detail = result.data || {};
    renderDetail();
    show('#companyDetail', true);
    if ($('#companyDetail') && $('#companyDetail').scrollIntoView) {
      $('#companyDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function renderDetail() {
    var d = state.detail || {};
    var c = d.company || {};
    var sub = d.subscription || {};

    setText('#companyDetailTitle', c.name || 'Detail firmy');
    setText('#companyDetailMeta',
      (c.account_type === 'b2c' ? 'B2C' : 'B2B') + ' • IČO ' + (c.ico || '—') +
      ' • stav ' + statusLabel(c.status) + ' • registrace ' + formatDateTime(c.created_at) +
      (c.contact_email ? ' • ' + c.contact_email : ''));

    setText('#companyPlanInfo', sub.plan_name
      ? 'Tarif ' + sub.plan_name + ' (' + sub.plan_code + ') • ' +
        (sub.period === 'yearly' ? 'ročně' : 'měsíčně') + ' • stav ' + sub.status +
        ' • období do ' + (sub.current_period_end || '—') +
        (sub.price_locked ? ' • cena uzamčena ' + sub.price_locked.price_month + ' ' +
          (sub.price_locked.currency || 'CZK') + '/měsíc' : '') +
        ' • limity: ' + limitsText(sub.limits)
      : 'Firma zatím nemá přiřazený tarif.');

    renderPlanSelect(sub);
    renderUsers(d.users || []);
    renderInventories(d.inventories || []);
    renderSupport(d.support || []);
    renderAudit(d.audit || []);
  }

  function limitsText(limits) {
    var source = limits || {};
    var keys = Object.keys(source);
    if (!keys.length) return '—';
    return keys.map(function (key) {
      return key + ': ' + (source[key] === null ? 'bez omezení' : source[key]);
    }).join(', ');
  }

  function renderPlanSelect(sub) {
    var select = $('#companyPlanSelect');
    if (!select) return;

    var plans = state.detail.plans || [];
    var audience = (state.detail.company || {}).account_type;

    select.innerHTML = plans
      .filter(function (plan) { return plan.audience === audience && plan.active; })
      .map(function (plan) {
        return '<option value="' + esc(plan.code) + '"' +
          (sub && sub.plan_code === plan.code ? ' selected' : '') + '>' +
          esc(plan.name) + ' (' + esc(plan.code) + ') – ' + Number(plan.price_month) + ' ' +
          esc(plan.currency || 'CZK') + '/měsíc</option>';
      }).join('');

    var period = $('#companyPlanPeriod');
    if (period) period.value = (sub && sub.period) || 'monthly';
  }

  function renderUsers(users) {
    var body = $('#companyUsersBody');
    if (!body) return;

    body.innerHTML = users.map(function (user) {
      var roleOptions = ['owner', 'accountant', 'inventorist'].map(function (role) {
        return '<option value="' + role + '"' + (user.role === role ? ' selected' : '') + '>' +
          esc(roleLabel(role)) + '</option>';
      }).join('');

      /* FR-66: člen ve stavu `invited` čeká na schválení – tlačítko ho aktivuje.
         U `disabled` jde o opětovnou aktivaci, u `active` o deaktivaci. */
      var canActivate = user.status !== 'active';
      var actionStatus = canActivate ? 'active' : 'disabled';
      var actionLabel = canActivate ? 'Aktivovat' : 'Deaktivovat';
      var actionClass = user.status === 'invited' ? 'btn primary small' : 'btn ghost small';

      return '<tr>' +
        '<td>' + esc(user.display_name || '—') +
          '<div class="muted small">' + esc(user.email || '—') + '</div></td>' +
        '<td><select class="role-select" data-role-for="' + esc(user.user_id) + '">' +
          roleOptions + '</select></td>' +
        '<td><span class="pill ' + (user.status === 'active' ? 'found' :
          (user.status === 'disabled' ? 'not_found' : 'moved')) + '">' +
          esc(userStatusLabel(user.status)) + '</span></td>' +
        '<td>' + esc(formatDateTime(user.last_seen_at)) + '</td>' +
        '<td><div class="platform-actions">' +
          '<button class="' + actionClass + '" type="button" data-user-status="' +
            actionStatus + '" data-user="' +
            esc(user.user_id) + '">' +
            actionLabel + '</button>' +
          '<button class="btn ghost small" type="button" data-user-reset="' +
            esc(user.email || '') + '">Reset hesla</button>' +
          '<button class="btn ghost small" type="button" data-user-invite="' +
            esc(user.user_id) + '">Znovu pozvat</button>' +
        '</div></td>' +
      '</tr>';
    }).join('');

    show('#companyUsersEmpty', users.length === 0);
    setText('#companyUsersInfo', users.length + ' účtů ve firmě.');
  }

  function renderInventories(inventories) {
    var body = $('#companyInventoriesBody');
    if (!body) return;

    body.innerHTML = inventories.map(function (inv) {
      return '<tr>' +
        '<td>' + esc(inv.name) +
          '<div class="muted small">' + esc(inv.prefix || '') + '</div></td>' +
        '<td>' + esc(inv.status) + '</td>' +
        '<td>' + Number(inv.items || 0) + '</td>' +
        '<td>' + esc(formatDateTime(inv.approved_at || inv.submitted_at || inv.created_at)) +
          '</td>' +
      '</tr>';
    }).join('');

    show('#companyInventoriesEmpty', inventories.length === 0);
  }

  function renderSupport(sessions) {
    var body = $('#companySupportBody');
    if (!body) return;

    body.innerHTML = sessions.map(function (session) {
      return '<tr>' +
        '<td>' + esc(session.admin_name || '—') + '</td>' +
        '<td>' + esc(sessionLabel(session)) + '</td>' +
        '<td>' + (session.open
          ? '<button class="btn ghost small" type="button" data-end-session="' +
            esc(session.id) + '">Ukončit</button>'
          : '—') + '</td>' +
      '</tr>';
    }).join('');

    show('#companySupportEmpty', sessions.length === 0);

    var open = sessions.filter(function (s) { return s.open; })[0];
    setText('#companySupportInfo', open
      ? 'Přístup do dat firmy je OTEVŘENÝ (do ' + formatDateTime(open.expires_at) + ').'
      : 'Přístup do firemních dat je zavřený – pro čtení obsahu otevřete relaci s důvodem.');
    show('#companyDataOpen', !!open);
  }

  function renderAudit(entries) {
    var body = $('#companyAuditBody');
    if (!body) return;

    body.innerHTML = entries.map(function (entry) {
      return '<tr>' +
        '<td>' + esc(formatDateTime(entry.at)) + '</td>' +
        '<td>' + esc(entry.action) + '</td>' +
        '<td>' + esc(entry.entity || '') + '</td>' +
        '<td>' + esc(entry.actor_name || entry.actor_role || '—') + '</td>' +
        '<td>' + esc(entry.after ? JSON.stringify(entry.after) : '') + '</td>' +
      '</tr>';
    }).join('');

    show('#companyAuditEmpty', entries.length === 0);
  }

  /* ------------------------------ změna stavu ------------------------------ */

  async function changeStatus(id, status) {
    var company = state.companies.filter(function (c) { return c.id === id; })[0];
    if (!company) return;

    var confirmed = await opts.confirm({
      title: status === 'active' ? 'Aktivovat firmu' : 'Pozastavit firmu',
      text: 'Firma „' + company.name + '“ bude nastavena na stav „' +
        (STATUS_LABEL[status] || status) + '“. Změna se zapíše do auditu firmy.',
      okLabel: status === 'active' ? 'Aktivovat' : 'Pozastavit'
    });
    if (!confirmed) return;

    var result = await client().rpc('admin_set_company_status', {
      cid: id,
      status_in: status,
      note_in: null
    });

    if (result.error) {
      toast('Stav nelze změnit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Firma „' + company.name + '“ je nyní ' + (STATUS_LABEL[status] || status) + '.');
    await load();
  }

  /* --------------- tarif firmy a správa uživatelů (FR-65, FR-66) ----------- */

  async function changePlan() {
    if (!state.selected) return;

    var code = $('#companyPlanSelect') && $('#companyPlanSelect').value;
    var period = ($('#companyPlanPeriod') && $('#companyPlanPeriod').value) || 'monthly';
    if (!code) {
      toast('Vyberte tarif.', false);
      return;
    }

    var note = await opts.prompt({
      title: 'Změna tarifu firmy',
      text: 'Firma dostane tarif ' + code + ' (' + (period === 'yearly' ? 'ročně' : 'měsíčně') +
        '). Cena se firmě uzamkne (grandfathering) a změna se zapíše do auditu.',
      label: 'Důvod změny',
      placeholder: 'např. telefonická žádost zákazníka',
      okLabel: 'Změnit tarif',
      required: false
    });
    if (note === null) return;

    var result = await client().rpc('admin_set_company_plan', {
      cid: state.selected,
      plan_code_in: code,
      period_in: period,
      addons_in: [],
      note_in: note || null
    });

    if (result.error) {
      toast('Tarif se nepodařilo změnit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Tarif firmy změněn na ' + ((result.data || {}).plan_name || code) + '.');
    await openDetail(state.selected);
    await load();
  }

  async function setUserRole(userId, role) {
    var result = await client().rpc('admin_set_user_role', {
      user_id_in: userId,
      role_in: role,
      note_in: null,
      /* Uživatel může být členem více firem – měníme roli v této firmě (FR-55). */
      cid_in: state.selected || null
    });

    if (result.error) {
      toast('Role se nepodařilo změnit: ' + errorMessage(result.error), false);
      if (state.selected) await openDetail(state.selected);
      return;
    }

    toast('Role změněna na „' + roleLabel(role) + '“ (zapsáno do auditu).');
    if (state.selected) await openDetail(state.selected);
  }

  async function toggleUserStatus(userId, status) {
    var confirmed = await opts.confirm({
      title: status === 'disabled' ? 'Deaktivovat účet' : 'Aktivovat účet',
      text: status === 'disabled'
        ? 'Účet se deaktivuje – uživatel se nebude moci přihlásit. ' +
          'Změna se zapíše do auditu firmy.'
        : 'Účet se znovu aktivuje.',
      okLabel: status === 'disabled' ? 'Deaktivovat' : 'Aktivovat'
    });
    if (!confirmed) return;

    var result = await client().rpc('admin_set_user_status', {
      user_id_in: userId,
      status_in: status,
      note_in: null,
      cid_in: state.selected || null
    });

    if (result.error) {
      toast('Stav účtu se nepodařilo změnit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Stav účtu změněn.');
    if (state.selected) await openDetail(state.selected);
  }

  /** FR-66: reset hesla – odešle se standardní e-mail pro obnovu hesla. */
  async function resetPassword(email) {
    if (!email) {
      toast('Uživatel nemá e-mail.', false);
      return;
    }

    var confirmed = await opts.confirm({
      title: 'Reset hesla',
      text: 'Uživateli ' + email + ' přijde e-mail s odkazem pro nastavení nového hesla.',
      okLabel: 'Poslat odkaz'
    });
    if (!confirmed) return;

    /* Captcha je zapnutá u veřejného `/recover`, proto odkaz generujeme přes
       Edge Function s admin API (superadmin captchu neřeší). */
    var result = await client().functions.invoke('send-reset-email', {
      body: { email: email, redirect_to: window.location.origin + window.location.pathname }
    });

    if (result.error || (result.data && result.data.error)) {
      toast('Odkaz se nepodařilo odeslat: ' +
        errorMessage(result.error || (result.data && result.data.error)), false);
      return;
    }

    toast('Odkaz pro obnovu hesla odeslán na ' + email + '.');
  }

  /** FR-66: opakované zaslání pozvánky (e-mail posílá Edge Function). */
  async function resendInvite(userId) {
    var result = await client().functions.invoke('invite-member', {
      body: { user_id: userId }
    });

    if (result.error || (result.data && result.data.error)) {
      toast('Pozvánku se nepodařilo odeslat: ' +
        errorMessage(result.error || (result.data && result.data.error)), false);
      return;
    }

    toast('Pozvánka odeslána znovu na ' + ((result.data || {}).email || 'e-mail uživatele') + '.');
    if (state.selected) await openDetail(state.selected);
  }

  /* ------------------- podpůrná relace (FR-67) ----------------------------- */

  async function openSupport() {
    if (!state.selected) return;

    var minutes = Number(($('#supportMinutes') && $('#supportMinutes').value) || 60);
    var scope = ($('#supportScope') && $('#supportScope').value) || 'read';

    var reason = await opts.prompt({
      title: 'Otevřít podpůrnou relaci',
      text: 'Vstup do dat firmy je auditovaný a zákazník ho uvidí. ' +
        'Relace se sama ukončí za ' + minutes + ' minut.',
      label: 'Důvod vstupu (povinný, min. 5 znaků)',
      placeholder: 'např. kontrola importu na žádost zákazníka',
      okLabel: 'Otevřít relaci',
      required: true
    });
    if (reason === null) return;

    var result = await client().rpc('support_access_start', {
      cid: state.selected,
      reason_in: reason,
      minutes_in: minutes,
      scope_in: scope
    });

    if (result.error) {
      toast('Relaci se nepodařilo otevřít: ' + errorMessage(result.error), false);
      return;
    }

    toast('Podpůrná relace otevřena do ' + formatDateTime((result.data || {}).expires_at) + '.');
    await openDetail(state.selected);
    await load();
  }

  async function endSupport(sessionId) {
    var result = await client().rpc('support_access_end', { session_id: sessionId });

    if (result.error) {
      toast('Relaci se nepodařilo ukončit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Podpůrná relace ukončena – přístup do dat firmy je zavřený.');
    if (state.selected) await openDetail(state.selected);
    await load();
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnPlatformReload', load],
      ['#btnOpsReload', load],
      ['#btnNotifyHealthReload', function () {
        loadHealth().catch(function (error) {
          toast('Stav plánovače se nepodařilo načíst: ' + errorMessage(error), false);
        });
      }],
      ['#btnNotifyRunsPurge', function () {
        purgeRuns().catch(function (error) {
          toast('Úklid se nezdařil: ' + errorMessage(error), false);
        });
      }],
      ['#btnCompanyDetailClose', function () {
        show('#companyDetail', false);
        state.selected = null;
      }],
      ['#btnCompanyPlanSave', changePlan],
      ['#btnSupportOpen', openSupport],
      ['#btnCompanyDetailReload', function () {
        if (state.selected) openDetail(state.selected);
      }]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    ['#platformFilter', '#platformVolumeFilter'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.addEventListener('input', render);
    });

    ['#platformStatusFilter', '#platformPlanFilter'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.addEventListener('change', render);
    });

    /* Poptávky z webu */
    var leadsReload = $('#btnLeadsReload');
    if (leadsReload) {
      leadsReload.addEventListener('click', function () {
        loadLeads().catch(function (error) {
          setText('#leadsInfo', 'Poptávky se nepodařilo načíst: ' + errorMessage(error));
        });
      });
    }

    var leadsFilter = $('#leadsStatusFilter');
    if (leadsFilter) {
      leadsFilter.addEventListener('change', function () {
        loadLeads().catch(function (error) {
          setText('#leadsInfo', 'Poptávky se nepodařilo načíst: ' + errorMessage(error));
        });
      });
    }

    var leadsTable = $('#leadsTable');
    if (leadsTable) {
      leadsTable.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-lead-status]');
        if (!button) return;
        setLeadStatus(button.getAttribute('data-lead'), button.getAttribute('data-lead-status'));
      });
    }

    var detail = $('#companyDetail');
    if (detail) {
      detail.addEventListener('change', function (event) {
        var select = event.target.closest('select[data-role-for]');
        if (!select) return;
        setUserRole(select.getAttribute('data-role-for'), select.value);
      });

      detail.addEventListener('click', function (event) {
        var button = event.target.closest(
          'button[data-user-status], button[data-user-reset], button[data-user-invite], ' +
          'button[data-end-session]');
        if (!button) return;

        if (button.dataset.userStatus) {
          toggleUserStatus(button.dataset.user, button.dataset.userStatus);
        } else if (button.dataset.userReset) {
          resetPassword(button.dataset.userReset);
        } else if (button.dataset.userInvite) {
          resendInvite(button.dataset.userInvite);
        } else if (button.dataset.endSession) {
          endSupport(button.dataset.endSession);
        }
      });
    }
  }

  global.QrPlatforma = {
    STATUS_LABEL: STATUS_LABEL,
    USER_STATUS_LABEL: USER_STATUS_LABEL,
    ROLE_LABEL: ROLE_LABEL,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    render: render,
    renderOps: renderOps,
    loadHealth: loadHealth,
    renderHealth: renderHealth,
    purgeRuns: purgeRuns,
    healthRows: healthRows,
    healthVerdict: healthVerdict,
    minutesText: minutesText,
    durationText: durationText,
    runStatusLabel: runStatusLabel,
    formatBytes: formatBytes,
    opsRows: opsRows,
    opsCompanyLine: opsCompanyLine,
    changeStatus: changeStatus,
    openDetail: openDetail,
    changePlan: changePlan,
    setUserRole: setUserRole,
    toggleUserStatus: toggleUserStatus,
    resetPassword: resetPassword,
    resendInvite: resendInvite,
    openSupport: openSupport,
    endSupport: endSupport,
    statusLabel: statusLabel,
    userStatusLabel: userStatusLabel,
    roleLabel: roleLabel,
    volumeLabel: volumeLabel,
    matchesFilters: matchesFilters,
    metricsLine: metricsLine,
    sessionLabel: sessionLabel,
    limitsText: limitsText,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrPlatforma;
}

