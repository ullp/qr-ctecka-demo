/* QR-Čtečka – konfigurace aplikace
   ---------------------------------------------------------------------------
   1) Založte projekt v Supabase a spusťte migrace ze složky supabase/migrations.
   2) V Supabase → Project Settings → API zkopírujte Project URL a anon klíč.
   3) Vyplňte hodnoty níže – nebo (doporučeno pro vývoj) nechte tento soubor
      prázdný a vytvořte app/config.local.js (je v .gitignore) s přepsáním
      hodnot; postup viz README.md v kořeni repozitáře.

   Dokud jsou hodnoty prázdné, běží aplikace v DEMO režimu – přihlášení se
   neověřuje proti serveru a záložky jsou prázdné (kostra pro vývoj).
   Anon klíč je veřejný z principu – přístup chrání RLS pravidla (viz specifikace,
   kapitola 11.9). */
'use strict';

window.QR_CONFIG = {
  SUPABASE_URL: 'https://knirbrzowhhfduwcpbwm.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtuaXJicnpvd2hoZmR1d2NwYndtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM3Mjc2MzYsImV4cCI6MjEwOTMwMzYzNn0.vl2fu3yYzqoeXweHiHAEugJcdc5LBwHMAhOFu74T1MM',
  APP_VERSION: '0.2.0'
};

// Odvozená hodnota – needitujte. Je definovaná jako getter, takže se vždy počítá
// z aktuálních hodnot – i když je přepíše app/config.local.js (načítá se až za
// tímto souborem a zůstává mimo git).
Object.defineProperty(window.QR_CONFIG, 'CLOUD', {
  get: function () {
    return Boolean(this.SUPABASE_URL && this.SUPABASE_ANON_KEY);
  },
  enumerable: true
});
