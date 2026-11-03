/* QR-Čtečka – ověření IČO v ARES a firemní e-mailové domény (FR-01, FR-02, FR-06)
   ---------------------------------------------------------------------------
   ARES REST API je veřejné, bez klíče a s CORS `*` (kapitola 11.3, ADR-07),
   takže ho volá přímo prohlížeč. Server zůstává autorita pro uložení – tady
   jde o okamžitou zpětnou vazbu a předvyplnění formuláře.

   Blacklist veřejných domén je stejný jako v databázi
   (`public.is_business_email_domain`, migrace 0001). */
'use strict';

(function (global) {
  var ARES_URL = 'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/';

  /* Veřejní poskytovatelé – u B2B registrace nepovolujeme (FR-06). */
  var PUBLIC_DOMAINS = [
    'gmail.com', 'googlemail.com', 'seznam.cz', 'email.cz', 'centrum.cz', 'volny.cz',
    'atlas.cz', 'post.cz', 'tiscali.cz', 'outlook.com', 'hotmail.com', 'live.com',
    'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'yahoo.com', 'zoho.com',
    'example.com', 'example.org', 'local'
  ];

  /** Doména z e-mailové adresy (malými písmeny) nebo null. */
  function emailDomain(email) {
    var parts = String(email == null ? '' : email).toLowerCase().split('@');
    return parts.length === 2 && parts[1] ? parts[1] : null;
  }

  /** Je doména použitelná pro B2B (tj. není na blacklistu veřejných)? */
  function isBusinessDomain(domain) {
    var value = String(domain == null ? '' : domain).toLowerCase().trim();
    return !!value && PUBLIC_DOMAINS.indexOf(value) === -1;
  }

  /**
   * Převede odpověď ARES na data pro firemní profil (FR-04).
   * Vrací { ico, name, dic, address: { street, city, zip, text }, legal_form, nace }.
   */
  function mapAresResponse(data) {
    var d = data || {};
    var sidlo = d.sidlo || {};
    var street = sidlo.nazevUlice || '';

    if (sidlo.cisloDomovni) {
      var number = String(sidlo.cisloDomovni);
      if (sidlo.cisloOrientacni) {
        number += '/' + sidlo.cisloOrientacni + (sidlo.cisloOrientacniPismeno || '');
      }
      street = street ? street + ' ' + number : number;
    }

    return {
      ico: d.ico || '',
      name: d.obchodniJmeno || '',
      dic: d.dic || '',
      address: {
        street: street,
        city: sidlo.nazevObce || '',
        zip: sidlo.psc ? String(sidlo.psc) : '',
        text: sidlo.textovaAdresa || ''
      },
      legal_form: d.pravniForma || '',
      nace: (d.czNace2008 || []).slice(0, 5).join(', ')
    };
  }

  /**
   * Dotaz na ARES. Vrací { ok, data } nebo { ok:false, error, notFound }.
   * Chybějící IČO v ARES pozná podle HTTP 404 (kód NENALEZENO).
   */
  async function lookup(ico) {
    var value = String(ico == null ? '' : ico).replace(/\D/g, '');

    if (!/^[0-9]{8}$/.test(value)) {
      return { ok: false, error: 'IČO musí mít 8 číslic.' };
    }

    try {
      var response = await global.fetch(ARES_URL + value, { headers: { Accept: 'application/json' } });

      if (response.status === 404) {
        return { ok: false, notFound: true, error: 'IČO v ARES neexistuje – zkontrolujte prosím číslo.' };
      }
      if (!response.ok) {
        return { ok: false, error: 'ARES vrátil chybu (HTTP ' + response.status + ').' };
      }

      return { ok: true, data: mapAresResponse(await response.json()) };
    } catch (error) {
      return {
        ok: false,
        error: 'ARES je nedostupný – vyplňte údaje ručně, ověření proběhne později (FR-02).'
      };
    }
  }

  global.Ares = {
    ARES_URL: ARES_URL,
    PUBLIC_DOMAINS: PUBLIC_DOMAINS,
    emailDomain: emailDomain,
    isBusinessDomain: isBusinessDomain,
    mapAresResponse: mapAresResponse,
    lookup: lookup
  };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).Ares;
}
