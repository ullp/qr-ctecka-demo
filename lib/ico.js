/* QR-Čtečka – ověření IČO (klientská část, FR-02)
   ---------------------------------------------------------------------------
   Stejná logika jako v databázi (public.is_valid_ico) – klient ji používá
   k okamžité zpětné vazbě ve formuláři, server zůstává jediná autorita.

   Pravidlo: 8 číslic, vážený součet prvních sedmi vahami 8..2,
   d8 = 11 - (s mod 11); při (s mod 11) = 0 je d8 = 1. */
'use strict';

(function (global) {
  /** Doplní levé nuly na 8 číslic; prázdný vstup → '' */
  function normalizeIco(value) {
    var digits = String(value == null ? '' : value).replace(/\D/g, '');
    return digits ? digits.padStart(8, '0') : '';
  }

  /** Vrací true, pokud je IČO platné (formát i kontrolní součet). */
  function isValidIco(value) {
    var ico = normalizeIco(value);
    if (!/^[0-9]{8}$/.test(ico)) return false;

    var sum = 0;
    for (var i = 0; i < 7; i++) {
      sum += Number(ico.charAt(i)) * (8 - i);
    }
    var remainder = sum % 11;
    var expected = remainder === 0 ? 1 : 11 - remainder;
    return expected === Number(ico.charAt(7));
  }

  /** Formátuje IČO pro zobrazení (1234567 → 1234567, 8 číslic beze změny). */
  function formatIco(value) {
    var ico = normalizeIco(value);
    return ico.replace(/^0+(?=\d)/, '');
  }

  global.Ico = { normalizeIco: normalizeIco, isValidIco: isValidIco, formatIco: formatIco };
})(typeof window !== 'undefined' ? window : globalThis);

// export pro Node (unit testy)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).Ico;
}
