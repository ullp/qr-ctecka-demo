/* QR-Čtečka – inicializace Google tagu (gtag.js, GA4)
   ---------------------------------------------------------------------------
   Obdoba „manual install“ snippetu z Google, ale v **externím** souboru: přísná
   CSP v `app/_headers` nepovoluje vložené <script> (chybí 'unsafe-inline' i
   hash), takže klasický inline snippet by prohlížeč zablokoval.

   Do <head> stránky patří tato čtveřice (v tomto pořadí!):

     <meta name="ga-measurement-id" content="GTM-K9VXNTMS" />
     <script src="lib/gtag-init.js"></script>                 ← tento soubor
     <script async src="https://www.googletagmanager.com/gtag/js?id=…"></script>
     <script src="lib/consent.js"></script>                   ← cookie lišta

   Co tento soubor dělá:
     • připraví `window.dataLayer` a stub `gtag()` (fronta příkazů),
     • nastaví **Consent Mode v2 na „denied“** – dokud uživatel nesouhlasí, nesmí
       se uložit žádná cookie; GA posílá jen „cookieless ping“ bez identifikátorů,
     • odešle `js` a `config` s ID měření.

   Knihovnu `gtag.js` načítá prohlížeč sám (atribut `async` ve značce výše), takže
   Google tag je na stránce „vidět“ i pro kontrolní nástroje Google. Povolení
   měření po kliknutí „Přijmout“ řeší `app/lib/consent.js` (přes
   `gtag('consent','update', …)`).

   ID měření se bere z `<meta name="ga-measurement-id">` (nebo z `window.QR_GA_ID`)
   a předává se dál jako `window.QR_GA_ID`. Když v HTML není (veřejné demo), jen
   se připraví prázdná fronta a nic se neodesílá.

   Čisté funkce (stav Consent Mode, čtení ID) testuje tests/unit/gtag-init.test.js. */
'use strict';

(function (global) {
  var META_NAME = 'ga-measurement-id';
  var GRANTED = 'granted';
  var DENIED = 'denied';

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Stav pro Google Consent Mode v2. Reklama zůstává vždy vypnutá. */
  function consentState(granted) {
    return {
      ad_storage: DENIED,
      ad_user_data: DENIED,
      ad_personalization: DENIED,
      analytics_storage: granted ? GRANTED : DENIED,
      functionality_storage: GRANTED,
      security_storage: GRANTED
    };
  }

  /** ID měření z `window.QR_GA_ID`, jinak z `<meta name="ga-measurement-id">`. */
  function measurementId() {
    if (global.QR_GA_ID) return String(global.QR_GA_ID).trim();

    var doc = global.document;
    var meta = doc && doc.querySelector
      ? doc.querySelector('meta[name="' + META_NAME + '"]')
      : null;

    return meta ? String(meta.getAttribute('content') || '').trim() : '';
  }

  /* ------------------------------- inicializace ---------------------------- */

  /* Fronta příkazů musí existovat vždy – i bez ID, aby `gtag()` nikdy nespadl. */
  global.dataLayer = global.dataLayer || [];
  if (typeof global.gtag !== 'function') {
    global.gtag = function () { global.dataLayer.push(arguments); };
  }

  var GA_ID = measurementId();
  if (GA_ID) {
    global.QR_GA_ID = GA_ID; /* sdílí se s lib/consent.js */
    global.gtag('js', new global.Date());
    global.gtag('consent', 'default', consentState(false));
    global.gtag('config', GA_ID);
  }

  var api = {
    META_NAME: META_NAME,
    measurementId: measurementId,
    consentState: consentState
  };

  global.QrGtagInit = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
