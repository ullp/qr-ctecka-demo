/* QR-Čtečka – dvoufázové ověření (FR-09)
   ---------------------------------------------------------------------------
   Faktor TOTP spravuje **Supabase Auth** (`auth.mfa.*`), server ale navíc
   kontroluje **úroveň ověření** (`aal`) – dokud uživatel kód nezadá, je token
   na `aal1` a správa firmy je odmítnutá (migrace 0043). Aplikace proto:

   • po přihlášení zjistí, jestli je potřeba doplnit kód (`getAuthenticatorAssuranceLevel`),
   • u karty „Zabezpečení“ umí 2FA zapnout (QR + tajemství) i vypnout,
   • před citlivou akcí si kód vyžádá (step-up) – aby uživatel nedostal
     nesrozumitelnou chybu ze serveru.

   Čisté funkce (kontrola kódu, popis stavu) testuje tests/unit/zabezpeceni.test.js. */
'use strict';

(function (global) {
  var CODE_PATTERN = /^[0-9]{6}$/;

  var opts = null;
  var bound = false;
  var state = { factors: [], current: 'aal1', next: 'aal1', pendingEnroll: null };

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

  function auth() { return opts.getClient().auth; }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Kód z ověřovací aplikace má 6 číslic (FR-09). */
  function codeIsValid(code) {
    return CODE_PATTERN.test(String(code == null ? '' : code).trim());
  }

  /** Je potřeba doplnit druhý faktor? (heslo hotové, ale token je na aal1) */
  function stepUpNeeded(levels) {
    var l = levels || {};
    return l.nextLevel === 'aal2' && l.currentLevel !== 'aal2';
  }

  /** Popis stavu 2FA pro uživatele (FR-09). */
  function statusText(factors) {
    var verified = (factors || []).filter(function (f) { return f.status === 'verified'; });
    var unverified = (factors || []).filter(function (f) { return f.status !== 'verified'; });

    if (verified.length) {
      return 'Dvoufázové ověření je zapnuté (' + verified.length + '×). ' +
        'Při správě firmy budete zadávat kód z aplikace.';
    }
    if (unverified.length) {
      return 'Dvoufázové ověření není dokončené – začněte prosím znovu a opsaný kód potvrďte.';
    }
    return 'Dvoufázové ověření je vypnuté. Doporučujeme ho zapnout – chrání správu firmy i data.';
  }

  /** Obrázek QR kódu: Supabase vrací hotový data URI, jindy rovnou SVG. */
  function qrSource(qrCode) {
    var value = String(qrCode == null ? '' : qrCode);
    if (!value) return '';
    if (value.indexOf('data:') === 0) return value;
    if (value.indexOf('<svg') === 0) {
      return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(value);
    }
    return value;
  }

  /** Tajemství se pro opis zobrazuje po čtveřicích. */
  function formatSecret(secret) {
    var value = String(secret == null ? '' : secret).replace(/\s+/g, '').toUpperCase();
    return value.replace(/(.{4})/g, '$1 ').trim();
  }

  /* ------------------------------- vykreslení ------------------------------ */

  function render() {
    var verified = state.factors.filter(function (f) { return f.status === 'verified'; });

    setText('#mfaStatus', statusText(state.factors));
    show('#mfaEnrollBox', false);
    show('#mfaEnableBtn', verified.length === 0);
    show('#mfaDisableBtn', verified.length > 0);
    setText('#mfaLevel', state.current === 'aal2'
      ? 'Ověřeno dvěma faktory'
      : (state.next === 'aal2' ? 'Čeká na kód z aplikace' : 'Přihlášeno heslem'));

    var list = $('#mfaList');
    if (list) {
      list.innerHTML = state.factors.length
        ? state.factors.map(function (f) {
            return '<div class="row"><span class="pill">' +
              esc(f.factor_type || 'totp') + '</span><span>' +
              esc(f.friendly_name || 'Ověřovací aplikace') + '</span>' +
              '<span class="muted small">' +
              esc(f.status === 'verified' ? 'ověřeno' : 'nedokončeno') + '</span></div>';
          }).join('')
        : '<p class="small muted">Zatím nemáte zapnuté dvoufázové ověření.</p>';
    }
  }

  function renderEnroll(data) {
    var totp = (data || {}).totp || {};
    var image = $('#mfaQr');

    if (image) {
      var src = qrSource(totp.qr_code);
      image.innerHTML = src
        ? '<img src="' + esc(src) + '" alt="QR kód pro ověřovací aplikaci" width="180" height="180" />'
        : '<p class="small muted">QR kód se nepodařilo zobrazit – použijte tajemství níže.</p>';
    }
    setText('#mfaSecret', formatSecret(totp.secret));
    show('#mfaEnrollBox', true);
    setText('#mfaStatus', 'Naskenujte QR kód v aplikaci (Google Authenticator, Authy…) a opište kód.');
  }

  /* --------------------------------- akce ---------------------------------- */

  async function load() {
    var box = $('#mfaCard');
    if (!box) return;

    try {
      var levels = await auth().mfa.getAuthenticatorAssuranceLevel();
      if (levels && levels.data) {
        state.current = levels.data.currentLevel || 'aal1';
        state.next = levels.data.nextLevel || 'aal1';
      }

      var factors = await auth().mfa.listFactors();
      if (factors && factors.error) throw factors.error;
      state.factors = (factors && factors.data && factors.data.all) || [];
      render();
    } catch (error) {
      setText('#mfaStatus', 'Stav dvoufázového ověření se nepodařilo načíst: ' + errorMessage(error));
    }
  }

  /** Vyžádá kód od uživatele (dialog) a ověří jeho tvar. */
  async function askCode(text) {
    var code = await opts.prompt({
      title: 'Dvoufázové ověření',
      text: text || 'Zadejte prosím šestimístný kód z ověřovací aplikace.',
      label: 'Kód z aplikace',
      placeholder: '123456',
      okLabel: 'Ověřit',
      required: true
    });

    if (code === null || code === undefined) return null;
    if (!codeIsValid(code)) {
      toast('Kód musí mít šest číslic.', false);
      return null;
    }
    return String(code).trim();
  }

  /** Ověří kód pro založený (nedokončený) faktor. */
  async function verifyCode(code) {
    var factorId = state.pendingEnroll && state.pendingEnroll.id;
    if (!factorId) throw new Error('Není založený žádný faktor k ověření.');

    var challenge = await auth().mfa.challenge({ factorId: factorId });
    if (challenge.error) throw challenge.error;

    var verified = await auth().mfa.verify({
      factorId: factorId,
      challengeId: challenge.data.id,
      code: code
    });
    if (verified.error) throw verified.error;

    state.pendingEnroll = null;
    return verified.data;
  }

  /** Založí faktor a nechá uživatele ověřit kód (FR-09). */
  async function enable() {
    setText('#mfaStatus', 'Zakládám faktor…');

    try {
      var res = await auth().mfa.enroll({
        factorType: 'totp',
        friendlyName: 'Inventura online ' + new Date().toLocaleDateString('cs-CZ')
      });
      if (res.error) throw res.error;

      state.pendingEnroll = res.data;
      renderEnroll(res.data);

      var code = await askCode('Zadejte prosím kód z ověřovací aplikace.');
      if (!code) {
        setText('#mfaStatus', 'Zakládání 2FA bylo přerušeno – faktor zůstal nedokončený, ' +
          'můžete ho smazat a začít znovu.');
        await load();
        return;
      }

      await verifyCode(code);
      await load();
      toast('Dvoufázové ověření je zapnuté.', true);
    } catch (error) {
      setText('#mfaStatus', 'Zapnutí 2FA se nezdařilo: ' + errorMessage(error));
      toast('Zapnutí 2FA se nezdařilo: ' + errorMessage(error), false);
    }
  }

  /** Vypnutí 2FA (FR-09). */
  async function disable() {
    var verified = state.factors.filter(function (f) { return f.status === 'verified'; })[0];
    if (!verified) return;

    var ok = await opts.confirm({
      title: 'Vypnout dvoufázové ověření?',
      body: 'Správa firmy pak bude chráněná jen heslem. Doporučujeme 2FA nechat zapnutou.'
    });
    if (!ok) return;

    try {
      var res = await auth().mfa.unenroll({ factorId: verified.id });
      if (res.error) throw res.error;

      toast('Dvoufázové ověření je vypnuté.', true);
      await load();
    } catch (error) {
      toast('Vypnutí 2FA se nezdařilo: ' + errorMessage(error), false);
    }
  }

  /**
   * Step-up: když token nestačí (aal1 s aktivní 2FA), vyžádá kód a ověří ho.
   * Vrací true, když je ověření dostačující.
   */
  async function ensureStepUp(silent) {
    try {
      var levels = await auth().mfa.getAuthenticatorAssuranceLevel();
      var data = (levels && levels.data) || {};
      state.current = data.currentLevel || 'aal1';
      state.next = data.nextLevel || 'aal1';

      if (!stepUpNeeded(data)) return true;

      var factors = await auth().mfa.listFactors();
      state.factors = (factors && factors.data && factors.data.all) || [];
      var verified = state.factors.filter(function (f) { return f.status === 'verified'; })[0];

      if (!verified) return true;

      var code = await askCode('Pro tuto akci je potřeba dokončit dvoufázové ověření. ' +
        'Zadejte prosím kód z ověřovací aplikace.');
      if (!code) {
        if (!silent) toast('Bez kódu akci dokončit nelze.', false);
        return false;
      }

      var challenge = await auth().mfa.challenge({ factorId: verified.id });
      if (challenge.error) throw challenge.error;

      var result = await auth().mfa.verify({
        factorId: verified.id,
        challengeId: challenge.data.id,
        code: code
      });
      if (result.error) throw result.error;

      state.current = 'aal2';
      state.next = 'aal2';
      render();
      toast('Ověření dokončeno.', true);
      return true;
    } catch (error) {
      toast('Ověření se nezdařilo: ' + errorMessage(error), false);
      return false;
    }
  }

  function bind() {
    var enableBtn = $('#mfaEnableBtn');
    if (enableBtn) enableBtn.addEventListener('click', enable);

    var disableBtn = $('#mfaDisableBtn');
    if (disableBtn) disableBtn.addEventListener('click', disable);

    var confirmBtn = $('#mfaConfirmBtn');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async function () {
        var input = $('#mfaCode');
        var code = input ? String(input.value).trim() : '';

        if (!codeIsValid(code)) {
          setText('#mfaStatus', 'Kód musí mít šest číslic.');
          return;
        }

        try {
          await verifyCode(code);
          if (input) input.value = '';
          await load();
          toast('Dvoufázové ověření je zapnuté.', true);
        } catch (error) {
          setText('#mfaStatus', 'Kód se nepodařilo ověřit: ' + errorMessage(error));
        }
      });
    }
  }

  function init(options) {
    opts = options || opts;
    if (bound) return;
    bound = true;
    bind();
  }

  var api = {
    init: init,
    load: load,
    enable: enable,
    disable: disable,
    verifyCode: verifyCode,
    askCode: askCode,
    ensureStepUp: ensureStepUp,
    render: render,
    getState: function () { return state; },
    /* čisté funkce */
    codeIsValid: codeIsValid,
    stepUpNeeded: stepUpNeeded,
    statusText: statusText,
    qrSource: qrSource,
    formatSecret: formatSecret
  };

  global.QrZabezpeceni = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
