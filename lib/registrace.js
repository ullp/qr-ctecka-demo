/* QR-Čtečka – registrace a účty (FR-01 … FR-04, FR-06, FR-07, FR-74, FR-75)
   ---------------------------------------------------------------------------
   Registrace má dvě fáze (kapitola 11.3):
     1) Založení účtu v Supabase Auth + **aktivační e-mail** → potvrzení odkazu.
     2) Po přihlášení **dokončení registrace**: RPC `register_company` vytvoří
        firmu, majitele a tarif (B2B/B2C).
   IČO ověřuje ARES (`app/lib/ares.js`); o oprávněních a pravidlech rozhoduje
   server (RPC + RLS), klient jen připraví data a ukáže chyby. */
'use strict';

(function (global) {
  var Ares = global.Ares;

  var opts = null;
  var bound = false;
  var state = { mode: 'new' };

  function $(sel) { return document.querySelector(sel); }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  function value(sel) {
    var el = $(sel);
    return el && el.value ? el.value.trim() : '';
  }

  function fill(sel, text) {
    var el = $(sel);
    if (el && text) el.value = text;
  }

  function toast(message, ok) {
    if (opts.toast) opts.toast(message, ok);
  }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function client() { return opts.getClient(); }

  /* ------------------------------- typ účtu -------------------------------- */

  function accountType() {
    var checked = document.querySelector('input[name="regType"]:checked');
    return checked ? checked.value : 'b2b';
  }

  function setAccountType(type) {
    var radio = document.querySelector('input[name="regType"][value="' + type + '"]');
    if (radio) radio.checked = true;
    renderType();
  }

  function renderType() {
    var b2b = accountType() === 'b2b';
    show('#regB2bFields', b2b);
    show('#regB2cFields', !b2b);
    renderDomainInfo();
  }

  /** Okamžitá informace o doméně e-mailu (stejná pravidla jako na serveru). */
  function renderDomainInfo() {
    var email = value('#regEmail');
    var domain = Ares.emailDomain(email);

    if (!email) {
      setText('#regDomainInfo', 'Zadejte e-mail – podle domény poznáme, zda jde o firemní adresu.');
      return;
    }
    if (!domain) {
      setText('#regDomainInfo', 'E-mail nevypadá jako platná adresa.');
      return;
    }

    if (accountType() === 'b2b') {
      setText('#regDomainInfo', Ares.isBusinessDomain(domain)
        ? 'Firemní doména „' + domain + '“ je v pořádku – firma bude hned aktivní (FR-06).'
        : 'Doména „' + domain + '“ je veřejná (např. gmail.com). B2B vyžaduje výjimku ke schválení ' +
          'superadminem, nebo zvolte B2C (FR-06).');
    } else {
      setText('#regDomainInfo', 'B2C nevyžaduje firemní doménu.');
    }
  }

  /* ---------------------------- naplnění formuláře ------------------------- */

  function fillFromMetadata(data) {
    var d = data || {};

    setAccountType(d.account_type === 'b2c' ? 'b2c' : 'b2b');

    fill('#regEmail', d.email);
    fill('#regPhone', d.phone);
    fill('#regIco', d.ico);
    fill('#regName', d.company_name);
    fill('#regDic', d.dic);
    fill('#regAddress', d.street);
    fill('#regCity', d.city);
    fill('#regZip', d.zip);
    fill('#regB2cName', d.company_name);
    fill('#regB2cIco', d.ico);
    fill('#regB2cAddress', d.street);
    fill('#regB2cCity', d.city);
    fill('#regB2cZip', d.zip);

    var exception = $('#regException');
    if (exception) exception.checked = !!d.request_exception;
  }

  /** Posbírá data z formuláře do tvaru pro Auth metadata i pro RPC. */
  function collect() {
    var type = accountType();
    var b2b = type === 'b2b';
    var email = value('#regEmail');
    var domain = Ares.emailDomain(email);

    return {
      account_type: type,
      subject_type: b2b ? 'company' : 'individual',
      email: email,
      email_domains: b2b && domain ? [domain] : [],
      request_exception: b2b && !!($('#regException') && $('#regException').checked),
      company_name: b2b ? value('#regName') : value('#regB2cName'),
      ico: b2b ? value('#regIco') : value('#regB2cIco'),
      dic: value('#regDic'),
      street: b2b ? value('#regAddress') : value('#regB2cAddress'),
      city: b2b ? value('#regCity') : value('#regB2cCity'),
      zip: b2b ? value('#regZip') : value('#regB2cZip'),
      phone: value('#regPhone')
    };
  }

  /* ------------------------------ otevření dialogu ------------------------- */

  function open(mode, prefill) {
    state.mode = mode || 'new';
    var isComplete = state.mode === 'complete';
    var isAdditional = state.mode === 'additional';

    setText('#regTitle', isAdditional ? 'Přidání další firmy'
      : (isComplete ? 'Dokončení registrace' : 'Registrace'));
    setText('#regSubtitle', isAdditional
      ? 'Nová firma vznikne pod vaším účtem; přepínat mezi firmami můžete v horní liště (FR-55).'
      : (isComplete
        ? 'Účet je potvrzený – doplňte prosím údaje o firmě nebo o sobě (FR-04).'
        : 'Účet je platný až po potvrzení e-mailem (FR-03). B2B firma potřebuje IČO, B2C stačí e-mail.'));

    show('#regTypeRow', !isComplete);
    show('#regPasswordField', !isComplete);
    setText('#btnRegSubmit', isAdditional ? 'Přidat firmu'
      : (isComplete ? 'Dokončit registraci' : 'Registrovat'));

    var email = $('#regEmail');
    if (email) {
      email.disabled = isComplete || isAdditional;
      if (isComplete || isAdditional) email.value = (prefill && prefill.email) || '';
    }

    var password = $('#regPassword');
    if (password && (isComplete || isAdditional)) password.value = '';
    var passwordField = $('#regPasswordField');
    if (passwordField && isAdditional) passwordField.classList.add('hidden');

    if (prefill) fillFromMetadata(prefill);

    setText('#regError', '');
    show('#regError', false);
    setText('#regNotice', '');
    show('#regNotice', false);
    renderType();

    var dialog = $('#regDialog');
    if (dialog && dialog.showModal) dialog.showModal();
    else if (dialog) dialog.setAttribute('open', '');
  }

  function close() {
    var dialog = $('#regDialog');
    if (dialog && dialog.close) dialog.close();
    else if (dialog) dialog.removeAttribute('open');
  }

  /* -------------------------------- validace ------------------------------- */

  function validate(data, isComplete) {
    if (!data.email || data.email.indexOf('@') < 0) return 'Zadejte prosím platný e-mail.';

    if (!isComplete && value('#regPassword').length < 8) {
      return 'Heslo musí mít alespoň 8 znaků.';
    }

    if (!data.company_name) {
      return data.account_type === 'b2b' ? 'Zadejte název firmy.' : 'Zadejte své jméno nebo název.';
    }

    if (data.account_type === 'b2b') {
      if (!data.ico) return 'B2B registrace vyžaduje IČO (FR-01).';
      if (!global.Ico.isValidIco(data.ico)) return 'IČO nemá správný kontrolní součet (FR-02).';
    } else if (data.ico && !global.Ico.isValidIco(data.ico)) {
      return 'IČO nemá správný kontrolní součet (FR-02).';
    }

    return null;
  }

  function showError(message) {
    var el = $('#regError');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function showNotice(message) {
    var el = $('#regNotice');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
  }

  /* -------------------------------- odeslání ------------------------------- */

  async function submit() {
    var isComplete = state.mode === 'complete';
    var isAdditional = state.mode === 'additional';
    var data = collect();
    var problem = validate(data, isComplete);

    show('#regError', false);
    show('#regNotice', false);

    if (problem) {
      showError(problem);
      return;
    }

    /* U přidání další firmy (FR-55) se účet nezakládá – jen firma. */
    if (isComplete || isAdditional) await completeRegistration(data);
    else await signUp(data);
  }

  /** 1. fáze: založí účet a pošle aktivační e-mail (FR-03). */
  async function signUp(data) {
    var result = await client().auth.signUp({
      email: data.email,
      password: value('#regPassword'),
      options: {
        data: data,
        emailRedirectTo: global.location.origin + global.location.pathname
      }
    });

    if (result.error) {
      showError('Registrace se nezdařila: ' + errorMessage(result.error));
      return;
    }

    if (result.data && result.data.session) {
      /* Prostředí bez povinného potvrzení e-mailu – rovnou dokončíme registraci. */
      await completeRegistration(data);
      return;
    }

    showNotice('Registrace přijata. Na adresu ' + data.email + ' jsme poslali aktivační odkaz – ' +
      'po jeho potvrzení se přihlaste a dokončete registraci (FR-03).');
    toast('Zkontrolujte prosím e-mail a potvrďte registraci.');
  }

  /** 2. fáze: vytvoří firmu, majitele a tarif (FR-01 … FR-04, FR-74, FR-75). */
  async function completeRegistration(data) {
    /* U existujícího účtu jde o přidání další firmy (FR-55) – jiné RPC i texty. */
    var additional = state.mode === 'additional';

    var result = await client().rpc(additional ? 'company_create_additional' : 'register_company', {
      account_type_in: data.account_type,
      subject_type_in: data.subject_type,
      name_in: data.company_name,
      ico_in: data.ico || null,
      dic_in: data.dic || null,
      address_in: { street: data.street, city: data.city, zip: data.zip },
      legal_form_in: null,
      nace_in: null,
      contact_email_in: data.email,
      contact_phone_in: data.phone || null,
      email_domains_in: data.email_domains,
      request_exception_in: data.request_exception
    });

    if (result.error) {
      showError((additional ? 'Firmu nelze přidat: ' : 'Registraci nelze dokončit: ') +
        errorMessage(result.error));
      return;
    }

    var payload = result.data || {};
    toast(payload.message || 'Registrace dokončena.');
    close();

    if (opts.onRegistered) await opts.onRegistered(payload);
  }

  /* ------------------------------ obnova hesla (FR-07) --------------------- */

  async function sendResetLink() {
    var email = value('#loginUser') || value('#regEmail');

    if (!email) {
      toast('Zadejte prosím e-mail, na který máme poslat odkaz pro obnovu hesla.', false);
      return;
    }

    var result = await client().auth.resetPasswordForEmail(email, {
      redirectTo: global.location.origin + global.location.pathname
    });

    if (result.error) {
      toast('Odkaz nelze poslat: ' + errorMessage(result.error), false);
      return;
    }

    toast('Poslali jsme odkaz pro obnovu hesla na ' + email + '.');
  }

  function openPasswordReset() {
    var dialog = $('#resetDialog');
    if (dialog && dialog.showModal) dialog.showModal();
    else if (dialog) dialog.setAttribute('open', '');
  }

  /** Po kliknutí na odkaz pro obnovu (typ=recovery) nastaví nové heslo. */
  async function updatePassword() {
    var password = value('#resetPassword');
    var errorBox = $('#resetError');

    if (errorBox) errorBox.classList.add('hidden');

    if (password.length < 8) {
      if (errorBox) {
        errorBox.textContent = 'Heslo musí mít alespoň 8 znaků.';
        errorBox.classList.remove('hidden');
      }
      return;
    }

    var result = await client().auth.updateUser({ password: password });

    if (result.error) {
      if (errorBox) {
        errorBox.textContent = 'Heslo nelze změnit: ' + errorMessage(result.error);
        errorBox.classList.remove('hidden');
      }
      return;
    }

    var dialog = $('#resetDialog');
    if (dialog && dialog.close) dialog.close();
    toast('Heslo bylo změněno.');
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    document.querySelectorAll('input[name="regType"]').forEach(function (radio) {
      radio.addEventListener('change', renderType);
    });

    var email = $('#regEmail');
    if (email) email.addEventListener('input', renderDomainInfo);

    var form = $('#regForm');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        submit();
      });
    }

    var cancel = $('#btnRegCancel');
    if (cancel) cancel.addEventListener('click', close);

    var ares = $('#btnAres');
    if (ares) {
      ares.addEventListener('click', async function () {
        var ico = value('#regIco');

        if (!global.Ico.isValidIco(ico)) {
          setText('#aresInfo', 'Neplatné IČO (kontrolní součet) – ARES se vůbec nevolá (FR-02).');
          return;
        }

        setText('#aresInfo', 'Ověřuji v ARES…');
        var result = await Ares.lookup(ico);

        if (!result.ok) {
          setText('#aresInfo', result.error);
          return;
        }

        fill('#regName', result.data.name);
        fill('#regDic', result.data.dic);
        fill('#regAddress', result.data.address.street);
        fill('#regCity', result.data.address.city);
        fill('#regZip', result.data.address.zip);
        setText('#aresInfo', 'ARES: ' + result.data.name + ' • ' + result.data.address.text);
        toast('Údaje předvyplněny z ARES.');
      });
    }

    var resetForm = $('#resetForm');
    if (resetForm) {
      resetForm.addEventListener('submit', function (event) {
        event.preventDefault();
        updatePassword();
      });
    }
  }

  global.QrRegistrace = {
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    open: open,
    close: close,
    submit: submit,
    sendResetLink: sendResetLink,
    openPasswordReset: openPasswordReset,
    updatePassword: updatePassword,
    renderType: renderType,
    collect: collect,
    fillFromMetadata: fillFromMetadata,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
