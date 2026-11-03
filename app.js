/* QR-Čtečka – bootstrap aplikace (kostra pro sprint 1)
   ---------------------------------------------------------------------------
   • Přihlášení: Supabase Auth, pokud je vyplněné app/config.js; jinak DEMO režim.
   • Záložky Seznam / Štítky / Inventura zatím zobrazují prázdné stavy
     s odkazem na funkční požadavky (FR), které v nich vzniknou.
   • Náhled registrace obsahuje ověření IČO (FR-02) – stejná logika jako v DB.

   Zdroj pravdy: zadani/qr-ctecka-businesscase.md (kapitoly 4, 9 a 11). */
'use strict';

(function () {
  var cfg = window.QR_CONFIG || {};
  var $ = function (sel) { return document.querySelector(sel); };
  var state = { user: null, company: null, tab: 'seznam', sb: null };

  var ROLE_LABEL = {
    owner: '👑 Majitel',
    accountant: '🏢 Účetní',
    inventorist: '📱 Inventarizátor',
    superadmin: '🛠️ Superadmin'
  };

  function toast(message, ok) {
    var el = $('#toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast show' + (ok === false ? ' err' : '');
    window.setTimeout(function () { el.className = 'toast'; }, 3000);
  }

  function initials(text) {
    var parts = String(text || '?').trim().split(/\s+/);
    return (parts[0] || '?').charAt(0).toUpperCase() +
           (parts.length > 1 ? parts[parts.length - 1].charAt(0).toUpperCase() : '');
  }

  /* ------------------------------ režim aplikace ---------------------------- */
  function setMode() {
    var mode = $('#modeLabel');
    var notice = $('#demoNotice');
    if (cfg.CLOUD) {
      if (mode) mode.textContent = 'Připojeno k Supabase (' + cfg.SUPABASE_URL.replace(/^https?:\/\//, '') + ')';
      if (notice) notice.classList.add('hidden');
    } else {
      if (mode) mode.textContent = 'DEMO režim – Supabase není nakonfigurováno';
      if (notice) notice.classList.remove('hidden');
    }
  }

  /* --------------------------------- přihlášení ---------------------------- */
  function loadSupabaseSdk() {
    return new Promise(function (resolve, reject) {
      if (window.supabase && window.supabase.createClient) return resolve(window.supabase);
      var script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
      script.onload = function () { resolve(window.supabase); };
      script.onerror = function () { reject(new Error('Nepodařilo se načíst Supabase SDK (CDN).')); };
      document.head.appendChild(script);
    });
  }

  function client() {
    if (!state.sb) {
      if (!window.supabase || !window.supabase.createClient) {
        throw new Error('Supabase SDK není načtené.');
      }
      state.sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
    }
    return state.sb;
  }

  /* -------------------- potvrzení nevratné akce (dialog) -------------------- */
  function confirmDialog(options) {
    var settings = options || {};
    var dialog = $('#confirmDialog');

    return new Promise(function (resolve) {
      /* Prohlížeč bez <dialog> (nebo chybějící markup) – nouzově nativní dotaz. */
      if (!dialog || !dialog.showModal) {
        resolve(window.confirm(settings.text || 'Pokračovat?'));
        return;
      }

      $('#confirmTitle').textContent = settings.title || 'Potvrzení';
      $('#confirmText').textContent = settings.text || '';
      $('#confirmOk').textContent = settings.okLabel || 'Potvrdit';
      dialog.returnValue = '';

      dialog.addEventListener('close', function onClose() {
        dialog.removeEventListener('close', onClose);
        resolve(dialog.returnValue === 'ok');
      });

      dialog.showModal();
    });
  }

  /* Zadání textu (např. povinný komentář k vrácení inventury, FR-44).
     Vrací zadaný text, nebo null při zrušení. */
  function promptDialog(options) {
    var settings = options || {};
    var dialog = $('#promptDialog');
    var input = $('#promptInput');

    return new Promise(function (resolve) {
      if (!dialog || !dialog.showModal || !input) {
        var fallback = window.prompt(settings.text || '', settings.value || '');
        if (fallback === null) { resolve(null); return; }
        fallback = fallback.trim();
        if (settings.required && !fallback) { resolve(null); return; }
        resolve(fallback);
        return;
      }

      $('#promptTitle').textContent = settings.title || 'Zadání';
      $('#promptText').textContent = settings.text || '';
      $('#promptLabel').textContent = settings.label || 'Hodnota';
      $('#promptOk').textContent = settings.okLabel || 'Potvrdit';
      input.value = settings.value || '';
      input.placeholder = settings.placeholder || '';
      $('#promptError').classList.add('hidden');
      dialog.returnValue = '';

      /* Povinné pole: neuzavírat dialog, dokud není vyplněno (FR-44). */
      function onSubmit(event) {
        if (!settings.required) return;
        if (input.value.trim()) return;

        event.preventDefault();
        var error = $('#promptError');
        error.textContent = 'Toto pole je povinné.';
        error.classList.remove('hidden');
        input.focus();
      }

      var form = dialog.querySelector('form');
      if (form) form.addEventListener('submit', onSubmit);

      dialog.addEventListener('close', function onClose() {
        dialog.removeEventListener('close', onClose);
        if (form) form.removeEventListener('submit', onSubmit);
        resolve(dialog.returnValue === 'ok' ? input.value.trim() : null);
      });

      dialog.showModal();
      input.focus();
    });
  }

  /* Service worker: offline balíček aplikace (FR-39). Vyžaduje HTTPS
     nebo localhost; když registrace selže, aplikace funguje dál (jen bez
     offline režimu). */
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    try {
      /* Po instalaci nové verze (skipWaiting + clients.claim) se stránka
         sama jednou obnoví, aby uživatel vždy dostal aktuální soubory
         a nemusel dělat tvrdý reload. Při úplně prvním načtení (kdy
         service worker ještě neřídí stránku) obnovu přeskočíme. */
      var hadController = !!navigator.serviceWorker.controller;
      var reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!hadController || reloading) return;
        reloading = true;
        window.location.reload();
      });

      navigator.serviceWorker.register('sw.js').catch(function (error) {
        if (window.console) console.warn('Service worker se nezaregistroval: ' + error.message);
      });
    } catch (error) {
      if (window.console) console.warn('Service worker není dostupný: ' + error.message);
    }
  }

  /* Načte profil přihlášeného uživatele, jeho firmu a tarif s limitem
     (FR-04, kapitola 11.11 – ceny a limity jsou konfigurace v DB). */
  async function loadProfile(user) {
    var sb = client();
    var admin = await sb.from('platform_admins')
      .select('level, display_name, email')
      .eq('user_id', user.id)
      .is('disabled_at', null)
      .maybeSingle();

    var isSuperadmin = !admin.error && !!admin.data;

    /* FR-55: jeden účet může být členem více firem – načteme všechna členství
       a vybereme aktivní firmu (uložená volba → hlavní firma → první). */
    var memberships = await sb.rpc('my_profiles');
    var companies = (!memberships.error && Array.isArray(memberships.data))
      ? memberships.data : [];

    var active = window.QrFirmy ? window.QrFirmy.chooseActive(companies, window.QrFirmy.storedCompanyId())
      : (companies[0] || null);

    /* Uložená volba už neplatí (firma zrušena, členství skončilo) – zapomeneme ji. */
    if (window.QrFirmy && companies.length && active
        && window.QrFirmy.storedCompanyId() && window.QrFirmy.storedCompanyId() !== active.company_id) {
      window.QrFirmy.rememberCompany(active.company_id);
    }

    /* Superadmin platformy není členem žádné firmy (kapitola 11.12) – nemá
       řádek v public.profiles, ale do aplikace se přihlásit musí. */
    if (!active) {
      if (isSuperadmin) {
        return {
          name: (admin.data && admin.data.display_name) || user.email,
          role: 'superadmin',
          userId: user.id,
          email: (admin.data && admin.data.email) || user.email,
          company: '— (platforma)',
          companyId: null,
          companies: [],
          accountType: null,
          plan: null,
          planCode: null,
          itemLimit: null,
          isSuperadmin: true,
          cloud: true
        };
      }

      /* Účet existuje a je potvrzený, ale firma ještě není založená –
         pokračujeme dokončením registrace (FR-03 → FR-04). */
      return {
        name: user.user_metadata && user.user_metadata.company_name
          ? user.user_metadata.company_name
          : user.email,
        role: null,
        userId: user.id,
        email: user.email,
        company: '— (registrace nedokončena)',
        companyId: null,
        companies: [],
        accountType: null,
        plan: null,
        planCode: null,
        itemLimit: null,
        isSuperadmin: false,
        needsRegistration: true,
        metadata: user.user_metadata || {},
        cloud: true
      };
    }

    /* Může účet přidat další firmu? (limit z tarifu, FR-55 + FR-62) */
    var canAdd = null;
    if (window.QrFirmy && !isSuperadmin) {
      var add = await sb.rpc('user_can_add_company');
      if (!add.error) canAdd = add.data;
    }

    return {
      name: user.user_metadata && user.user_metadata.display_name
        ? user.user_metadata.display_name
        : user.email,
      role: active.role,
      userId: user.id,
      email: user.email,
      company: active.company || '—',
      companyId: active.company_id,
      companies: companies,
      canAddCompany: canAdd,
      accountType: active.account_type,
      plan: active.plan || null,
      planCode: active.plan_code || null,
      itemLimit: active.item_limit,
      companyLimit: active.company_limit,
      isSuperadmin: isSuperadmin,
      cloud: true
    };
  }

  async function signInCloud(login, password) {
    await loadSupabaseSdk();
    var email = login.indexOf('@') >= 0 ? login : login + '@' + (cfg.EMAIL_DOMAIN || 'qr-ctecka.local');
    var result = await client().auth.signInWithPassword({ email: email, password: password });
    if (result.error) throw new Error('Přihlášení se nezdařilo: ' + result.error.message);
    return loadProfile(result.data.user);
  }

  /* Obnoví přihlášení z uložené session (po obnovení stránky) – kapitola 11.9. */
  async function restoreSession() {
    if (!cfg.CLOUD) return null;
    try {
      await loadSupabaseSdk();
      var session = await client().auth.getSession();
      if (!session.data || !session.data.session) return null;
      return await loadProfile(session.data.session.user);
    } catch (error) {
      if (window.console) console.warn('Obnovení přihlášení se nezdařilo: ' + error.message);
      return null;
    }
  }

  function signInDemo(login) {
    return {
      name: login || 'Demo uživatel',
      role: 'owner',
      email: login,
      company: 'DEMO (demo režim)',
      plan: null,
      itemLimit: null,
      cloud: false
    };
  }

  /* Text odznaku tarifu v horní liště (limity se čtou z konfigurace, ne z kódu). */
  function planBadgeText(profile) {
    if (!profile.cloud) return '📴 Demo';
    if (!profile.plan) return '☁️ Cloud';
    var limit = (profile.itemLimit === null || profile.itemLimit === undefined)
      ? 'bez omezení'
      : 'limit ' + profile.itemLimit + ' kusů';
    return '☁️ ' + profile.plan + ' · ' + limit;
  }

  /* Přepínač firem (FR-55): u jedné firmy stačí název, u více firem výběr. */
  function renderCompanySwitch(profile) {
    var select = $('#companySwitch');
    var name = $('#companyName');
    var addBtn = $('#btnAddCompany');
    var list = profile.companies || [];
    var firmy = window.QrFirmy;

    if (!firmy || !select || !name) return;

    var multiple = firmy.showsSwitcher(list);

    if (multiple) {
      select.innerHTML = list.filter(firmy.isUsable).map(function (row) {
        return '<option value="' + row.company_id + '">' + esc(firmy.optionLabel(row)) + '</option>';
      }).join('');
      select.value = profile.companyId || '';
      select.classList.remove('hidden');
      name.classList.add('hidden');
      select.title = 'Přepnout firmu – ' + firmy.summary(list);
    } else {
      select.classList.add('hidden');
      name.classList.remove('hidden');
    }

    /* Přidat firmu jen tehdy, když to tarif dovolí (FR-55, FR-62). */
    if (addBtn) {
      var canAdd = profile.canAddCompany || {};
      var allowed = !!canAdd.allowed;
      addBtn.classList.toggle('hidden', !allowed);
      addBtn.title = allowed
        ? (canAdd.message || 'Přidat další firmu')
        : (canAdd.message || 'Tarif další firmu nedovoluje');
    }
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function showApp(profile) {
    state.user = profile;
    $('#loginView').classList.add('hidden');
    $('#appView').classList.remove('hidden');

    /* Firemní přihlášení (FR-10) – vazby i pro přihlašovací stránku. */
    if (profile.cloud && window.QrSso) {
      window.QrSso.init({
        getClient: client,
        loadSdk: loadSupabaseSdk,
        toast: toast,
        confirm: confirmDialog,
        cloud: true,
        companyId: profile.companyId,
        role: profile.role,
        onJoined: function () { return afterSsoJoin(); }
      });
      /* Uživatel z IdP ještě nemusí být členem firmy – nabídneme dokončení. */
      window.QrSso.checkPending().then(function (pending) {
        window.QrSso.showPending(pending);
        if (pending && pending.pending) {
          $('#ssoPendingText').textContent = pending.message || '';
        }
      }).catch(function (error) {
        if (window.console) console.warn('Kontrola SSO se nezdařila: ' + error.message);
      });
    }

    $('#userName').textContent = profile.name;
    $('#userAvatar').textContent = initials(profile.name);
    $('#userRole').textContent = ROLE_LABEL[profile.role] || profile.role || '—';
    $('#companyName').textContent = profile.company || '—';
    $('#planBadge').textContent = planBadgeText(profile);
    $('#footMeta').textContent =
      'QR-Čtečka v' + (cfg.APP_VERSION || '0.0.0') +
      ' • ' + (profile.cloud ? 'data ze Supabase' : 'kostra aplikace bez dat') +
      ' • specifikace: zadani/qr-ctecka-businesscase.md';

    renderCompanySwitch(profile);

    /* Když se přichází z partner tabu („Předat / tým“), otevře se záložka Tým. */
    var requestedTab = null;
    try {
      requestedTab = window.sessionStorage ? window.sessionStorage.getItem('qr-ctecka.tab') : null;
      if (requestedTab && window.sessionStorage) window.sessionStorage.removeItem('qr-ctecka.tab');
    } catch (error) { /* soukromý režim */ }

    switchTab(requestedTab || state.tab);
    toast(profile.cloud ? 'Přihlášeno' : 'Demo režim – přihlášení se neověřuje');

    // Data záložky „Seznam“ (inventury, majetek) – jen v cloud režimu.
    if (profile.cloud && window.QrSeznam) {
      window.QrSeznam.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        isSuperadmin: function () { return !!profile.isSuperadmin; }
      });
      window.QrSeznam.load().catch(function (error) {
        if (window.console) console.warn('Načtení seznamu se nezdařilo: ' + error.message);
      });
    }

    // RFID tagy (FR-57) – pracují s inventurou a výběrem ze záložky „Seznam“.
    if (profile.cloud && window.QrRfid) {
      window.QrRfid.init({
        getClient: client,
        toast: toast,
        cloud: true,
        inventoryId: function () {
          var s = window.QrSeznam ? window.QrSeznam.getState() : {};
          return s.inventory ? s.inventory.id : null;
        },
        selectedIds: function () {
          return window.QrSeznam ? window.QrSeznam.selectedIds() : [];
        },
        onChanged: function () {
          return window.QrSeznam ? window.QrSeznam.load() : null;
        }
      });
      window.QrRfid.load().catch(function (error) {
        if (window.console) console.warn('Načtení RFID se nezdařilo: ' + error.message);
      });
    }

    /* Partnerské provize a vyúčtování (FR-56, 12.4) – záložka „Provize“ pro
       partnera, záložka „Partneři“ pro superadmina. */
    if (profile.cloud && window.QrProvize) {
      window.QrProvize.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        prompt: promptDialog,
        cloud: true,
        isSuperadmin: !!profile.isSuperadmin
      });

      /* Záložku „Partneři“ vidí jen superadmin. */
      var adminTab = $('#tabBtnPartneri');
      if (adminTab) adminTab.classList.toggle('hidden', !profile.isSuperadmin);
      if (profile.isSuperadmin) {
        window.QrProvize.loadAdmin().catch(function (error) {
          if (window.console) console.warn('Načtení partnerů se nezdařilo: ' + error.message);
        });

        /* Platby klientů a doúčtnění (FR-56, 12.4) – evidence pohledávek a
           propojení vyúčtování s naším fakturačním systémem. */
        if (window.QrDoucneni) {
          window.QrDoucneni.init({
            getClient: client,
            toast: toast,
            confirm: confirmDialog,
            prompt: promptDialog
          });
          window.QrDoucneni.load().catch(function (error) {
            if (window.console) console.warn('Načtení plateb klientů se nezdařilo: ' + error.message);
          });
        }
      }
    }

    // Záložka „Štítky“ (náhled a tisk) pracuje s daty ze záložky „Seznam“.
    if (profile.cloud && window.QrStitky) {
      window.QrStitky.init({
        getClient: client,
        toast: toast,
        seznamState: function () {
          return window.QrSeznam ? window.QrSeznam.getState() : {};
        }
      });
      window.QrStitky.load().catch(function (error) {
        if (window.console) console.warn('Načtení štítků se nezdařilo: ' + error.message);
      });
    }

    // Záložka „Inventura“ – terénní skenování.
    if (profile.cloud && window.QrTeren) {
      // Offline režim (FR-39): fronta skenů + přednačtený seznam kusů.
      if (window.QrOffline) {
        window.QrOffline.init({
          getClient: client,
          toast: toast,
          onFlushed: function (sent) {
            if (sent && window.QrTeren) {
              window.QrTeren.loadItems().catch(function () { /* obnovení stavu */ });
              window.QrTeren.loadScans().catch(function () { /* obnovení skenů */ });
            }
          }
        });
        window.QrOffline.load();
      }

      window.QrTeren.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        user: function () { return { id: profile.userId, role: profile.role }; }
      });
      window.QrTeren.load().catch(function (error) {
        if (window.console) console.warn('Načtení terénu se nezdařilo: ' + error.message);
      });

      // Foto a dokument k položce (FR-34) – navázáno na vybraný kus v terénu.
      if (window.Foto) {
        window.Foto.init({ getClient: client, toast: toast, confirm: confirmDialog });
        window.Foto.clear();
      }

      // Přebytek na místě (FR-35) – kus, který v seznamu není.
      if (window.QrPrebytek) {
        window.QrPrebytek.init({
          getClient: client,
          toast: toast,
          onSaved: function () {
            window.QrTeren.loadItems().catch(function () { /* obnovení seznamu */ });
            window.QrTeren.loadScans().catch(function () { /* obnovení skenů */ });
            window.QrTeren.refreshSubmitCheck();
          }
        });
      }

      // Průběh naživo (FR-38, FR-40) a odhad dokončení (FR-41).
      if (window.QrLive) {
        window.QrLive.init({
          getClient: client,
          /* Po každé obnově se dorovná i průběh v terénu (FR-38). */
          onRefreshed: function () {
            if (window.QrTeren) {
              window.QrTeren.refreshProgress().catch(function () { /* obnova */ });
            }
          },
          onStatus: function (mode) {
            if (mode === 'polling' && window.console) {
              console.info('Realtime není k dispozici – průběh se obnovuje dotazem.');
            }
          }
        });
      }
    }

    // Superadmin: záložka „Platforma“ (přehled firem a změna stavu, FR-64/FR-65).
    var platformTab = $('#tabBtnPlatforma');
    if (platformTab) platformTab.classList.toggle('hidden', !profile.isSuperadmin);

    if (profile.cloud && profile.isSuperadmin && window.QrPlatforma) {
      window.QrPlatforma.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        prompt: promptDialog
      });
      window.QrPlatforma.load().catch(function (error) {
        if (window.console) console.warn('Načtení platformy se nezdařilo: ' + error.message);
      });
    }

    // Ceník (FR-58 … FR-60, FR-68) – mění jen superadmin.
    if (profile.cloud && profile.isSuperadmin && window.QrCenik) {
      window.QrCenik.init({ getClient: client, toast: toast, confirm: confirmDialog });
      window.QrCenik.load().catch(function (error) {
        if (window.console) console.warn('Načtení ceníku se nezdařilo: ' + error.message);
      });
    }

    // Majitel (a superadmin) spravuje tým – záložka „Tým“ (FR-05, FR-08).
    var canManageTeam = profile.role === 'owner' || profile.isSuperadmin;
    var teamTab = $('#tabBtnTym');
    if (teamTab) teamTab.classList.toggle('hidden', !canManageTeam);

    // Firemní přihlášení (FR-10) – nastavuje majitel, záložka „SSO“.
    if (profile.cloud && canManageTeam && window.QrSso) {
      window.QrSso.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        loadSdk: loadSupabaseSdk,
        companyId: profile.companyId,
        role: profile.role
      });
      window.QrSso.loadSettings().catch(function (error) {
        if (window.console) console.warn('Načtení SSO se nezdařilo: ' + error.message);
      });
    }

    if (profile.cloud && canManageTeam && window.QrTym) {
      window.QrTym.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        config: cfg,
        user: function () {
          return {
            id: profile.userId,
            role: profile.role,
            companyId: profile.companyId,
            isSuperadmin: profile.isSuperadmin
          };
        },
        limit: function () { return profile.itemLimit; },
        /* Po přechodu B2C ↔ B2B (FR-76) se má lišta i limity přenačíst. */
        onAccountChanged: function (result) {
          toast(result.message || 'Typ účtu změněn.', true);
          window.setTimeout(function () { window.location.reload(); }, 1200);
        }
      });
      window.QrTym.load().catch(function (error) {
        if (window.console) console.warn('Načtení týmu se nezdařilo: ' + error.message);
      });

      // Záloha a obnova firmy (FR-49) – jen majitel.
      if (window.QrZaloha) {
        window.QrZaloha.init({
          getClient: client,
          toast: toast,
          confirm: confirmDialog,
          companyId: function () { return profile.companyId; },
          onRestored: function () {
            window.QrTym.load().catch(function () { /* obnova týmu */ });
            if (window.QrTeren) {
              window.QrTeren.load().catch(function () { /* obnova terénu */ });
            }
          }
        });
      }

      // Dvoufázové ověření (FR-09) – karta pro majitele a superadmina.
      if (window.QrZabezpeceni) {
        window.QrZabezpeceni.init({
          getClient: client,
          toast: toast,
          confirm: confirmDialog,
          prompt: promptDialog
        });
        window.QrZabezpeceni.load().catch(function () { /* stav se načte při akci */ });

        /* Po přihlášení se rovnou zeptáme na kód, když je potřeba (FR-09).
           Uživatel tak nedostane nesrozumitelnou chybu od serveru. */
        window.QrZabezpeceni.ensureStepUp(true).catch(function () { /* bez 2FA se nic neděje */ });
      }

      // Partner / účetní režim (FR-56) – záložka „Klienti“.
      if (window.QrPartner) {
        window.QrPartner.init({
          getClient: client,
          toast: toast,
          confirm: confirmDialog,
          /* Záložku ukážeme jen tomu, kdo má partner režim zapnutý v ceníku. */
          onStatus: function (partner) {
            var tab = $('#tabBtnKlienti');
            if (tab) tab.classList.toggle('hidden', !partner);

            /* Provize (12.4) mají smysl jen s partner režimem. */
            var provizeTab = $('#tabBtnProvize');
            if (provizeTab) provizeTab.classList.toggle('hidden', !partner);
          },
          onChanged: function () {
            window.setTimeout(function () { window.location.reload(); }, 800);
          }
        });
        window.QrPartner.load().catch(function () { /* bez partner režimu se nic neděje */ });
      }
    }

    // Poslední přihlášení (FR-08) – pro přehled členů týmu.
    if (profile.cloud) {
      client().rpc('touch_last_seen', {}).catch(function () { /* není kritické */ });
    }

    // Nástěnka a audit (FR-50, FR-51) – vidí majitel, účetní a superadmin.
    var canOverview = profile.role === 'owner' || profile.role === 'accountant'
      || profile.isSuperadmin;
    var overviewTab = $('#tabBtnPrehled');
    if (overviewTab) overviewTab.classList.toggle('hidden', !canOverview);

    if (profile.cloud && canOverview && window.QrPrehled) {
      window.QrPrehled.init({
        getClient: client,
        toast: toast,
        user: function () { return { id: profile.userId, role: profile.role }; }
      });
      window.QrPrehled.load().catch(function (error) {
        if (window.console) console.warn('Načtení přehledu se nezdařilo: ' + error.message);
      });
    }

    // API klíče (FR-53) – vytváří je účetní/majitel v záložce Přehled.
    if (profile.cloud && canOverview && window.QrApiKeys) {
      window.QrApiKeys.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        user: function () { return { id: profile.userId, role: profile.role }; }
      });
      window.QrApiKeys.load().catch(function (error) {
        if (window.console) console.warn('Načtení API klíčů se nezdařilo: ' + error.message);
      });
    }

    // Napojení na účetní systémy (FR-54) – předvolby pro export i import.
    if (profile.cloud && window.QrIntegrace) {
      window.QrIntegrace.init({
        getClient: client,
        toast: toast,
        inventoryId: function () {
          return window.QrArchiv ? window.QrArchiv.getState().current : null;
        }
      });
      window.QrIntegrace.load().catch(function (error) {
        if (window.console) console.warn('Načtení předvoleb se nezdařilo: ' + error.message);
      });
    }

    // Archiv: schválení inventury a dokončené inventury (FR-43 … FR-46).
    var canArchive = profile.role === 'owner' || profile.role === 'accountant'
      || profile.isSuperadmin;
    var archiveTab = $('#tabBtnArchiv');
    if (archiveTab) archiveTab.classList.toggle('hidden', !canArchive);

    if (profile.cloud && canArchive && window.QrArchiv) {
      window.QrArchiv.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        prompt: promptDialog,
        user: function () { return { id: profile.userId, role: profile.role }; }
      });
      window.QrArchiv.load().catch(function (error) {
        if (window.console) console.warn('Načtení archivu se nezdařilo: ' + error.message);
      });
    }

    // Export výsledku (FR-48) – data dodává server, soubor sestaví prohlížeč.
    if (profile.cloud && canArchive && window.QrExportUi) {
      window.QrExportUi.init({
        getClient: client,
        toast: toast,
        user: function () { return { id: profile.userId, role: profile.role }; }
      });
      window.QrExportUi.load().catch(function (error) {
        if (window.console) console.warn('Načtení exportů se nezdařilo: ' + error.message);
      });
    }

    /* Dorovnání průvodce podle viditelných kroků (role, partner režim). */
    refreshWizard();
  }

  function hideApp() {
    state.user = null;
    $('#appView').classList.add('hidden');
    $('#loginView').classList.remove('hidden');
    $('#loginPass').value = '';
    document.body.classList.remove('wizard-on');
    if (window.QrSso) window.QrSso.showPending(null);
    var pendingBox = $('#ssoPendingBox');
    if (pendingBox) pendingBox.classList.add('hidden');
  }

  /* Po připojení SSO uživatele k firmě znovu načteme profil (FR-10). */
  async function afterSsoJoin() {
    try {
      var result = await client().auth.getUser();
      if (result.data && result.data.user) showApp(await loadProfile(result.data.user));
    } catch (error) {
      if (window.console) console.warn('Obnovení profilu po připojení se nezdařilo: ' + error.message);
    }
  }

  /* ----------------------------------- záložky ------------------------------ */
  function switchTab(name) {
    state.tab = name;
    document.querySelectorAll('.tab').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.tab === name);
    });
    document.querySelectorAll('.panel').forEach(function (panel) {
      panel.classList.toggle('active', panel.id === 'tab-' + name);
    });

    /* Záložka Štítky čte data ze záložky Seznam – při přepnutí je osvěžíme,
       aby náhled odpovídal aktuálnímu filtru a skupinám. */
    if (name === 'stitky' && state.user && state.user.cloud && window.QrStitky) {
      window.QrStitky.load().catch(function (error) {
        if (window.console) console.warn('Načtení štítků se nezdařilo: ' + error.message);
      });
    }

    /* V terénu je potřeba aktuální průběh a historie skenů. */
    if (name === 'inventura' && state.user && state.user.cloud && window.QrTeren) {
      window.QrTeren.load().catch(function (error) {
        if (window.console) console.warn('Načtení terénu se nezdařilo: ' + error.message);
      });
    }

    /* Přehled klientů se obnovuje při každém otevření (FR-56). */
    if (name === 'klienti' && state.user && state.user.cloud && window.QrPartner) {
      window.QrPartner.load().catch(function (error) {
        if (window.console) console.warn('Načtení klientů se nezdařilo: ' + error.message);
      });
    }

    /* Superadmin obnoví přehled firem při každém otevření záložky. */
    if (name === 'platforma' && state.user && state.user.isSuperadmin && window.QrPlatforma) {
      window.QrPlatforma.load().catch(function (error) {
        if (window.console) console.warn('Načtení platformy se nezdařilo: ' + error.message);
      });
    }

    /* Tým se může změnit z jiného zařízení – při otevření záložky obnovíme. */
    if (name === 'tym' && state.user && state.user.cloud && window.QrTym) {
      window.QrTym.load().catch(function (error) {
        if (window.console) console.warn('Načtení týmu se nezdařilo: ' + error.message);
      });
    }

    /* Stav SSO se může změnit (např. u poskytovatele identity) – obnovíme (FR-10). */
    if (name === 'sso' && state.user && state.user.cloud && window.QrSso) {
      window.QrSso.loadSettings().catch(function (error) {
        if (window.console) console.warn('Načtení SSO se nezdařilo: ' + error.message);
      });
    }

    /* Karta RFID patří k inventuře vybrané v záložce Seznam (FR-57). */
    if (name === 'seznam' && state.user && state.user.cloud && window.QrRfid) {
      window.QrRfid.load().catch(function (error) {
        if (window.console) console.warn('Načtení RFID se nezdařilo: ' + error.message);
      });
    }

    /* Provize se mohou změnit novým předplatným klienta – obnovíme (FR-56). */
    if (name === 'provize' && state.user && state.user.cloud && window.QrProvize) {
      window.QrProvize.load().catch(function (error) {
        if (window.console) console.warn('Načtení provizí se nezdařilo: ' + error.message);
      });
    }

    /* Přehled partnerů obnoví superadmin při každém otevření záložky (12.4). */
    if (name === 'partneri' && state.user && state.user.isSuperadmin && window.QrProvize) {
      window.QrProvize.loadAdmin().catch(function (error) {
        if (window.console) console.warn('Načtení partnerů se nezdařilo: ' + error.message);
      });
    }

    syncNavMore(name);
    refreshWizard();
  }

  /* ------------------------- průvodce krok za krokem ------------------------ */
  /* Pořadí hlavních kroků inventury – odpovídá tlačítkům .tab-step v index.html. */
  var WIZARD_STEPS = [
    { tab: 'seznam', label: 'Příprava seznamu a import' },
    { tab: 'stitky', label: 'Tisk QR štítků' },
    { tab: 'inventura', label: 'Skenování v terénu' },
    { tab: 'prehled', label: 'Dokončení a přehled' }
  ];

  /* Viditelné kroky = ty, jejichž tlačítko není skryté (podle role a oprávnění). */
  function visibleSteps() {
    return WIZARD_STEPS.filter(function (step) {
      var btn = document.querySelector('.tab[data-tab="' + step.tab + '"]');
      return btn && !btn.classList.contains('hidden');
    });
  }

  function stepIndex(tab) {
    var steps = visibleSteps();
    for (var i = 0; i < steps.length; i++) {
      if (steps[i].tab === tab) return i;
    }
    return -1;
  }

  /* Dorovná spodní lištu průvodce (Zpět / Pokračovat + tečky) podle aktivní záložky. */
  function refreshWizard() {
    var bar = $('#wizardBar');
    if (!bar) return;

    var steps = visibleSteps();
    var index = stepIndex(state.tab);

    if (index === -1) {
      bar.classList.add('hidden');
      document.body.classList.remove('wizard-on');
      return;
    }

    bar.classList.remove('hidden');
    document.body.classList.add('wizard-on');

    var progress = $('#wizProgress');
    if (progress) {
      progress.textContent = 'Krok ' + (index + 1) + ' z ' + steps.length + ' · ' + steps[index].label;
    }

    var dots = $('#wizDots');
    if (dots) {
      dots.innerHTML = steps.map(function (step, i) {
        var cls = i === index ? 'on' : (i < index ? 'done' : '');
        return '<i class="' + cls + '"></i>';
      }).join('');
    }

    var back = $('#wizBack');
    if (back) back.classList.toggle('hidden', index === 0);

    var next = $('#wizNext');
    if (next) {
      next.classList.toggle('hidden', index === steps.length - 1);
      next.textContent = 'Pokračovat →';
    }

    scrollActiveStepIntoView();
  }

  /* Na telefonu je horní lišta kroků posuvná – aktivní krok vždy dorovnáme. */
  function scrollActiveStepIntoView() {
    var tabs = document.querySelector('.tabs');
    var active = document.querySelector('.tabs .tab.active');
    if (!tabs || !active || tabs.scrollWidth <= tabs.clientWidth) return;
    var tRect = tabs.getBoundingClientRect();
    var aRect = active.getBoundingClientRect();
    if (aRect.left < tRect.left) {
      tabs.scrollLeft -= (tRect.left - aRect.left) + 8;
    } else if (aRect.right > tRect.right) {
      tabs.scrollLeft += (aRect.right - tRect.right) + 8;
    }
  }

  /* Přepne na předchozí (−1) nebo následující (+1) viditelný krok průvodce. */
  function wizardStep(delta) {
    var steps = visibleSteps();
    var index = stepIndex(state.tab);
    var target = steps[index + delta];
    if (target) switchTab(target.tab);
  }

  /* Menu „Nastavení" zvýrazní, když je otevřená některá z jeho záložek. */
  function syncNavMore(name) {
    var more = $('#navMore');
    if (!more) return;
    var btn = more.querySelector('.tab[data-tab="' + name + '"]');
    var isActive = !!(btn && !btn.classList.contains('hidden'));
    more.classList.toggle('has-active', isActive);
  }

  /* Změny viditelnosti záložek (role, partner režim) → přepočítat kroky. */
  function watchTabVisibility() {
    if (typeof MutationObserver === 'undefined') return;
    var nav = document.querySelector('.app-nav');
    if (!nav) return;
    var observer = new MutationObserver(function () { refreshWizard(); });
    Array.prototype.forEach.call(nav.querySelectorAll('.tab'), function (btn) {
      observer.observe(btn, { attributes: true, attributeFilter: ['class'] });
    });
  }

  /* ------------------------------ obnova hesla (FR-07) --------------------- */
  function handleRecoveryLink() {
    var hash = String(window.location.hash || '');
    if (hash.indexOf('type=recovery') === -1) return false;

    if (window.QrRegistrace) window.QrRegistrace.openPasswordReset();
    return true;
  }

  /* -------- přihlášený bez firmy: pozvánka, nebo dokončení registrace ------- */
  async function routeUnregistered(profile, errBox) {
    var invitation = await client().rpc('my_invitation', {});

    if (!invitation.error && invitation.data) {
      var accepted = await confirmDialog({
        title: 'Přijmout pozvánku',
        text: 'Byli jste pozváni do firmy „' + invitation.data.company_name + '“ (role: ' +
          (ROLE_LABEL[invitation.data.role] || invitation.data.role) + '). Přijmout pozvánku?',
        okLabel: 'Přijmout pozvánku'
      });

      if (accepted) {
        var result = await client().rpc('accept_invitation', {});

        if (result.error) {
          errBox.textContent = 'Pozvánku nelze přijmout: ' + result.error.message;
          errBox.classList.remove('hidden');
          return;
        }

        var restored = await restoreSession();
        if (restored && !restored.needsRegistration) {
          showApp(restored);
          toast((result.data && result.data.message) || 'Pozvánka přijata.');
          return;
        }
      }
    }

    window.QrRegistrace.open('complete', profile.metadata);
    toast('Doplňte prosím údaje o firmě nebo o sobě (FR-04).');
  }

  /* ------------------------------------ start ------------------------------- */
  function init() {
    setMode();

    $('#loginForm').addEventListener('submit', async function (event) {
      event.preventDefault();
      var login = $('#loginUser').value.trim();
      var password = $('#loginPass').value;
      var errBox = $('#loginError');
      errBox.classList.add('hidden');

      try {
        var profile = cfg.CLOUD ? await signInCloud(login, password) : signInDemo(login);

        if (profile.needsRegistration) {
          await routeUnregistered(profile, errBox);
        } else {
          showApp(profile);
        }
      } catch (error) {
        errBox.textContent = error.message;
        errBox.classList.remove('hidden');
      }
    });

    $('#btnLogout').addEventListener('click', async function () {
      if (state.sb) { try { await state.sb.auth.signOut(); } catch (e) { /* ignorujeme */ } }
      if (window.QrFirmy) window.QrFirmy.forgetCompany();
      hideApp();
    });

    /* Přepínač firem (FR-55): volba se uloží a aplikace se načte s jinou firmou. */
    var companySelect = $('#companySwitch');
    if (companySelect) {
      companySelect.addEventListener('change', async function () {
        var cid = companySelect.value;
        if (!cid || !state.sb) return;

        /* Hlavní firmu držíme i na serveru, aby se správně otevřela i jinde. */
        try { await state.sb.rpc('set_primary_company', { cid: cid }); } catch (error) { /* nevadí */ }
        if (window.QrFirmy) window.QrFirmy.rememberCompany(cid);
        window.location.reload();
      });
    }

    var addCompanyBtn = $('#btnAddCompany');
    if (addCompanyBtn) {
      addCompanyBtn.addEventListener('click', function () {
        if (!window.QrRegistrace) return;
        window.QrRegistrace.open('additional', {
          email: (state.user && state.user.email) || '',
          display_name: (state.user && state.user.name) || ''
        });
      });
    }

    document.querySelectorAll('.tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchTab(btn.dataset.tab);
        /* Po výběru záložky v menu „Nastavení" menu zavřeme. */
        var more = $('#navMore');
        if (more && more.contains(btn)) more.open = false;
      });
    });

    /* Průvodce krokem: tlačítka Zpět / Pokračovat ve spodní liště. */
    var wizBack = $('#wizBack');
    if (wizBack) wizBack.addEventListener('click', function () { wizardStep(-1); });
    var wizNext = $('#wizNext');
    if (wizNext) wizNext.addEventListener('click', function () { wizardStep(1); });
    watchTabVisibility();

    // Registrace (FR-01 … FR-06, FR-74, FR-75) a obnova hesla (FR-07).
    if (window.QrRegistrace) {
      window.QrRegistrace.init({
        getClient: client,
        toast: toast,
        onRegistered: async function (payload) {
          /* Po přidání další firmy (FR-55) se do ní rovnou přepneme. */
          if (payload && payload.additional && payload.company_id && window.QrFirmy) {
            window.QrFirmy.rememberCompany(payload.company_id);
            window.location.reload();
            return;
          }

          /* Po dokončení registrace obnovíme profil a pustíme uživatele dál. */
          var restored = await restoreSession();
          if (restored && !restored.needsRegistration) showApp(restored);
        }
      });
    }

    var register = $('#btnRegister');
    if (register) register.addEventListener('click', function () { window.QrRegistrace.open('new'); });

    var forgot = $('#btnForgot');
    if (forgot) forgot.addEventListener('click', function () { window.QrRegistrace.sendResetLink(); });

    handleRecoveryLink();

    /* Firemní přihlášení (FR-10) – vazby na přihlašovací stránce musí být
       aktivní ještě před přihlášením (zjištění podle domény a přesměrování). */
    if (cfg.CLOUD && window.QrSso) {
      window.QrSso.init({
        getClient: client,
        loadSdk: loadSupabaseSdk,
        toast: toast,
        confirm: confirmDialog,
        cloud: true
      });
    }
    registerServiceWorker();

    // Obnovení přihlášení po obnovení stránky a reakce na odhlášení/expiraci session.
    if (cfg.CLOUD) {
      restoreSession().then(function (profile) {
        if (state.sb) {
          state.sb.auth.onAuthStateChange(function (event) {
            if (event === 'SIGNED_OUT') hideApp();
          });
        }
        if (profile) showApp(profile);
      });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
