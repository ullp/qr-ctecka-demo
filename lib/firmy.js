/* QR-Čtečka – přepínač firem (FR-55)
   ---------------------------------------------------------------------------
   Jeden účet může být členem více firem (`profiles` má klíč na
   (user_id, company_id)). Která firma je aktivní, se pozná takto:

   1. server drží **hlavní firmu** účtu (`profiles.is_primary`, RPC
      `set_primary_company`) – ta se otevře po přihlášení na jiném zařízení,
   2. prohlížeč si pamatuje poslední volbu (`localStorage`), aby přepnutí
      vydrželo i po obnovení stránky,
   3. když uložená firma už neexistuje nebo v ní členství skončilo, použije se
      hlavní firma (a uložená volba se zahodí).

   Oprávnění jsou vázaná na firmu, takže přepnutí znamená jen znovu načíst
   data s jiným `company_id` – nic se nepřenastavuje na serveru.

   Čisté funkce (výběr aktivní firmy, popisky) testuje tests/unit/firmy.test.js. */
'use strict';

(function (global) {
  var STORAGE_KEY = 'qr-ctecka.company';

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Je záznam použitelný jako aktivní firma? */
  function isUsable(row) {
    return !!row && row.company_id && row.member_status !== 'disabled'
      && row.status !== 'suspended';
  }

  /**
   * Vybere aktivní firmu: uloženou volbu, jinak hlavní firmu, jinak první
   * použitelnou. Vrací celý záznam členství (nebo null).
   */
  function chooseActive(profiles, storedId) {
    var all = (profiles || []).filter(isUsable);
    if (!all.length) return null;

    /* FR-66: členství ve stavu `invited` čeká na schválení superadminem.
       Pokud má účet i aktivní členství, dáme mu přednost – jinak by ho
       neaktivní členství „uvěznilo“ mimo aplikaci. */
    var ready = all.filter(function (p) {
      return !p.member_status || p.member_status === 'active';
    });
    var list = ready.length ? ready : all;

    var stored = storedId
      ? list.filter(function (p) { return p.company_id === storedId; })[0]
      : null;
    if (stored) return stored;

    var primary = list.filter(function (p) { return p.is_primary; })[0];
    return primary || list[0];
  }

  /** Popisek firmy v přepínači (název + role). */
  function optionLabel(row) {
    var r = row || {};
    var role = { owner: 'majitel', accountant: 'účetní', inventorist: 'inventarizátor' }[r.role]
      || r.role || '—';

    return (r.company || '—') + ' (' + role + ')' +
      (r.status === 'pending' ? ' – čeká na schválení' : '') +
      (r.member_status === 'invited' ? ' – členství čeká na schválení' : '');
  }

  /** Má smysl zobrazit přepínač? (až od dvou firem) */
  function showsSwitcher(profiles) {
    return (profiles || []).filter(isUsable).length > 1;
  }

  /** Popis, kolik firem účet má (pro lištu a nápovědu). */
  function summary(profiles) {
    var list = (profiles || []).filter(isUsable);
    var owned = list.filter(function (p) { return p.role === 'owner'; }).length;

    return list.length + ' ' + (list.length === 1 ? 'firma' : (list.length < 5 ? 'firmy' : 'firem')) +
      ' • vlastníte ' + owned;
  }

  /* ----------------------------- localStorage ----------------------------- */

  function storedCompanyId() {
    try {
      return global.localStorage ? global.localStorage.getItem(STORAGE_KEY) : null;
    } catch (error) {
      return null;
    }
  }

  function rememberCompany(companyId) {
    try {
      if (global.localStorage) global.localStorage.setItem(STORAGE_KEY, companyId || '');
    } catch (error) { /* soukromý režim – volba se prostě neuloží */ }
  }

  function forgetCompany() {
    try {
      if (global.localStorage) global.localStorage.removeItem(STORAGE_KEY);
    } catch (error) { /* ignorujeme */ }
  }

  var api = {
    STORAGE_KEY: STORAGE_KEY,
    isUsable: isUsable,
    chooseActive: chooseActive,
    optionLabel: optionLabel,
    showsSwitcher: showsSwitcher,
    summary: summary,
    storedCompanyId: storedCompanyId,
    rememberCompany: rememberCompany,
    forgetCompany: forgetCompany
  };

  global.QrFirmy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
