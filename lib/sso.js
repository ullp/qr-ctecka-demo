/* QR-Čtečka – firemní přihlášení SSO (FR-10)
   ---------------------------------------------------------------------------
   Kapitola 9.6 (modul F) a 12.3 (SSO od tarifu Velká).

   Tok:
     1) Na přihlašovací stránce se podle zadaného e-mailu (nebo domény) zjistí
        RPC `sso_domain_lookup`, zda doména používá firemní přihlášení. Když ano,
        nabídne se „Přihlásit se firemním účtem“ → `auth.signInWithSSO`.
     2) Po návratu z poskytovatele identity se aplikace zeptá RPC `sso_pending`.
        Když je uživatel mimo firmu, nabídne dokončení připojení (`sso_join`).
     3) Majitel firmy s tarifem Velká nastavuje SSO v záložce Tým. Providera
        v Supabase Auth zakládá Edge Function `sso-admin` (servisní role).

   Čisté funkce (doména z e-mailu, popis stavu, kontrola metadat) testuje
   tests/unit/sso.test.js. */
'use strict';

(function (global) {
  var SUPPORTED_ROLES = ['inventorist', 'accountant'];

  var opts = null;
  var bound = false;
  var state = {
    status: null,      /* odpověď sso_status */
    engine: null,      /* odpověď Edge Function „check“ */
    lookup: null,      /* poslední zjištění podle domény */
    pending: null,     /* čekající připojení po SSO */
    busy: false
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
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Doména z e-mailu nebo ze samotné domény (FR-10). */
  function domainOf(value) {
    var text = String(value == null ? '' : value).trim().toLowerCase();
    if (!text) return '';
    var at = text.indexOf('@');
    return at >= 0 ? text.slice(at + 1).trim() : text;
  }

  /** Vypadá vstup jako doména? (jen orientační kontrola pro UI) */
  function looksLikeDomain(value) {
    var dom = domainOf(value);
    return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(dom);
  }

  /** Lze zadat SSO nastavení? (tarif + majitel) */
  function canConfigure(status, role) {
    return Boolean(status && status.allowed) && role === 'owner';
  }

  /** Popis stavu pro majitele (FR-10). */
  function statusText(status, engineEnabled) {
    if (!status) return 'Zjišťuji stav…';
    if (!status.allowed) {
      return 'Firemní přihlášení (SSO) je součástí tarifu Velká organizace.';
    }
    if (!status.configured) {
      return 'SSO zatím není nastavené. Zadejte doménu a metadata poskytovatele identity.';
    }
    if (status.status === 'disabled') return 'SSO je vypnuté.';
    return 'SSO je nastavené pro doménu ' + status.domain + '.';
  }

  /** Co je potřeba ještě doplnit, aby šlo SSO nastavit. */
  function missingForSetup(form) {
    var f = form || {};
    var missing = [];
    if (!looksLikeDomain(f.domain)) missing.push('doména firmy');
    if (!String(f.metadata_url || '').trim() && !String(f.metadata_xml || '').trim()) {
      missing.push('metadata poskytovatele identity (odkaz nebo XML)');
    }
    return missing;
  }

  /** Vypadají texty jako SAML metadata? (stejná kontrola jako na serveru) */
  function looksLikeMetadata(text) {
    return String(text || '').indexOf('EntityDescriptor') >= 0;
  }

  /** Souhrn pro přehled (FR-10). */
  function summaryRows(status) {
    if (!status) return [];
    var rows = [
      ['Doména', status.domain || '—'],
      ['Výchozí role nových členů', roleLabel(status.default_role)],
      ['Automatické připojení', status.auto_join ? 'ano' : 'ne (jen pozvánkou)'],
      ['Vynucené přihlášení', status.enforce ? 'ano' : 'ne'],
      ['Poskytovatel identity', status.provider_id ? 'nastaven' : '—'],
      ['SP metadata pro IdP', status.sp_metadata_path || '—']
    ];
    if (status.metadata_url) rows.splice(1, 0, ['Metadata IdP', status.metadata_url]);
    return rows;
  }

  function roleLabel(role) {
    var map = { owner: 'majitel', accountant: 'účetní', inventorist: 'inventarizátor' };
    return map[role] || role || '—';
  }

  /** Hláška po připojení k firmě (FR-10). */
  function joinMessage(result) {
    var r = result || {};
    if (r.already_member) return 'Už jste členem firmy ' + (r.company || '') + '.';
    return 'Byli jste připojeni k firmě ' + (r.company || '') +
      ' s rolí ' + roleLabel(r.role) + '.';
  }

  /* --------------------------- přihlášení --------------------------------- */

  /** Zjistí, zda doména používá firemní SSO (i bez přihlášení). */
  async function lookupDomain(value) {
    if (!value) return null;
    var result = await client().rpc('sso_domain_lookup', { value_in: value });
    if (result.error) return null;
    state.lookup = result.data;
    return result.data;
  }

  /** Přesměruje na poskytovatele identity firmy (FR-10). */
  async function signInWithSso(value) {
    var dom = domainOf(value);
    if (!dom) throw new Error('Zadejte prosím firemní e-mail nebo doménu.');

    await opts.loadSdk();
    var result = await client().auth.signInWithSSO({
      domain: dom,
      options: { redirectTo: global.location.origin + global.location.pathname }
    });

    if (result.error) {
      throw new Error('Firemní přihlášení se nezdařilo: ' + result.error.message +
        ' (SAML engine musí být zapnutý v projektu Supabase.)');
    }
    if (!result.data || !result.data.url) {
      throw new Error('Poskytovatel firemního přihlášení nevrátil adresu pro přesměrování.');
    }

    global.location.href = result.data.url;
    return result.data.url;
  }

  /** Po přihlášení: čeká uživatele připojení k firmě? (FR-10) */
  async function checkPending() {
    var result = await client().rpc('sso_pending');
    if (result.error) return null;
    state.pending = result.data;
    return result.data;
  }

  /** Dokončí připojení SSO uživatele k firmě (FR-10). */
  async function joinCompany() {
    var result = await client().rpc('sso_join', { cid: null });
    if (result.error) throw new Error(errorMessage(result.error));
    state.pending = null;
    return result.data;
  }

  /* ------------------------- přihlašovací stránka -------------------------- */

  /** Při psaní do přihlášení zjistí, zda doména používá firemní SSO. */
  async function handleLoginInput(value) {
    if (!opts || !opts.cloud) return null;

    var dom = domainOf(value);
    show('#ssoLoginBox', false);

    if (!looksLikeDomain(dom)) return null;

    var info;
    try {
      info = await lookupDomain(dom);
    } catch (error) {
      return null;
    }

    if (!info || !info.sso) return info;

    show('#ssoLoginBox', true);
    setText('#ssoLoginHint', 'Doména ' + info.domain + ' používá firemní přihlášení' +
      (info.company ? ' (' + info.company + ')' : '') + '.');
    return info;
  }

  /* ---------------------- dokončení připojení k firmě --------------------- */

  /** Zobrazí (nebo skryje) výzvu k dokončení připojení (FR-10). */
  function showPending(pending) {
    var box = $('#ssoPendingBox');
    if (!box) return;

    var active = Boolean(pending && pending.pending);
    box.classList.toggle('hidden', !active);
    if (!active) return;

    setText('#ssoPendingText', pending.message ||
      ('Přihlásili jste se firemním účtem ' + (pending.company || '') + '.'));
  }

  /* --------------------------- nastavení u firmy --------------------------- */

  function setError(message) {
    var el = $('#ssoError');
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('hidden', !message);
  }

  function currentForm() {
    return {
      domain: ($('#ssoDomain') || {}).value || '',
      metadata_url: ($('#ssoMetadataUrl') || {}).value || '',
      metadata_xml: ($('#ssoMetadataXml') || {}).value || '',
      default_role: ($('#ssoDefaultRole') || {}).value || 'inventorist',
      auto_join: Boolean($('#ssoAutoJoin') && $('#ssoAutoJoin').checked),
      enforce: Boolean($('#ssoEnforce') && $('#ssoEnforce').checked)
    };
  }

  function fillForm(status) {
    var s = status || {};
    if ($('#ssoDomain')) $('#ssoDomain').value = s.domain || '';
    if ($('#ssoMetadataUrl')) $('#ssoMetadataUrl').value = s.metadata_url || '';
    if ($('#ssoDefaultRole')) $('#ssoDefaultRole').value = s.default_role || 'inventorist';
    if ($('#ssoAutoJoin')) $('#ssoAutoJoin').checked = s.auto_join !== false;
    if ($('#ssoEnforce')) $('#ssoEnforce').checked = Boolean(s.enforce);
  }

  function render(status, role) {
    state.status = status || null;

    setText('#ssoStatusText', statusText(status, state.engine && state.engine.engine_enabled));

    var editable = canConfigure(status, role);
    var tab = $('#tabBtnSso');
    if (tab) tab.classList.toggle('hidden', !editable);

    show('#ssoSummary', Boolean(status && status.configured));

    var body = $('#ssoSummaryBody');
    if (body) {
      var rows = summaryRows(status);
      body.innerHTML = rows.map(function (row) {
        return '<tr><th class="nowrap">' + esc(row[0]) + '</th><td>' + esc(row[1]) + '</td></tr>';
      }).join('');
    }

    if (status && status.sp_metadata_path) setText('#ssoSpPath', status.sp_metadata_path);

    if (state.engine && !state.engine.engine_enabled) {
      show('#ssoEngineNote', true);
      setText('#ssoEngineNote', state.engine.message);
    } else {
      show('#ssoEngineNote', false);
    }
  }

  /** Načte stav SSO u firmy (FR-10). */
  async function loadSettings() {
    var cid = opts.companyId;
    if (!cid) return null;

    var result = await client().rpc('sso_status', { cid: cid });
    if (result.error) throw new Error(errorMessage(result.error));

    fillForm(result.data);
    render(result.data, opts.role);

    /* Zda je SAML engine vůbec zapnutý, zjistí Edge Function (servisní role). */
    try {
      var check = await client().functions.invoke('sso-admin', { body: { action: 'check' } });
      if (check.data) {
        state.engine = check.data;
        render(result.data, opts.role);
      }
    } catch (error) {
      /* Kontrola je jen informativní – nastavení funguje i bez ní. */
    }

    return result.data;
  }

  /** Zavolá Edge Function `sso-admin` (zakládá providera v Supabase Auth). */
  async function callAdmin(action, payload) {
    var result = await client().functions.invoke('sso-admin', {
      body: Object.assign({ action: action, company_id: opts.companyId }, payload || {})
    });

    if (result.error) {
      var detail = result.error;
      if (result.data && result.data.error) detail = result.data.error;
      throw new Error((detail && (detail.message || String(detail))) || 'Akce se nezdařila.');
    }
    if (result.data && result.data.error) {
      throw new Error(result.data.error.message || 'Akce se nezdařila.');
    }
    return result.data;
  }

  /* ------------------------------- vazby ---------------------------------- */

  function bind() {
    if (bound) return;
    bound = true;

    /* Přihlášení firemním účtem ze přihlašovací stránky (FR-10). */
    var ssoBtn = $('#btnSsoLogin');
    if (ssoBtn) {
      ssoBtn.addEventListener('click', async function () {
        var input = $('#loginUser');
        setText('#loginError', '');
        var errEl = $('#loginError');
        if (errEl) errEl.classList.add('hidden');

        try {
          await signInWithSso(input ? input.value : '');
        } catch (error) {
          if (errEl) {
            errEl.textContent = errorMessage(error);
            errEl.classList.remove('hidden');
          }
        }
      });
    }

    /* Zjištění podle domény při psaní (FR-10). */
    var userInput = $('#loginUser');
    if (userInput) {
      var timer = null;
      userInput.addEventListener('input', function () {
        if (timer) global.clearTimeout(timer);
        timer = global.setTimeout(function () {
          handleLoginInput(userInput.value).catch(function () { /* ticho */ });
        }, 400);
      });
    }

    /* Dokončení připojení k firmě po návratu z IdP (FR-10). */
    var joinBtn = $('#btnSsoJoin');
    if (joinBtn) {
      joinBtn.addEventListener('click', async function () {
        joinBtn.disabled = true;
        try {
          var result = await joinCompany();
          toast(joinMessage(result), true);
          showPending(null);
          if (opts.onJoined) await opts.onJoined();
        } catch (error) {
          toast(errorMessage(error), false);
        } finally {
          joinBtn.disabled = false;
        }
      });
    }

    /* Nastavení SSO u firmy (majitel, tarif Velká). */
    var saveBtn = $('#btnSsoSave');
    if (saveBtn) {
      saveBtn.addEventListener('click', async function () {
        setError('');
        var form = currentForm();
        var missing = missingForSetup(form);

        if (missing.length) {
          setError('Doplňte prosím: ' + missing.join(', ') + '.');
          return;
        }
        if (form.metadata_xml && !looksLikeMetadata(form.metadata_xml)) {
          setError('XML metadat nevypadá jako SAML metadata (chybí EntityDescriptor).');
          return;
        }

        saveBtn.disabled = true;
        try {
          var data = await callAdmin('create', form);
          fillForm(data);
          render(data, opts.role);
          toast('Firemní přihlášení je nastavené pro doménu ' + data.domain + '.', true);
        } catch (error) {
          setError(errorMessage(error));
        } finally {
          saveBtn.disabled = false;
        }
      });
    }

    var syncBtn = $('#btnSsoSync');
    if (syncBtn) {
      syncBtn.addEventListener('click', async function () {
        setError('');
        var form = currentForm();
        if (!form.metadata_url && !form.metadata_xml) {
          setError('Zadejte prosím odkaz na metadata nebo je vložte přímo.');
          return;
        }
        syncBtn.disabled = true;
        try {
          var data = await callAdmin('sync', form);
          fillForm(data);
          render(data, opts.role);
          toast('Metadata poskytovatele identity se obnovila.', true);
        } catch (error) {
          setError(errorMessage(error));
        } finally {
          syncBtn.disabled = false;
        }
      });
    }

    var removeBtn = $('#btnSsoRemove');
    if (removeBtn) {
      removeBtn.addEventListener('click', async function () {
        setError('');
        var ok = opts.confirm
          ? await opts.confirm({
              title: 'Odebrat firemní přihlášení?',
              text: 'Zaměstnanci se přestanou moci přihlásit firemním účtem. Účty a data zůstávají.',
              okLabel: 'Odebrat'
            })
          : true;
        if (!ok) return;

        removeBtn.disabled = true;
        try {
          var data = await callAdmin('delete', {});
          fillForm({});
          render({ allowed: true, configured: false }, opts.role);
          toast((data && data.message) || 'Firemní přihlášení bylo odebráno.', true);
        } catch (error) {
          setError(errorMessage(error));
        } finally {
          removeBtn.disabled = false;
        }
      });
    }
  }

  /** Inicializace (volá app.js po přihlášení). */
  function init(options) {
    opts = options || {};
    bind();
  }

  global.QrSso = {
    /* čisté funkce */
    domainOf: domainOf,
    looksLikeDomain: looksLikeDomain,
    looksLikeMetadata: looksLikeMetadata,
    canConfigure: canConfigure,
    statusText: statusText,
    missingForSetup: missingForSetup,
    summaryRows: summaryRows,
    roleLabel: roleLabel,
    joinMessage: joinMessage,
    SUPPORTED_ROLES: SUPPORTED_ROLES,
    /* stav */
    state: state,
    /* API */
    lookupDomain: lookupDomain,
    signInWithSso: signInWithSso,
    checkPending: checkPending,
    joinCompany: joinCompany,
    init: init,
    loadSettings: loadSettings,
    handleLoginInput: handleLoginInput,
    showPending: showPending
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrSso;
}
