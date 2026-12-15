/* QR-Čtečka – Cloudflare Turnstile: ochrana přihlášení, registrace a obnovy
   hesla před roboty (boti zkoušejí hesla a zakládají spam účty).
   ---------------------------------------------------------------------------
   Turnstile je bezobslužná captcha Cloudflare. Token z widgetu se předává
   Supabase Auth (`captchaToken`) – server ho ověří u Cloudflare.

   Důležité: dokud není v `app/config.js` vyplněný `CAPTCHA_SITE_KEY`, je celý
   modul **no-op** – aplikace funguje jako dřív (vývoj, demo, první nasazení).

   Použití:
     await QrCaptcha.init({ siteKey: cfg.CAPTCHA_SITE_KEY });
     QrCaptcha.mount('#captchaLogin');                 // vykreslí widget
     var token = await QrCaptcha.ensure('#captchaLogin'); // počká na token
     … client().auth.signInWithPassword({ …, options: { captchaToken: token } });
     QrCaptcha.reset('#captchaLogin');                 // po odeslání formuláře

   Widgety se vykreslují líně (až při otevření dialogu), aby se Turnstile
   nenačítal, když není potřeba. */
'use strict';

(function (global) {
  var SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

  var opts = { siteKey: '' };
  var widgets = {};   /* selektor → id widgetu */
  var tokens = {};    /* selektor → aktuální token */
  var scriptPromise = null;

  function enabled() {
    return Boolean(opts.siteKey);
  }

  function loadScript() {
    if (scriptPromise) return scriptPromise;

    scriptPromise = new Promise(function (resolve, reject) {
      if (global.turnstile) return resolve();

      var script = document.createElement('script');
      script.src = SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = function () { resolve(); };
      script.onerror = function () {
        reject(new Error('Turnstile se nepodařilo načíst (zkontrolujte připojení).'));
      };
      document.head.appendChild(script);
    });

    return scriptPromise;
  }

  /** Načte Turnstile (jen když je nakonfigurovaný klíč). */
  function init(options) {
    opts = options || {};
    if (!enabled()) return Promise.resolve(false);
    return loadScript().then(function () { return true; });
  }

  /** Vykreslí widget do kontejneru (opakované volání nic nedělá). */
  function mount(selector) {
    if (!enabled() || !global.turnstile) return null;

    var el = document.querySelector(selector);
    if (!el) return null;

    el.classList.remove('hidden');

    if (widgets[selector] !== undefined) return widgets[selector];

    widgets[selector] = global.turnstile.render(el, {
      sitekey: opts.siteKey,
      theme: 'auto',
      language: 'cs',
      callback: function (token) { tokens[selector] = token; },
      'expired-callback': function () { tokens[selector] = ''; },
      'timeout-callback': function () { tokens[selector] = ''; },
      'error-callback': function () { tokens[selector] = ''; }
    });

    return widgets[selector];
  }

  /** Aktuální token ('' když ještě není vyřešeno). */
  function token(selector) {
    if (!enabled()) return '';
    return tokens[selector] || '';
  }

  /**
   * Počká na token (kvůli režimu „managed“, kdy uživatel může muset něco
   * potvrdit). Vrací '' při vypršení času – volající zobrazí hlášku.
   */
  function ensure(selector, timeoutMs) {
    if (!enabled()) return Promise.resolve('');

    mount(selector);

    var limit = timeoutMs || 20000;
    var started = Date.now();

    return new Promise(function (resolve) {
      (function poll() {
        var value = tokens[selector] || '';
        if (value) return resolve(value);
        if (Date.now() - started > limit) return resolve('');
        global.setTimeout(poll, 300);
      })();
    });
  }

  /** Zruší token – volá se po každém odeslání (token je jednorázový). */
  function reset(selector) {
    if (!enabled() || !global.turnstile) return;

    tokens[selector] = '';

    if (widgets[selector] !== undefined) {
      try { global.turnstile.reset(widgets[selector]); }
      catch (error) { /* widget už nemusí existovat */ }
    }
  }

  /** Zruší tokeny ve všech widgetech (např. po úspěšném přihlášení). */
  function resetAll() {
    Object.keys(widgets).forEach(reset);
  }

  global.QrCaptcha = {
    init: init,
    enabled: enabled,
    mount: mount,
    token: token,
    ensure: ensure,
    reset: reset,
    resetAll: resetAll
  };
})(typeof window !== 'undefined' ? window : globalThis);
