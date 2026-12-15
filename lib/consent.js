/* QR-Čtečka – cookie lišta a souhlas s měřením (Google Analytics 4)
   ---------------------------------------------------------------------------
   Web používá jen technicky nezbytné cookies a lokální úložiště. Jediný
   nepovinný nástroj je měření návštěvnosti **Google Analytics 4**. Podle zásad
   cookies (app/legal/cookies.html) se smí měřit **až po souhlasu** uživatele.

   Rozdělení odpovědností:
     • app/lib/gtag-init.js – připraví Google tag a drží stav Consent Mode v2
                              (výchozí „denied“); načítá se PŘED tímto souborem,
     • app/lib/consent.js   – tento soubor: cookie lišta, uložení volby
                              a přepnutí Consent Mode na „granted“.

   Před souhlasem se ukládá jen volba uživatele (localStorage, klíč
   `qr-ctecka.consent`); po kliknutí „Přijmout“ se pošle
   `gtag('consent','update', …)` a teprve od té chvíle GA4 ukládá cookies.

   Lišta se zobrazí jen jednou. Volbu lze změnit kterýmkoli tlačítkem s atributem
   `data-cookie-consent="settings"` (v patičkách a v zásadách cookies).

   Bez Google tagu (chybějící lib/gtag-init.js – např. ve veřejném demu) je modul
   tichý: lištu nezobrazí a jen upozorní do konzole prohlížeče.

   Čisté funkce a tok lišty testuje tests/unit/consent.test.js. */
'use strict';

(function (global) {
  var STORAGE_KEY = 'qr-ctecka.consent';
  var GRANTED = 'granted';
  var DENIED = 'denied';

  /* Google tag připravený v lib/gtag-init.js – ten musí být načten dřív. */
  var tag = global.QrGtagInit || null;
  var GA_ID = tag && typeof tag.measurementId === 'function'
    ? String(tag.measurementId() || '').trim()
    : '';

  var banner = null;

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Uložená hodnota → 'granted' | 'denied' | null (neznámé hodnoty ignorujeme). */
  function parseDecision(raw) {
    return raw === GRANTED || raw === DENIED ? raw : null;
  }

  /** Má se lišta zobrazit? (jen když je tag zapnutý a uživatel nerozhodl) */
  function shouldAsk(id, decision) {
    return Boolean(id) && parseDecision(decision) === null;
  }

  /* ---------------------------- stav a ukládání --------------------------- */

  function stored() {
    try {
      return global.localStorage ? global.localStorage.getItem(STORAGE_KEY) : null;
    } catch (error) {
      return null; /* soukromý režim – zeptáme se znovu při další návštěvě */
    }
  }

  function store(decision) {
    try {
      if (global.localStorage) global.localStorage.setItem(STORAGE_KEY, decision);
    } catch (error) { /* volba se prostě neuloží */ }
  }

  /* ------------------------ souhlas a Google tag -------------------------- */

  /* Přepne Consent Mode na „granted“ – teprve tím se povolí měření s cookies. */
  function updateConsent() {
    if (!tag || typeof tag.consentState !== 'function') return;
    if (typeof global.gtag !== 'function') return;

    global.gtag('consent', 'update', tag.consentState(true));
  }

  /* ------------------------------ cookie lišta ---------------------------- */

  /* Na právních stránkách (app/legal/) je odkaz na zásady relativní. */
  function policyHref() {
    var path = String((global.location && global.location.pathname) || '');
    return /\/legal\//.test(path) ? 'cookies.html' : '#cookies';
  }

  function buildBanner() {
    var doc = global.document;

    var bar = doc.createElement('div');
    bar.className = 'cookie-bar';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', 'Souhlas s cookies');

    var inner = doc.createElement('div');
    inner.className = 'cookie-bar-inner';

    var text = doc.createElement('p');
    text.className = 'cookie-bar-text';
    /* Statický text bez vstupu od uživatele – vložené HTML je bezpečné.
       `data-legal` je pro app.js (otevře dokument v aplikaci i po přihlášení),
       `href` je záložní cesta pro samostatné právní stránky. */
    text.innerHTML = 'Používáme jen technicky nezbytné cookies. S vaším souhlasem '
      + 'navíc měříme návštěvnost (Google Analytics), abychom web zlepšovali. '
      + 'Podrobnosti jsou v <a href="' + policyHref() + '" data-legal="cookies">'
      + 'zásadách cookies</a>.';

    var actions = doc.createElement('div');
    actions.className = 'cookie-bar-actions';

    var deny = doc.createElement('button');
    deny.type = 'button';
    deny.className = 'cookie-btn';
    deny.setAttribute('data-cookie-consent', DENIED);
    deny.textContent = 'Odmítnout';

    var accept = doc.createElement('button');
    accept.type = 'button';
    accept.className = 'cookie-btn primary';
    accept.setAttribute('data-cookie-consent', GRANTED);
    accept.textContent = 'Přijmout';

    actions.appendChild(deny);
    actions.appendChild(accept);
    inner.appendChild(text);
    inner.appendChild(actions);
    bar.appendChild(inner);
    return bar;
  }

  function showBanner() {
    if (banner || !global.document || !global.document.body) return;
    banner = buildBanner();
    global.document.body.appendChild(banner);
  }

  function hideBanner() {
    if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
    banner = null;
  }

  /* Uloží volbu a při souhlasu povolí měření. */
  function decide(decision) {
    var value = parseDecision(decision);
    if (!value) return;

    store(value);
    if (value === GRANTED) updateConsent();
    hideBanner();
  }

  /* Jedno posluchačské místo pro celou stránku – funguje i pro tlačítka, která
     se do DOM dostanou později (např. obsah právního dokumentu vložený do
     #legalView v app.js). */
  function onClick(event) {
    var target = event.target;
    var el = target && target.closest ? target.closest('[data-cookie-consent]') : null;
    if (!el) return;

    var action = el.getAttribute('data-cookie-consent');
    if (action === GRANTED || action === DENIED) {
      event.preventDefault();
      decide(action);
    } else if (action === 'settings') {
      event.preventDefault();
      showBanner();
    }
  }

  /* --------------------------------- rozhraní ----------------------------- */

  var api = {
    STORAGE_KEY: STORAGE_KEY,
    parseDecision: parseDecision,
    shouldAsk: shouldAsk,
    isTagEnabled: function () { return Boolean(GA_ID); },
    decision: function () { return parseDecision(stored()); },
    grant: function () { decide(GRANTED); },
    deny: function () { decide(DENIED); },
    open: showBanner,
    close: hideBanner
  };

  global.QrConsent = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  /* ------------------------------- spuštění ------------------------------- */

  function start() {
    if (!global.document) return;

    if (!tag) {
      if (global.console && global.console.warn) {
        global.console.warn('consent.js: chybí lib/gtag-init.js (musí být ' +
          'načten před lib/consent.js) – cookie lišta se nezobrazí.');
      }
      return;
    }

    global.document.addEventListener('click', onClick, true);

    var decision = parseDecision(stored());
    if (decision === GRANTED) { updateConsent(); return; }
    if (shouldAsk(GA_ID, decision)) showBanner();
  }

  if (global.document) {
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', start);
    } else {
      start();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);

