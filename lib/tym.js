/* QR-Čtečka – záložka „Tým“: členové, pozvánky a role (FR-05, FR-06, FR-08)
   ---------------------------------------------------------------------------
   Pozvánka se skládá ze dvou kroků:
     ① RPC `invite_member` vytvoří pozvánku (hlídá firemní doménu a limit tarifu),
     ② Edge Function `invite-member` odešle e-mail (vyžaduje servisní roli).
   Když e-mail neodejde, pozvánka zůstane a lze ji poslat znovu. */
'use strict';

(function (global) {
  var ROLE_LABEL = {
    owner: '👑 Majitel',
    accountant: '🏢 Účetní',
    inventorist: '📱 Inventarizátor'
  };

  var STATUS_LABEL = {
    invited: 'pozvaný',
    active: 'aktivní',
    disabled: 'deaktivovaný'
  };

  var opts = null;
  var bound = false;
  var state = { members: [], invitations: [], company: null, plan: null };

  function $(sel) { return document.querySelector(sel); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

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
    if (el) el.value = text || '';
  }

  function toast(message, ok) {
    if (opts.toast) opts.toast(message, ok);
  }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function client() { return opts.getClient(); }

  function formatDateTime(value) {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleString('cs-CZ');
    } catch (error) {
      return String(value);
    }
  }

  /* ------------------------------- načtení --------------------------------- */

  async function load() {
    await loadMembers();
    await loadInvitations();
    await loadCompany();
  }

  /* ---------------------- typ účtu B2C ↔ B2B (FR-76) ---------------------- */

  async function loadCompany() {
    var companyId = (opts.user && opts.user().companyId) || null;

    /* Karty pro majitele: typ účtu (FR-76) a záloha (FR-49). */
    var role = (opts.user && opts.user().role) || null;
    var isOwner = role === 'owner' || !!(opts.user && opts.user().isSuperadmin);

    ['#backupCard', '#mfaCard'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.classList.toggle('hidden', !isOwner);
    });

    var box = $('#accountTypeCard');
    if (!box) return;

    box.classList.toggle('hidden', !isOwner);
    if (!isOwner || !companyId) return;

    try {
      var company = await client().from('companies')
        .select('name, account_type, ico, status, email_domains')
        .eq('id', companyId).maybeSingle();
      if (company.error) throw company.error;
      state.company = company.data || null;

      var plan = await client().from('subscriptions')
        .select('plan:plan_id (code, name)')
        .eq('company_id', companyId)
        .in('status', ['trial', 'active', 'past_due'])
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      state.plan = (plan.data && plan.data.plan) || null;
    } catch (error) {
      setText('#accountTypeStatus', 'Údaje o účtu se nepodařilo načíst: ' + errorMessage(error));
      return;
    }

    renderAccountType();
  }

  function renderAccountType() {
    var c = state.company;
    if (!c) return;

    var isB2c = c.account_type === 'b2c';
    setText('#accountTypeInfo',
      (isB2c ? 'B2C – soukromá osoba nebo OSVČ' : 'B2B – firma s IČO a týmem') +
      (c.ico ? ' • IČO ' + c.ico : '') +
      (state.plan ? ' • tarif ' + state.plan.name : '') +
      (c.status === 'pending' ? ' • čeká na schválení' : ''));

    show('#accountTypeB2c', isB2c);
    show('#accountTypeB2b', !isB2c);
  }

  /** Domény zadané čárkou → pole (FR-06, FR-76). */
  function parseDomains(value) {
    return String(value == null ? '' : value)
      .split(/[,;\s]+/)
      .map(function (d) { return d.trim().toLowerCase().replace(/^@/, ''); })
      .filter(function (d) { return d.length > 1; });
  }

  async function switchToB2b() {
    var companyId = (opts.user && opts.user().companyId) || null;
    var ico = (($('#switchIco') || {}).value || '').trim();

    if (!ico) return toast('Zadejte prosím IČO.', false);

    /* Kontrolní součet IČO ověřujeme ještě před voláním serveru (FR-02). */
    if (!global.Ico.isValidIco(ico)) {
      return toast('IČO ' + ico + ' nemá platný kontrolní součet.', false);
    }

    var domains = parseDomains(($('#switchDomains') || {}).value);
    var exception = !!($('#switchException') || {}).checked;

    if (!domains.length && !exception) {
      return toast('Zadejte firemní doménu, nebo zažádejte o výjimku.', false);
    }

    var ok = await opts.confirm({
      title: 'Přejít na B2B?',
      body: 'Firma získá IČO a týmové role. Data zůstávají, změní se tarif na odpovídající B2B.'
    });
    if (!ok) return;

    setText('#accountTypeStatus', 'Přepínám…');
    try {
      var res = await client().rpc('company_change_account_type', {
        cid: companyId,
        account_type_in: 'b2b',
        ico_in: ico,
        name_in: (($('#switchName') || {}).value || '').trim() || null,
        dic_in: (($('#switchDic') || {}).value || '').trim() || null,
        email_domains_in: domains,
        request_exception_in: exception
      });
      if (res.error) throw res.error;

      setText('#accountTypeStatus', res.data.message || 'Typ účtu změněn.');
      toast(res.data.message || 'Typ účtu změněn.', true);
      await loadCompany();
      if (opts.onAccountChanged) opts.onAccountChanged(res.data);
    } catch (error) {
      var text = 'Přechod na B2B se nezdařil: ' + errorMessage(error);
      setText('#accountTypeStatus', text);
      toast(text, false);
    }
  }

  async function switchToB2c() {
    var companyId = (opts.user && opts.user().companyId) || null;

    var ok = await opts.confirm({
      title: 'Přejít na B2C?',
      body: 'Firemní údaje zůstávají, změní se tarif na odpovídající B2C. ' +
            'Tým zůstává, ale tarif B2C může mít nižší limity.'
    });
    if (!ok) return;

    setText('#accountTypeStatus', 'Přepínám…');
    try {
      var res = await client().rpc('company_change_account_type', {
        cid: companyId,
        account_type_in: 'b2c'
      });
      if (res.error) throw res.error;

      setText('#accountTypeStatus', res.data.message || 'Typ účtu změněn.');
      toast(res.data.message || 'Typ účtu změněn.', true);
      await loadCompany();
      if (opts.onAccountChanged) opts.onAccountChanged(res.data);
    } catch (error) {
      var text = 'Přechod na B2C se nezdařil: ' + errorMessage(error);
      setText('#accountTypeStatus', text);
      toast(text, false);
    }
  }

  /** Předvyplnění z ARES (FR-02) – stejná cesta jako u registrace. */
  async function lookupAres() {
    var ico = (($('#switchIco') || {}).value || '').trim();
    if (!ico) return toast('Zadejte prosím IČO.', false);

    if (!global.Ico.isValidIco(ico)) {
      return toast('IČO ' + ico + ' nemá platný kontrolní součet.', false);
    }

    setText('#accountTypeStatus', 'Ověřuji v ARES…');
    var result = await global.Ares.lookup(ico);

    if (!result.ok) {
      setText('#accountTypeStatus', result.error);
      toast(result.error, false);
      return;
    }

    var name = $('#switchName');
    if (name) name.value = result.data.name || '';
    var dic = $('#switchDic');
    if (dic && result.data.dic) dic.value = result.data.dic;

    setText('#accountTypeStatus', 'ARES: ' + result.data.name + ' • ' +
      (result.data.address ? result.data.address.text : ''));
    toast('Údaje předvyplněny z ARES.', true);
  }

  async function loadMembers() {
    var result = await client().from('profiles')
      .select('user_id, role, display_name, email, status, last_seen_at, activated_at')
      .order('role')
      .order('display_name');

    if (result.error) {
      setText('#teamInfo', 'Členy se nepodařilo načíst: ' + errorMessage(result.error));
      return;
    }

    state.members = result.data || [];
    renderMembers();
  }

  async function loadInvitations() {
    var result = await client().from('invitations')
      .select('id, email, role, status, note, created_at, expires_at, sent_at')
      .eq('status', 'pending')
      .order('created_at', { ascending: false });

    state.invitations = result.error ? [] : (result.data || []);
    renderInvitations();
  }

  /* ------------------------------- vykreslení ------------------------------ */

  function renderMembers() {
    var body = $('#teamTable') && $('#teamTable').querySelector('tbody');
    if (!body) return;

    var me = (opts.user && opts.user().id) || null;
    var active = state.members.filter(function (m) { return m.status === 'active'; }).length;

    setText('#teamInfo', state.members.length + ' členů • ' + active + ' aktivních' +
      (opts.limit && opts.limit() ? ' • tarif umožňuje ' + opts.limit() + ' uživatelů' : ''));

    show('#teamEmpty', state.members.length === 0);

    body.innerHTML = state.members.map(function (member) {
      var isMe = member.user_id === me;
      var roleOptions = ['owner', 'accountant', 'inventorist'].map(function (role) {
        return '<option value="' + role + '"' + (member.role === role ? ' selected' : '') + '>' +
          esc(ROLE_LABEL[role]) + '</option>';
      }).join('');

      var actions = [];

      if (isMe) {
        actions.push('<span class="muted small">to jste vy</span>');
      } else {
        actions.push('<select data-role-for="' + esc(member.user_id) + '">' + roleOptions + '</select>');

        if (member.status === 'disabled') {
          actions.push('<button class="btn small" data-activate="' + esc(member.user_id) +
            '">Aktivovat</button>');
        } else {
          actions.push('<button class="btn ghost small" data-disable="' + esc(member.user_id) +
            '">Deaktivovat</button>');

          /* Předání vlastnictví (FR-56) – u aktivního člena, ne u sebe. */
          if (member.status === 'active' && member.role !== 'owner') {
            actions.push('<button class="btn ghost small" data-transfer="' + esc(member.user_id) +
              '" data-name="' + esc(member.display_name || member.email || '') +
              '" title="Předat vlastnictví firmy tomuto členovi">Předat firmu</button>');
          }
        }
      }

      return '<tr>' +
        '<td>' + esc(member.display_name || '—') + '</td>' +
        '<td>' + esc(member.email || '—') + '</td>' +
        '<td>' + esc(ROLE_LABEL[member.role] || member.role) + '</td>' +
        '<td><span class="pill ' + (member.status === 'active' ? 'found' : 'not_found') + '">' +
          esc(STATUS_LABEL[member.status] || member.status) + '</span></td>' +
        '<td>' + esc(formatDateTime(member.last_seen_at)) + '</td>' +
        '<td><div class="platform-actions">' + actions.join('') + '</div></td>' +
        '</tr>';
    }).join('');

    body.querySelectorAll('select[data-role-for]').forEach(function (select) {
      select.addEventListener('change', function () {
        changeRole(select.getAttribute('data-role-for'), select.value);
      });
    });

    body.querySelectorAll('button[data-disable]').forEach(function (button) {
      button.addEventListener('click', function () {
        changeStatus(button.getAttribute('data-disable'), 'disabled');
      });
    });

    body.querySelectorAll('button[data-activate]').forEach(function (button) {
      button.addEventListener('click', function () {
        changeStatus(button.getAttribute('data-activate'), 'active');
      });
    });

    body.querySelectorAll('button[data-transfer]').forEach(function (button) {
      button.addEventListener('click', function () {
        transferOwnership(button.getAttribute('data-transfer'), button.getAttribute('data-name'));
      });
    });
  }

  /**
   * Předání vlastnictví firmy klientovi (FR-56): nový majitel získá roli
   * majitele, volající zůstane účetním (a firma tím přestane zabírat jeho
   * limit firemních profilů).
   */
  async function transferOwnership(userId, name) {
    var companyId = (opts.user && opts.user().companyId) || null;

    var ok = await opts.confirm({
      title: 'Předat firmu ' + (name || '') + '?',
      body: 'Tento člen se stane majitelem firmy a vy zůstanete v roli účetní. ' +
            'Firma přestane zabírat váš limit firemních profilů.'
    });
    if (!ok) return;

    try {
      var res = await client().rpc('company_transfer_ownership', {
        cid: companyId,
        new_owner_user_id: userId,
        demote_self_in: true,
        note_in: null
      });
      if (res.error) throw res.error;

      toast(res.data.message || 'Vlastnictví předáno.', true);
      await load();
      if (opts.onAccountChanged) opts.onAccountChanged(res.data);
    } catch (error) {
      toast('Vlastnictví nelze předat: ' + errorMessage(error), false);
    }
  }

  function renderInvitations() {
    var box = $('#invitationsList');
    if (!box) return;

    setText('#invitationsInfo', state.invitations.length
      ? state.invitations.length + ' nevyřízených pozvánek (platnost 14 dní)'
      : 'Žádné nevyřízené pozvánky.');

    box.innerHTML = state.invitations.map(function (invitation) {
      return '<div class="batch-row">' +
        '<span>' + esc(invitation.email) + ' • ' +
        esc(ROLE_LABEL[invitation.role] || invitation.role) + ' • ' +
        (invitation.sent_at
          ? 'odesláno ' + esc(formatDateTime(invitation.sent_at))
          : 'e-mail zatím neodešel') + '</span>' +
        '<span class="platform-actions">' +
          '<button class="btn ghost small" data-resend="' + esc(invitation.id) +
            '">Znovu poslat</button>' +
          '<button class="btn ghost small" data-revoke="' + esc(invitation.id) + '">Zrušit</button>' +
        '</span>' +
        '</div>';
    }).join('');

    box.querySelectorAll('button[data-resend]').forEach(function (button) {
      button.addEventListener('click', function () {
        resend(button.getAttribute('data-resend'), button);
      });
    });

    box.querySelectorAll('button[data-revoke]').forEach(function (button) {
      button.addEventListener('click', function () {
        revoke(button.getAttribute('data-revoke'));
      });
    });
  }

  /* --------------------------------- akce ---------------------------------- */

  /** Odešle pozvánku e-mailem přes Edge Function (vyžaduje servisní roli). */
  async function sendInvitationEmail(invitationId) {
    var config = opts.config || {};
    var session = await client().auth.getSession();

    if (!session.data || !session.data.session) throw new Error('Nejste přihlášeni.');

    var response = await fetch(
      String(config.SUPABASE_URL || '').replace(/\/$/, '') + '/functions/v1/invite-member',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: config.SUPABASE_ANON_KEY,
          Authorization: 'Bearer ' + session.data.session.access_token
        },
        body: JSON.stringify({
          invitation_id: invitationId,
          redirect_to: global.location.origin + global.location.pathname
        })
      });

    var data = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  }

  async function invite() {
    var email = value('#inviteEmail');
    var role = ($('#inviteRole') && $('#inviteRole').value) || 'inventorist';

    if (!email) {
      setText('#inviteInfo', 'Zadejte e-mailovou adresu pozvaného.');
      toast('Zadejte e-mailovou adresu pozvaného.', false);
      return;
    }

    setText('#inviteInfo', 'Odesílám pozvánku na ' + email + '…');

    var created = await client().rpc('invite_member', {
      email_in: email,
      role_in: role,
      note_in: null,
      /* U účtu s více firmami se musí určit, do které pozvánka patří (FR-55). */
      cid_in: (opts.user && opts.user().companyId) || null
    });

    if (created.error) {
      var problem = 'Pozvánku nelze vytvořit: ' + errorMessage(created.error);
      setText('#inviteInfo', problem);
      toast(problem, false);
      return;
    }

    var id = created.data.id;
    fill('#inviteEmail', '');

    try {
      await sendInvitationEmail(id);
      setText('#inviteInfo', 'Pozvánka odeslána na ' + email +
        '. Platnost 14 dní. Člen se přihlásí, ale do aplikace vstoupí až po schválení správcem platformy.');
      toast('Pozvánka odeslána na ' + email + '.');
    } catch (error) {
      var partial = 'Pozvánka je vytvořená, ale e-mail se nepodařilo odeslat: ' +
        errorMessage(error) + ' Použijte prosím „Znovu poslat“ u nevyřízených pozvánek.';
      setText('#inviteInfo', partial);
      toast('Pozvánka vytvořena, e-mail neodešel.', false);
    }

    await load();
  }

  async function resend(invitationId, button) {
    if (button) button.disabled = true;

    try {
      await sendInvitationEmail(invitationId);
      toast('Pozvánka odeslána znovu.');
      await load();
    } catch (error) {
      if (button) button.disabled = false;
      toast('Pozvánku nelze odeslat: ' + errorMessage(error), false);
    }
  }

  async function revoke(invitationId) {
    var invitation = state.invitations.filter(function (i) { return i.id === invitationId; })[0];
    if (!invitation) return;

    var confirmed = await opts.confirm({
      title: 'Zrušit pozvánku',
      text: 'Pozvánka pro ' + invitation.email + ' bude zrušena. Odkaz v e-mailu přestane platit.',
      okLabel: 'Zrušit pozvánku'
    });
    if (!confirmed) return;

    var result = await client().rpc('revoke_invitation', { invitation_id: invitationId });
    if (result.error) {
      toast('Pozvánku nelze zrušit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Pozvánka zrušena.');
    await load();
  }

  async function changeRole(userId, role) {
    var result = await client().rpc('set_member_role', { user_id_in: userId, role_in: role });

    if (result.error) {
      toast('Roli nelze změnit: ' + errorMessage(result.error), false);
      await load();
      return;
    }

    toast('Role změněna.');
    await load();
  }

  async function changeStatus(userId, status) {
    var member = state.members.filter(function (m) { return m.user_id === userId; })[0];

    var confirmed = await opts.confirm({
      title: status === 'active' ? 'Aktivovat člena' : 'Deaktivovat člena',
      text: (member ? member.display_name + ' (' + member.email + ')' : 'Člen') +
        (status === 'active'
          ? ' bude moci znovu pracovat v aplikaci.'
          : ' se nebude moci přihlásit, dokud ho znovu neaktivujete.'),
      okLabel: status === 'active' ? 'Aktivovat' : 'Deaktivovat'
    });
    if (!confirmed) return;

    var result = await client().rpc('set_member_status', { user_id_in: userId, status_in: status });
    if (result.error) {
      toast('Stav nelze změnit: ' + errorMessage(result.error), false);
      return;
    }

    toast('Stav změněn.');
    await load();
  }

  /* -------------------------------- vazby UI -------------------------------- */

  function bind() {
    var inviteButton = $('#btnInvite');
    if (inviteButton) inviteButton.addEventListener('click', invite);

    /* Přechod B2C ↔ B2B (FR-76). */
    var toB2b = $('#switchToB2b');
    if (toB2b) toB2b.addEventListener('click', switchToB2b);

    var toB2c = $('#switchToB2c');
    if (toB2c) toB2c.addEventListener('click', switchToB2c);

    var ares = $('#switchAres');
    if (ares) ares.addEventListener('click', lookupAres);
  }

  global.QrTym = {
    ROLE_LABEL: ROLE_LABEL,
    STATUS_LABEL: STATUS_LABEL,
    init: function (options) {
      opts = options;
      if (!bound) { bind(); bound = true; }
    },
    load: load,
    loadMembers: loadMembers,
    loadInvitations: loadInvitations,
    loadCompany: loadCompany,
    renderMembers: renderMembers,
    renderInvitations: renderInvitations,
    renderAccountType: renderAccountType,
    invite: invite,
    resend: resend,
    revoke: revoke,
    changeRole: changeRole,
    changeStatus: changeStatus,
    transferOwnership: transferOwnership,
    switchToB2b: switchToB2b,
    switchToB2c: switchToB2c,
    lookupAres: lookupAres,
    parseDomains: parseDomains,
    getState: function () { return state; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
