/* Inventura online – business web (úvodní stránka)
   ---------------------------------------------------------------------------
   Zajišťuje marketingovou část webu:
     • načte ceník z tabulky `plans` (veřejně čitelná) a vykreslí ho,
     • naplní výběr tarifu v registračním formuláři (podle B2B/B2C),
     • odešle poptávku / registraci / kontaktní zprávu přes RPC `submit_lead`,
     • doplní strukturovaná data (SEO) s aktuálními cenami.

   Formuláře mají skryté pole „company_website“ (honeypot) – roboti ho vyplní,
   server takový požadavek tiše zahodí. */
'use strict';

(function (global) {
  var opts = null;
  var plans = [];
  var activeTab = 'b2b';

  function $(sel) { return document.querySelector(sel); }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function value(sel) {
    var el = $(sel);
    return el && el.value ? String(el.value).trim() : '';
  }

  function fill(sel, text) {
    var el = $(sel);
    if (el) el.value = text || '';
  }

  function toast(message, ok) {
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  function money(value, currency) {
    var n = Number(value || 0);
    if (!n) return 'zdarma';
    var text = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 0 }).format(n);
    return text + ' ' + (currency && currency !== 'CZK' ? currency : 'Kč');
  }

  function limitLabels(limits) {
    var l = limits || {};
    var out = [];

    out.push(l.items === null || l.items === undefined ? 'neomezeně kusů' : l.items + ' kusů');
    if (l.users) out.push(l.users === 1 ? '1 uživatel' : l.users + ' uživatelů');
    if (l.companies) out.push(l.companies === 1 ? '1 firma' : l.companies + ' firem');
    if (l.retention_days) {
      var roky = Math.round(Number(l.retention_days) / 365);
      out.push('archiv ' + (roky >= 1 ? roky + ' roky' : l.retention_days + ' dní'));
    }

    return out;
  }

  function features(plan) {
    var f = plan.features || {};
    var out = [];

    if (f.assets) out.push('Zápůjčky, revize a termíny');
    if (f.api) out.push('Veřejné API');
    if (f.offline) out.push('Práce offline');
    if (f.audit) out.push('Audit změn');
    if (f.photos) out.push('Fotky u majetku');
    if (f.protocol) out.push('PDF protokol');
    if (f.partner) out.push('Partner režim (klienti)');
    if (f.sso) out.push('Firemní přihlášení (SSO)');

    return out;
  }

  function planByCode(code) {
    return plans.filter(function (p) { return p.code === code; })[0] || null;
  }

  function visiblePlans() {
    return plans.filter(function (p) { return p.audience === activeTab; });
  }

  /* ------------------------------- ceník ---------------------------------- */

  function renderPricing() {
    var grid = $('#priceGrid');
    if (!grid) return;

    var list = visiblePlans();
    if (!list.length) {
      grid.innerHTML = '<p class="muted small">Ceník se nepodařilo načíst.</p>';
      return;
    }

    var cheapestPaid = list.filter(function (p) { return Number(p.price_month) > 0; })[0];

    grid.innerHTML = list.map(function (plan) {
      var isFree = !Number(plan.price_month);
      var highlight = cheapestPaid && plan.code === cheapestPaid.code;

      var items = limitLabels(plan.limits).concat(features(plan)).map(function (item) {
        return '<li>' + esc(item) + '</li>';
      }).join('');

      return '<article class="price-card' + (highlight ? ' highlight' : '') + '">' +
        (highlight ? '<span class="price-flag">Nejčastější volba</span>' : '') +
        '<h3>' + esc(plan.name) + '</h3>' +
        '<p class="price-value">' + esc(money(plan.price_month, plan.currency)) +
          '<small>/ měsíc bez DPH</small></p>' +
        (Number(plan.price_year)
          ? '<p class="price-year">nebo ' + esc(money(plan.price_year, plan.currency)) + ' / rok</p>'
          : '') +
        '<ul class="price-list">' + items + '</ul>' +
        '<a class="btn ' + (isFree ? 'ghost' : 'primary') + '" href="#registrace" ' +
          'data-plan="' + esc(plan.code) + '">' +
          (isFree ? 'Začít zdarma' : 'Mám zájem') + '</a>' +
      '</article>';
    }).join('');

    grid.querySelectorAll('a[data-plan]').forEach(function (link) {
      link.addEventListener('click', function () {
        selectPlan(link.getAttribute('data-plan'));
      });
    });
  }

  function selectPlan(code) {
    var plan = planByCode(code);
    if (!plan) return;

    var radio = document.querySelector('input[name="reqType"][value="' + plan.audience + '"]');
    if (radio) radio.checked = true;

    fillRequestPlans();
    fill('#reqPlan', plan.code);
  }

  function fillRequestPlans() {
    var select = $('#reqPlan');
    if (!select) return;

    var type = (document.querySelector('input[name="reqType"]:checked') || {}).value || 'b2b';
    var keep = select.value;

    select.innerHTML = '<option value="">— vyberte tarif —</option>' +
      plans.filter(function (p) { return p.audience === type; }).map(function (p) {
        return '<option value="' + esc(p.code) + '">' + esc(p.name) +
          ' – ' + esc(money(p.price_month, p.currency)) + '/měs.</option>';
      }).join('');

    if (keep) select.value = keep;
  }

  /* --------------------------- strukturovaná data -------------------------- */

  function renderStructuredData() {
    if (!plans.length) return;

    var graph = [{
      '@type': 'ItemList',
      'name': 'Ceník Inventura online',
      'itemListElement': plans.map(function (plan, index) {
        return {
          '@type': 'ListItem',
          'position': index + 1,
          'item': {
            '@type': 'Offer',
            'name': plan.name,
            'price': String(Number(plan.price_month || 0)),
            'priceCurrency': plan.currency || 'CZK',
            'url': 'https://inventura.online/#cenik',
            'category': plan.audience === 'b2c' ? 'B2C' : 'B2B'
          }
        };
      })
    }];

    var script = document.createElement('script');
    script.type = 'application/ld+json';
    script.textContent = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph });
    document.head.appendChild(script);
  }

  /* ------------------------------- formuláře ------------------------------- */

  async function submit(payload) {
    if (!opts || !opts.getClient) throw new Error('Aplikace není připojena k serveru.');

    var client = await opts.getClient();
    var result = await client.rpc('submit_lead', payload);
    if (result.error) throw result.error;

    return result.data || {};
  }

  function setInfo(sel, text, ok) {
    var el = $(sel);
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('error', ok === false);
  }

  async function handleLead(event) {
    event.preventDefault();
    setInfo('#leadInfo', 'Odesílám…');

    try {
      var data = await submit({
        email_in: value('#leadEmail'),
        kind_in: 'lead',
        source_in: 'web:popoptavka',
        honeypot_in: value('#leadHp')
      });
      fill('#leadEmail', '');
      setInfo('#leadInfo', data.message || 'Děkujeme, ozveme se vám.');
      toast('Děkujeme, ozveme se vám.');
    } catch (error) {
      setInfo('#leadInfo', 'Zprávu nelze odeslat: ' + errorMessage(error), false);
    }
  }

  async function handleRegistrationRequest(event) {
    event.preventDefault();

    var errBox = $('#reqError');
    if (errBox) errBox.classList.add('hidden');
    setInfo('#reqInfo', 'Odesílám…');

    var type = (document.querySelector('input[name="reqType"]:checked') || {}).value || 'b2b';

    try {
      var data = await submit({
        email_in: value('#reqEmail'),
        name_in: value('#reqName'),
        phone_in: value('#reqPhone'),
        company_in: value('#reqCompany'),
        ico_in: value('#reqIco'),
        message_in: value('#reqMessage'),
        kind_in: 'registration',
        plan_code_in: value('#reqPlan'),
        account_type_in: type,
        service_in: value('#reqService'),
        source_in: 'web:registrace',
        honeypot_in: value('#reqHp')
      });

      setInfo('#reqInfo', data.message || 'Registraci jsme přijali.');
      toast('Registrace odeslána.');
      ['#reqName', '#reqCompany', '#reqIco', '#reqPhone', '#reqMessage'].forEach(function (sel) {
        fill(sel, '');
      });
    } catch (error) {
      setInfo('#reqInfo', '');
      if (errBox) {
        errBox.textContent = 'Registraci nelze odeslat: ' + errorMessage(error);
        errBox.classList.remove('hidden');
      }
    }
  }

  async function handleContact(event) {
    event.preventDefault();

    var errBox = $('#contactError');
    if (errBox) errBox.classList.add('hidden');
    setInfo('#contactInfo', 'Odesílám…');

    try {
      var data = await submit({
        email_in: value('#contactEmail'),
        name_in: value('#contactName'),
        message_in: value('#contactMessage'),
        kind_in: 'contact',
        service_in: value('#contactService'),
        source_in: 'web:kontakt',
        honeypot_in: value('#contactHp')
      });

      fill('#contactMessage', '');
      setInfo('#contactInfo', data.message || 'Děkujeme za zprávu.');
      toast('Zpráva odeslána.');
    } catch (error) {
      setInfo('#contactInfo', '');
      if (errBox) {
        errBox.textContent = 'Zprávu nelze odeslat: ' + errorMessage(error);
        errBox.classList.remove('hidden');
      }
    }
  }

  /* --------------------------- načtení a vazby ----------------------------- */

  async function load() {
    if (!opts || !opts.getClient) {
      renderPricing();
      return;
    }

    try {
      var client = await opts.getClient();
      var result = await client.from('plans')
        .select('code, name, audience, price_month, price_year, currency, limits, features, active, sort')
        .eq('active', true)
        .order('sort');

      if (result.error) throw result.error;
      plans = result.data || [];
    } catch (error) {
      if (global.console) console.warn('Ceník se nepodařilo načíst: ' + errorMessage(error));
      plans = [];
    }

    renderPricing();
    fillRequestPlans();
    renderStructuredData();
  }

  var bound = false;

  function bind() {
    var year = $('#landingYear');
    if (year) year.textContent = String(new Date().getFullYear());

    document.querySelectorAll('.price-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        activeTab = tab.getAttribute('data-price-tab') || 'b2b';
        document.querySelectorAll('.price-tab').forEach(function (other) {
          other.classList.toggle('active', other === tab);
        });
        renderPricing();
      });
    });

    document.querySelectorAll('input[name="reqType"]').forEach(function (radio) {
      radio.addEventListener('change', fillRequestPlans);
    });

    var leadForm = $('#leadForm');
    if (leadForm) leadForm.addEventListener('submit', handleLead);

    var requestForm = $('#regRequestForm');
    if (requestForm) requestForm.addEventListener('submit', handleRegistrationRequest);

    var contactForm = $('#contactForm');
    if (contactForm) contactForm.addEventListener('submit', handleContact);

    /* Tlačítko z ceníku („Chci nabídku na inventuru“) předvyplní kontaktní
       formulář a odscrolluje na něj. */
    document.querySelectorAll('[data-service-cta]').forEach(function (button) {
      button.addEventListener('click', function () {
        var select = $('#contactService');
        if (select) select.value = button.getAttribute('data-service-cta') || 'onsite';

        var target = $('#kontakt');
        if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });

        var email = $('#contactEmail');
        if (email) global.setTimeout(function () { email.focus(); }, 700);
      });
    });
  }

  global.QrLanding = {
    init: function (options) {
      opts = options || {};
      if (!bound) { bind(); bound = true; }
      return load();
    },
    load: load,
    selectPlan: selectPlan,
    getPlans: function () { return plans; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
