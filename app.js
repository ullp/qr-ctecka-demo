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

  /* Chybová řádka (upravaFaziCline.md): chyby se zobrazují v řádku nad obsahem,
     aby se dal text označit a zkopírovat (nikoli v popupu). */
  function showErrorLine(message) {
    var line = $('#errorLine');
    var text = $('#errorText');
    if (!line || !text) return;
    text.textContent = String(message == null ? '' : message);
    line.classList.remove('hidden');
    if (line.scrollIntoView) line.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function hideErrorLine() {
    var line = $('#errorLine');
    if (line) line.classList.add('hidden');
  }

  function toast(message, ok) {
    if (ok === false) {
      showErrorLine(message);
      return;
    }

    var el = $('#toast');
    if (!el) return;
    hideErrorLine(); /* akce se povedla – starší chyba už neplatí */
    el.textContent = message;
    el.className = 'toast show';
    window.setTimeout(function () { el.className = 'toast'; }, 3000);
  }

  function initials(text) {
    var parts = String(text || '?').trim().split(/\s+/);
    return (parts[0] || '?').charAt(0).toUpperCase() +
           (parts.length > 1 ? parts[parts.length - 1].charAt(0).toUpperCase() : '');
  }

  /* ------------------------------ režim aplikace ---------------------------- */
  function setMode() {
    var modes = document.querySelectorAll('[data-mode-label]');
    var notice = $('#demoNotice');
    var html = cfg.CLOUD
      ? 'Aplikace nejen pro účetní od ' +
        '<a href="https://www.iqhelp.cz" target="_blank" rel="noopener noreferrer">IQ Help</a>'
      : 'DEMO režim – Supabase není nakonfigurováno';

    modes.forEach(function (el) { el.innerHTML = html; });

    if (notice) notice.classList.toggle('hidden', !!cfg.CLOUD);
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
      companyStatus: active.status || null,
      memberStatus: active.member_status || null,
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

  async function signInCloud(login, password, captchaToken) {
    await loadSupabaseSdk();
    var email = login.indexOf('@') >= 0 ? login : login + '@' + (cfg.EMAIL_DOMAIN || 'qr-ctecka.local');

    /* Captcha (Cloudflare Turnstile) – token je jednorázový, po pokusu ho zrušíme. */
    var options = captchaToken ? { captchaToken: captchaToken } : undefined;
    var result = await client().auth.signInWithPassword({
      email: email,
      password: password,
      options: options
    });

    if (window.QrCaptcha) window.QrCaptcha.reset('#captchaLogin');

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
    var addBtn = $('#btnAddEntity');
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

    /* Tlačítko „Přidat entitu" (upravaFaziCline.md) – v cloud režimu vždy
       k dispozici, protože entita je povinným nadřazeným objektem inventury. */
    if (addBtn) {
      addBtn.classList.toggle('hidden', !profile.cloud);
      addBtn.title = 'Přidat entitu – oddělení, budova, provoz nebo pobočka';
    }
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* FR-65 + FR-66: firma i členství musí být schválené superadminem,
     jinak se uživatel do aplikace nepustí. */
  function isApproved(profile) {
    if (!profile) return false;
    if (profile.isSuperadmin) return true;

    var companySt = profile.companyStatus;
    if (companySt && companySt !== 'active') return false;

    var memberSt = profile.memberStatus;
    if (memberSt && memberSt !== 'active') return false;

    return true;
  }

  /* Obrazovka „čeká na schválení“ (FR-65 firma, FR-66 členství). */
  function showApproval(profile) {
    state.user = null;
    $('#appView').classList.add('hidden');
    var landing = $('#landingView'); if (landing) landing.classList.add('hidden');
    $('#loginView').classList.remove('hidden');

    var name = (profile && (profile.company || profile.email)) || '';
    var memberPending = !!(profile && profile.memberStatus && profile.memberStatus !== 'active');
    var companyPending = !!(profile && profile.companyStatus && profile.companyStatus !== 'active');

    var text = $('#approvalText');
    if (text) {
      if (memberPending && !companyPending) {
        text.textContent = 'Vaše členství ve firmě „' + name +
          '“ čeká na schválení správcem platformy. Jakmile ho schválí, přihlaste se prosím znovu.';
      } else {
        text.textContent = 'Registrace „' + name +
          '“ byla přijata a čeká na schválení správcem platformy. ' +
          'Jakmile ji schválíme, přihlaste se prosím znovu.';
      }
    }
    var box = $('#approvalBox');
    if (box) box.classList.remove('hidden');
  }

  /* Jednotné vpuštění do aplikace: dokončení registrace → schválení → aplikace. */
  async function enterApp(profile, errBox) {
    if (!profile) return;
    if (profile.needsRegistration) { await routeUnregistered(profile, errBox); return; }
    if (!isApproved(profile)) { showApproval(profile); return; }
    showApp(profile);
  }

  /* Jednoduché informační hlášení (jedno tlačítko „Rozumím“). */
  function showInfo(title, text) {
    return new Promise(function (resolve) {
      var dialog = $('#infoDialog');
      if (!dialog) { resolve(); return; }
      var t = $('#infoTitle'); if (t) t.textContent = title;
      var x = $('#infoText'); if (x) x.textContent = text;
      function done() { dialog.removeEventListener('close', done); resolve(); }
      dialog.addEventListener('close', done);
      if (dialog.showModal) dialog.showModal();
      else dialog.setAttribute('open', '');
    });
  }

  /* Odhlášení a návrat na úvodní obrazovku (home page). */
  async function signOutAndHome() {
    if (state.sb) { try { await state.sb.auth.signOut(); } catch (error) { /* ignorujeme */ } }
    hideApp();
  }

  function showApp(profile) {
    state.user = profile;
    var approvalBox = $('#approvalBox');
    if (approvalBox) approvalBox.classList.add('hidden');
    var landing = $('#landingView'); if (landing) landing.classList.add('hidden');
    var legal = $('#legalView'); if (legal) legal.classList.add('hidden');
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
    $('#footMeta').textContent = 'Inventura online v' + (cfg.APP_VERSION || '0.0.0');

    renderCompanySwitch(profile);

    /* Když se přichází z partner tabu („Předat / tým“), otevře se záložka Tým. */
    var requestedTab = null;
    try {
      requestedTab = window.sessionStorage ? window.sessionStorage.getItem('qr-ctecka.tab') : null;
      if (requestedTab && window.sessionStorage) window.sessionStorage.removeItem('qr-ctecka.tab');
    } catch (error) { /* soukromý režim */ }

    switchTab(requestedTab || state.tab);
    toast(profile.cloud ? 'Přihlášeno' : 'Demo režim – přihlášení se neověřuje');

    // Entity (organizační jednotky) – povinný nadřazený objekt inventury.
    if (profile.cloud && window.QrEntity) {
      window.QrEntity.init({
        getClient: client,
        toast: toast,
        companyId: function () { return profile.companyId; }
      });
      window.QrEntity.load().catch(function (error) {
        if (window.console) console.warn('Načtení entit se nezdařilo: ' + error.message);
      });
    }

    // Data záložky „Seznam“ (inventury, majetek) – jen v cloud režimu.
    if (profile.cloud && window.QrSeznam) {
      window.QrSeznam.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        prompt: promptDialog,
        goToTab: switchTab,
        isSuperadmin: function () { return !!profile.isSuperadmin; }
      });
      window.QrSeznam.load().catch(function (error) {
        if (window.console) console.warn('Načtení seznamu se nezdařilo: ' + error.message);
      });
    }

    // RFID tagy (FR-57) – sekce je dle zadání upravaFaziCline.md skrytá,
    // proto modul neinicializujeme (karta má třídu .hidden).
    var rfidCard = $('#rfidCard');
    if (profile.cloud && window.QrRfid && rfidCard && !rfidCard.classList.contains('hidden')) {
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
        goToTab: switchTab,
        companyId: function () { return profile.companyId; },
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

    /* Platformní superadmin (bez firmy) otevře rovnou přehled registrací,
       aby záložku nemusel hledat v menu „Nastavení“. */
    if (profile.isSuperadmin && !profile.companyId) {
      switchTab('platforma');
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
      /* rpc() vrací „thenable“ bez .catch – obalíme do Promise, ať případná
         chyba neshodí zbytek nastavení aplikace (dřív to přerušilo showApp). */
      Promise.resolve(client().rpc('touch_last_seen', {}))
        .catch(function () { /* není kritické */ });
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

    // Správa majetku (krok 6.1) – karty majetku. Záložku vidí každý člen firmy;
    // bez příznaku tarifu `assets` ukáže nabídku upgradu (rozhodnutí 9.1).
    var majetekTab = $('#tabBtnMajetek');
    var canAssets = !!(profile.cloud && profile.companyId);
    if (majetekTab) majetekTab.classList.toggle('hidden', !canAssets);

    if (canAssets && window.QrMajetek) {
      window.QrMajetek.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        companyId: function () { return profile.companyId; },
        printLabels: function (filter) { window.QrStitky.openForAssets(filter); },
        onAsset: function (asset) { window.QrZapujcky.showAsset(asset); window.QrRevize.showAsset(asset); },
        onLoaded: function (canWrite) { window.QrZapujcky.load(canWrite); window.QrRevize.load(); }
      });
      // Zápůjčky (krok 6.2) – výdej, vrácení a osoby ve stejné záložce.
      window.QrZapujcky.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        companyId: function () { return profile.companyId; },
        onChanged: function () { window.QrRevize.refresh(); }
      });
      // Revize a povinnosti (krok 6.3) – přehled termínů a revize na kartě.
      window.QrRevize.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog,
        companyId: function () { return profile.companyId; },
        openAsset: function (code) { return window.QrMajetek.openAsset(code); }
      });
    }

    // Inventarizace (upravaFaziCline.md) – krok 4: seznam všech inventur,
    // editace položek, schválení („Inventarizovat") a export CSV/XLSX.
    var invzTab = $('#tabBtnInventarizace');
    if (invzTab) invzTab.classList.toggle('hidden', !canArchive);

    if (profile.cloud && canArchive && window.QrInventarizace) {
      window.QrInventarizace.init({
        getClient: client,
        toast: toast,
        confirm: confirmDialog
      });
      window.QrInventarizace.load().catch(function (error) {
        if (window.console) console.warn('Načtení inventarizace se nezdařilo: ' + error.message);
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

  /* ------------------------------ obrazovky -------------------------------- */

  /* Úvodní (business) stránka – výchozí obrazovka nepřihlášeného návštěvníka. */
  function showLanding() {
    state.user = null;
    var app = $('#appView'); if (app) app.classList.add('hidden');
    var login = $('#loginView'); if (login) login.classList.add('hidden');
    var legal = $('#legalView'); if (legal) legal.classList.add('hidden');
    var landing = $('#landingView'); if (landing) landing.classList.remove('hidden');
    if (window.location.hash && window.location.hash !== '#uvod') {
      /* Kotvy v rámci úvodu necháváme, jiné adresy vracíme na začátek. */
      if (!/^#(uvod|funkce|cenik|registrace|kontakt|poptavka|pro-koho|jak-to-funguje)$/.test(window.location.hash)) {
        window.location.hash = '';
      }
    }
  }

  /* Přihlášení je samostatná obrazovka (odkazem z úvodu). */
  function showLogin() {
    state.user = null;
    var app = $('#appView'); if (app) app.classList.add('hidden');
    var landing = $('#landingView'); if (landing) landing.classList.add('hidden');
    var legal = $('#legalView'); if (legal) legal.classList.add('hidden');
    var login = $('#loginView'); if (login) login.classList.remove('hidden');
    if (window.scrollTo) window.scrollTo(0, 0);
  }

  function hideApp() {
    state.user = null;
    hideErrorLine();
    $('#appView').classList.add('hidden');
    $('#loginPass').value = '';
    document.body.classList.remove('wizard-on');
    if (window.QrSso) window.QrSso.showPending(null);
    var pendingBox = $('#ssoPendingBox');
    if (pendingBox) pendingBox.classList.add('hidden');
    showLanding();
  }

  /* Po připojení SSO uživatele k firmě znovu načteme profil (FR-10). */
  async function afterSsoJoin() {
    try {
      var result = await client().auth.getUser();
      if (result.data && result.data.user) await enterApp(await loadProfile(result.data.user));
    } catch (error) {
      if (window.console) console.warn('Obnovení profilu po připojení se nezdařilo: ' + error.message);
    }
  }

  /* ----------------------------------- záložky ------------------------------ */
  function switchTab(name) {
    /* Nová záložka začíná nahoře a bez chyby z té předchozí. */
    if (state.tab && state.tab !== name) {
      hideErrorLine();
      window.scrollTo(0, 0);
    }
    state.tab = name;
    document.querySelectorAll('.tab').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.tab === name);
    });
    document.querySelectorAll('.panel').forEach(function (panel) {
      panel.classList.toggle('active', panel.id === 'tab-' + name);
    });

    /* Správa majetku (krok 6.1) – kamera karty majetku nesmí běžet mimo záložku. */
    if (name !== 'majetek' && window.QrMajetek) {
      window.QrMajetek.stopCamera().catch(function () { /* nic neběží */ });
    }
    if (name === 'majetek' && state.user && state.user.cloud && window.QrMajetek) {
      window.QrMajetek.load().catch(function (error) {
        if (window.console) console.warn('Načtení evidence majetku se nezdařilo: ' + error.message);
      });
    }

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

    /* Inventarizace (upravaFaziCline.md) – obnovíme seznam inventur. */
    if (name === 'inventarizace' && state.user && state.user.cloud && window.QrInventarizace) {
      window.QrInventarizace.load().catch(function (error) {
        if (window.console) console.warn('Načtení inventarizace se nezdařilo: ' + error.message);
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

    /* RFID (FR-57) je dle zadání skryté – karta je odstraněná ze zobrazení. */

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
    { tab: 'inventura', label: 'Inventura – skenování v terénu' },
    { tab: 'inventarizace', label: 'Schválení a export' }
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
      scrollActiveStepIntoView();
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
          toast((result.data && result.data.message) || 'Pozvánka přijata.');
          await enterApp(restored);
          return;
        }
      }
    }

    window.QrRegistrace.open('complete', profile.metadata);
    toast('Doplňte prosím údaje o firmě nebo o sobě.');
  }

  /* ---------------------- právní dokumenty (uvnitř webu) ------------------- */

  var LEGAL_TITLES = {
    'obchodni-podminky': 'Obchodní podmínky',
    'ochrana-osobnich-udaju': 'Ochrana osobních údajů',
    'cookies': 'Cookies'
  };

  /* Právní dokument se načte a vykreslí jako stránka uvnitř webu (ne v modálu).
     Obsah zůstává v `legal/<key>.html` – jeden zdroj pro web i přímý odkaz. */
  async function showLegal(key) {
    if (!LEGAL_TITLES[key]) { showLanding(); return; }

    var app = $('#appView'); if (app) app.classList.add('hidden');
    var login = $('#loginView'); if (login) login.classList.add('hidden');
    var landing = $('#landingView'); if (landing) landing.classList.add('hidden');
    var view = $('#legalView'); if (view) view.classList.remove('hidden');

    if (window.location.hash !== '#' + key) window.location.hash = key;
    if (window.scrollTo) window.scrollTo(0, 0);

    document.querySelectorAll('#legalView [data-legal]').forEach(function (link) {
      link.classList.toggle('active', link.getAttribute('data-legal') === key);
    });

    var box = $('#legalContent');
    if (box) box.innerHTML = '<p class="muted small">Načítám dokument…</p>';

    try {
      var response = await fetch('legal/' + key + '.html', { credentials: 'same-origin' });
      if (!response.ok) throw new Error('HTTP ' + response.status);

      var html = await response.text();
      var parsed = new DOMParser().parseFromString(html, 'text/html');
      var main = parsed.querySelector('main') || parsed.body;

      if (box) {
        box.innerHTML = main
          ? main.innerHTML
          : '<p class="muted">Dokument se nepodařilo načíst.</p>';

        /* Tabulky obalíme kvůli úzkým obrazovkám (horizontální posun). */
        box.querySelectorAll('table').forEach(function (table) {
          if (table.parentElement && table.parentElement.classList.contains('table-scroll')) return;
          var wrap = document.createElement('div');
          wrap.className = 'table-scroll';
          table.parentNode.insertBefore(wrap, table);
          wrap.appendChild(table);
        });
      }
      document.title = LEGAL_TITLES[key] + ' – Inventura online';
    } catch (error) {
      if (box) {
        box.innerHTML = '<p class="muted">Dokument se nepodařilo načíst (' +
          String((error && error.message) || error) + '). ' +
          '<a href="legal/' + key + '.html">Otevřít v nové kartě</a>.</p>';
      }
    }
  }

  /* Přepne zpět na úvod (kotva se dohledá a odscrolluje). */
  function backToLanding(anchor) {
    showLanding();
    if (anchor && anchor !== '#uvod') {
      var node = document.querySelector(anchor);
      if (node && node.scrollIntoView) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function initLegalLinks() {
    document.querySelectorAll('[data-legal]').forEach(function (link) {
      link.addEventListener('click', function (event) {
        event.preventDefault();
        showLegal(link.getAttribute('data-legal'));
      });
    });

    document.querySelectorAll('[data-legal-home]').forEach(function (el) {
      el.addEventListener('click', function (event) {
        event.preventDefault();
        backToLanding(el.getAttribute('href'));
      });
    });

    window.addEventListener('hashchange', applyHashRoute);
  }

  /* Adresa typu `#obchodni-podminky` otevře právní dokument; jinak úvod. */
  function applyHashRoute() {
    if (state.user) return;

    var hash = String(window.location.hash || '').replace(/^#/, '');
    if (LEGAL_TITLES[hash]) { showLegal(hash); return; }

    var view = $('#legalView');
    if (view && !view.classList.contains('hidden')) showLanding();
  }

  /* ------------------------------------ start ------------------------------- */
  function init() {
    setMode();

    /* Captcha (Cloudflare Turnstile) – ochrana přihlášení před roboty.
       Bez nakonfigurovaného Site Key je modul no-op a nic se nezobrazí. */
    if (window.QrCaptcha) {
      window.QrCaptcha.init({ siteKey: cfg.CAPTCHA_SITE_KEY })
        .then(function (on) { if (on) window.QrCaptcha.mount('#captchaLogin'); })
        .catch(function (error) {
          if (window.console) console.warn('Captcha se nepodařilo načíst: ' + error.message);
        });
    }

    /* Business web – ceník a formuláře (poptávka, registrace, kontakt).
       SDK načítáme líně, aby se úvodní stránka vykreslila okamžitě. */
    if (window.QrLanding) {
      window.QrLanding.init({
        getClient: async function () {
          if (!cfg.CLOUD) throw new Error('Aplikace není připojena k serveru.');
          await loadSupabaseSdk();
          return client();
        },
        toast: toast
      }).catch(function (error) {
        if (window.console) console.warn('Úvodní stránka: ' + error.message);
      });
    }

    /* Přepínání obrazovek: úvod ↔ přihlášení ↔ aplikace. */
    var goLogin = $('#btnGoLogin');
    if (goLogin) goLogin.addEventListener('click', showLogin);

    var backHome = $('#btnBackHome');
    if (backHome) backHome.addEventListener('click', showLanding);

    var freeSignup = $('#btnFreeSignup');
    if (freeSignup) {
      freeSignup.addEventListener('click', function () {
        if (window.QrRegistrace) window.QrRegistrace.open('new');
      });
    }

    var errorClose = $('#errorClose');
    if (errorClose) errorClose.addEventListener('click', hideErrorLine);

    $('#loginForm').addEventListener('submit', async function (event) {
      event.preventDefault();
      var login = $('#loginUser').value.trim();
      var password = $('#loginPass').value;
      var errBox = $('#loginError');
      errBox.classList.add('hidden');

      try {
        /* Captcha: pokud je zapnutá, počkáme na token z widgetu. */
        var captchaToken = '';
        if (window.QrCaptcha && window.QrCaptcha.enabled()) {
          captchaToken = await window.QrCaptcha.ensure('#captchaLogin');
          if (!captchaToken) {
            throw new Error('Dokončete prosím ověření proti robotům (captcha) a zkuste to znovu.');
          }
        }

        var profile = cfg.CLOUD
          ? await signInCloud(login, password, captchaToken)
          : signInDemo(login);

        var approvalBox = $('#approvalBox');
        if (approvalBox) approvalBox.classList.add('hidden');
        await enterApp(profile, errBox);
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

    /* Tlačítko „Přidat entitu" (upravaFaziCline.md): přepne na Přípravu
       a otevře formulář pro založení entity. */
    var addEntityBtn = $('#btnAddEntity');
    if (addEntityBtn) {
      addEntityBtn.addEventListener('click', function () {
        switchTab('seznam');
        var form = $('#entityForm');
        if (form) form.classList.remove('hidden');
        var input = $('#entityName');
        if (input) input.focus();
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
          if (restored) await enterApp(restored);
        },
        onPasswordReset: async function () {
          var restored = await restoreSession();

          /* Účet je v pořádku (schválený nebo superadmin) → do aplikace. */
          if (restored && !restored.needsRegistration && isApproved(restored)) {
            await showInfo('Heslo změněno', 'Nové heslo bylo uloženo. Můžete pokračovat do aplikace.');
            showApp(restored);
            return;
          }

          /* Registrace ještě není dokončená → doplnit údaje o firmě. */
          if (restored && restored.needsRegistration) {
            await showInfo('Heslo změněno', 'Nové heslo bylo uloženo. Doplňte prosím údaje o firmě nebo o sobě.');
            await enterApp(restored);
            return;
          }

          /* Účet čeká na schválení administrátorem → informovat a vrátit na HP. */
          await showInfo(
            'Heslo změněno – účet čeká na schválení',
            'Nové heslo bylo uloženo. Váš účet ale zatím není schválený správcem platformy, ' +
            'takže se do aplikace dostanete až po schválení. Zkuste to prosím později.');
          await signOutAndHome();
        }
      });
    }

    var register = $('#btnRegister');
    if (register) register.addEventListener('click', function () { window.QrRegistrace.open('new'); });

    var forgot = $('#btnForgot');
    if (forgot) forgot.addEventListener('click', function () { window.QrRegistrace.openForgot(); });

    initLegalLinks();

    var isRecovery = handleRecoveryLink();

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
        /* Při odkazu pro obnovu hesla necháme otevřený dialog pro nové heslo
           a do aplikace automaticky nevstupujeme. */
        if (profile && !isRecovery) enterApp(profile);
        else if (!isRecovery) applyHashRoute();
      });
    } else {
      applyHashRoute();
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
