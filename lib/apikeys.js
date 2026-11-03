/* QR-Čtečka – API klíče firmy (FR-53)
   ---------------------------------------------------------------------------
   Kapitola 9.6 (modul F) a 11.9. Záložka Přehled umožní účetnímu/majiteli
   vytvořit API klíč pro čtení dat (integrace, reporting), zobrazit jeho
   používání a klíč zrušit. **Plaintext klíče se zobrazí jen jednou** –
   v databázi je pouze SHA-256 hash, takže ho už nikdo (ani superadmin)
   nemůže zobrazit.

   Čisté funkce (maskování, popisky, ukázka volání) testuje
   tests/unit/apikeys.test.js. */
'use strict';

(function (global) {
  var opts = null;
  var bound = false;
  var companyIdCache = null;
  var state = { entries: [], planAllowsApi: false, lastKey: null };

  var SCOPE_LABEL = {
    read: 'čtení dat',
    export: 'exporty'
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

  function formatDateTime(value) {
    if (!value) return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('cs-CZ');
  }

  /** Popis rozsahů klíče (FR-53). */
  function scopesLabel(scopes) {
    var list = scopes || [];
    if (!list.length) return '—';
    return list.map(function (scope) { return SCOPE_LABEL[scope] || scope; }).join(', ');
  }

  /** Stav klíče jedním slovem (FR-53). */
  function keyStatus(entry) {
    var e = entry || {};
    if (e.revoked_at) return 'zrušený';
    if (Number(e.requests_24h || 0) > 0) return 'používaný';
    return 'nepoužitý';
  }

  function statusPill(entry) {
    var status = keyStatus(entry);
    if (status === 'používaný') return 'found';
    if (status === 'nepoužitý') return 'moved';
    return 'not_found';
  }

  /** Řádek o používání klíče (FR-53, 11.9). */
  function usageLine(entry) {
    var e = entry || {};
    return 'požadavků celkem: ' + Number(e.request_count || 0) +
      ' • za 24 h: ' + Number(e.requests_24h || 0) +
      ' • chyb za 24 h: ' + Number(e.errors_24h || 0) +
      ' • poslední použití: ' + formatDateTime(e.last_used_at) +
      ' • limit: ' + Number(e.rate_limit_per_min || 0) + '/min';
  }

  /** Ukázka volání API (FR-53) – klíč se do dokumentace nevkládá. */
  function curlExample(baseUrl, path) {
    return 'curl -H "X-API-Key: <váš klíč>" \\\n  ' +
      (baseUrl || 'https://<projekt>.supabase.co/functions/v1/public-api') + (path || '/v1/me');
  }

  /* ------------------------------- načítání ------------------------------- */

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
    var companyId = await currentCompanyId();
    if (!companyId) return;

    var result = await client().rpc('company_api_keys', { cid: companyId });
    if (result.error) {
      setText('#apiInfo', 'API klíče se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    var data = result.data || {};
    state.entries = data.entries || [];
    state.planAllowsApi = !!data.plan_allows_api;

    setText('#apiInfo', state.planAllowsApi
      ? state.entries.length + ' klíčů • API je součástí tarifu firmy (FR-53).'
      : 'Tarif firmy veřejné API neobsahuje – je dostupné od tarifu Střední (FR-62).');

    show('#apiCreateWrap', state.planAllowsApi);
    render();
  }

  function render() {
    var body = $('#apiKeysBody');
    if (!body) return;

    body.innerHTML = state.entries.map(function (entry) {
      return '<tr>' +
        '<td><strong>' + esc(entry.name) + '</strong>' +
          '<div class="muted small">' + esc(entry.prefix) + '…</div></td>' +
        '<td>' + esc(scopesLabel(entry.scopes)) + '</td>' +
        '<td><span class="pill ' + statusPill(entry) + '">' + esc(keyStatus(entry)) + '</span>' +
          '<div class="muted small">' + esc(usageLine(entry)) + '</div></td>' +
        '<td>' + esc(formatDateTime(entry.created_at)) + '</td>' +
        '<td>' + (entry.revoked_at
          ? '<span class="muted small">zrušen ' + esc(formatDateTime(entry.revoked_at)) + '</span>'
          : '<button class="btn ghost small" type="button" data-revoke="' + esc(entry.id) +
            '">Zrušit klíč</button>') + '</td>' +
      '</tr>';
    }).join('');

    show('#apiKeysEmpty', state.entries.length === 0);
  }

  /* ------------------------------ vytvoření ------------------------------- */

  async function create() {
    var companyId = await currentCompanyId();
    if (!companyId) return;

    var name = ($('#apiKeyName') && $('#apiKeyName').value) || '';
    var limit = Number(($('#apiKeyLimit') && $('#apiKeyLimit').value) || 60);

    if (name.trim().length < 2) {
      toast('Zadejte název klíče (např. „Pohoda export“).', false);
      return;
    }

    var confirmed = await opts.confirm({
      title: 'Vytvořit API klíč',
      text: 'Klíč „' + name.trim() + '“ bude mít rozsah čtení dat a limit ' + limit +
        ' požadavků za minutu. Klíč se zobrazí jen jednou – uložte si ho.',
      okLabel: 'Vytvořit klíč'
    });
    if (!confirmed) return;

    var result = await client().rpc('api_key_create', {
      cid: companyId,
      name_in: name.trim(),
      scopes_in: ['read'],
      rate_limit_in: limit
    });

    if (result.error) {
      toast('Klíč se nepodařilo vytvořit: ' + errorMessage(result.error), false);
      return;
    }

    state.lastKey = result.data || {};
    setText('#apiNewKeyValue', state.lastKey.key || '');
    setText('#apiNewKeyInfo', 'Zkopírujte klíč teď – podruhé ho nezobrazíme ' +
      '(v databázi je jen jeho hash). Prefix: ' + (state.lastKey.prefix || ''));
    show('#apiNewKey', true);

    if ($('#apiKeyName')) $('#apiKeyName').value = '';
    toast('Klíč vytvořen. Uložte si ho, prosím.');
    await load();
  }

  async function revoke(keyId) {
    var companyId = await currentCompanyId();
    if (!companyId) return;

    var entry = state.entries.filter(function (item) { return item.id === keyId; })[0] || {};

    var confirmed = await opts.confirm({
      title: 'Zrušit API klíč',
      text: 'Klíč „' + (entry.name || '') + '“ (' + (entry.prefix || '') + '…) přestane ' +
        'okamžitě fungovat. V evidenci zůstane, aby bylo dohledatelné, kdo ho zrušil.',
      okLabel: 'Zrušit klíč'
    });
    if (!confirmed) return;

    var result = await client().rpc('api_key_revoke', { cid: companyId, key_id: keyId });
    if (result.error) {
      toast('Klíč se nepodařilo zrušit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Klíč zrušen.');
    await load();
  }

  function copyKey() {
    var value = ($('#apiNewKeyValue') && $('#apiNewKeyValue').textContent) || '';
    if (!value) return;

    if (global.navigator && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(function () {
        toast('Klíč zkopírován do schránky.');
      }).catch(function () {
        toast('Kopírování se nepodařilo – označte klíč a zkopírujte ručně.', false);
      });
      return;
    }

    toast('Kopírování není v tomto prohlížeči dostupné.', false);
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    [
      ['#btnApiKeyCreate', create],
      ['#btnApiKeyCopy', copyKey],
      ['#btnApiKeyHide', function () {
        show('#apiNewKey', false);
        setText('#apiNewKeyValue', '');
      }],
      ['#btnApiReload', load]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.addEventListener('click', pair[1]);
    });

    var table = $('#apiKeysTable');
    if (table) {
      table.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-revoke]');
        if (button) revoke(button.dataset.revoke);
      });
    }
  }

  global.QrApiKeys = {
    SCOPE_LABEL: SCOPE_LABEL,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    create: create,
    revoke: revoke,
    scopesLabel: scopesLabel,
    keyStatus: keyStatus,
    statusPill: statusPill,
    usageLine: usageLine,
    curlExample: curlExample,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrApiKeys;
}
