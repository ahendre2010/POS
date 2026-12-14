'use strict';

/*
 * First-run setup wizard.
 *
 * Fully offline: the catalog, the countries list and the submit all talk to
 * the API on the same origin that served this page; nothing here reaches for
 * a CDN, a font or a font-of-wisdom outside the box. The wizard is five
 * steps - the SKU scheme review merged into the catalog step as editable
 * inline templates - one submit at the end, and the submit carries a
 * setup_id generated once per browser tab so a retried or repeated submit
 * is a replay, never a second shop.
 *
 * Written without jQuery on purpose: the page loads before any of the app
 * boot machinery exists, and the fewer moving parts a first-run screen has,
 * the fewer ways it can fail in front of somebody setting up their shop.
 */
(function (window, document) {
  const PosnicSetup = {
    step: 1,
    maxStep: 5,
    catalog: null,
    credentials: null,
    setupId: null,
    submitted: false,
    result: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function apiBase() {
    /* API_URL is set inline in setup.html before this script runs; in the DOM
       test harness it is injected the same way. */
    return (window.API_URL || window.location.origin + '/').replace(/\/?$/, '/');
  }

  function t(english) {
    /* The i18n runtime swaps <lang> text in at load on the real pages. The
       wizard runs before login machinery, so dynamic strings stay English
       here; the static markup carries <lang> keys as everywhere else. */
    return english;
  }

  function showError(message) {
    const box = $('setup_error');
    if (!box) return;
    box.textContent = message || '';
    box.style.display = message ? 'block' : 'none';
  }

  function newSetupId() {
    /* One id per browser tab, kept in sessionStorage so a refresh on the
       finish step retries the SAME setup rather than starting a new one. */
    try {
      const existing = window.sessionStorage.getItem('posnic_setup_id');
      if (existing) return existing;
      const id =
        'setup-' +
        (window.crypto && window.crypto.getRandomValues
          ? Array.from(window.crypto.getRandomValues(new Uint8Array(12)))
              .map((b) => b.toString(16).padStart(2, '0'))
              .join('')
          : String(Date.now()) + String(Math.random()).slice(2));
      window.sessionStorage.setItem('posnic_setup_id', id);
      return id;
    } catch (e) {
      return 'setup-' + String(Date.now());
    }
  }

  async function fetchJson(path, options) {
    const res = await fetch(apiBase() + path.replace(/^\//, ''), options);
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      /* a non-JSON answer is a failure shape of its own */
    }
    return { status: res.status, json };
  }

  /* ---------------------------------------------------------------- steps */

  function showStep(step) {
    PosnicSetup.step = step;
    const sections = document.querySelectorAll('.setup-step');
    sections.forEach((s) => {
      s.classList.toggle('active', Number(s.getAttribute('data-step')) === step);
    });
    document.querySelectorAll('[data-step-dot]').forEach((dot) => {
      const n = Number(dot.getAttribute('data-step-dot'));
      dot.classList.toggle('done', n < step);
      dot.classList.toggle('current', n === step);
    });
    const back = $('sw_back');
    const next = $('sw_next');
    const finish = $('sw_finish');
    const skip = $('sw_skip');
    if (back) back.style.display = step > 1 && !PosnicSetup.result ? '' : 'none';
    if (next) next.style.display = step < PosnicSetup.maxStep && !PosnicSetup.result ? '' : 'none';
    if (finish) finish.style.display = step === PosnicSetup.maxStep && !PosnicSetup.result ? '' : 'none';
    /* The receipt step is the skippable one - everything in it has a default. */
    if (skip) skip.style.display = step === 4 && !PosnicSetup.result ? '' : 'none';
    showError('');
    if (step === 5) renderReview();
    const first = document.querySelector('.setup-step.active input, .setup-step.active select');
    if (first && step < 5) first.focus();
  }

  function value(id) {
    const el = $(id);
    return el ? String(el.value || '').trim() : '';
  }

  function validateStep(step) {
    if (step === 1) {
      if (!value('sw_shop_name')) return t('Your shop needs a name.');
      return null;
    }
    if (step === 2) {
      if (value('sw_username').length < 3) return t('Choose a username of at least 3 characters.');
      const email = value('sw_email');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return t('Enter a valid email address.');
      if (value('sw_password').length < 8) return t('The password must be at least 8 characters.');
      if (value('sw_password') !== value('sw_password_confirm'))
        return t('The two passwords do not match.');
      return null;
    }
    if (step === 3) {
      if (!selectedCategories().length) return t('Pick at least one line of business.');
      return null;
    }
    return null;
  }

  function next() {
    const problem = validateStep(PosnicSetup.step);
    if (problem) {
      showError(problem);
      return false;
    }
    if (PosnicSetup.step < PosnicSetup.maxStep) showStep(PosnicSetup.step + 1);
    return true;
  }

  function back() {
    if (PosnicSetup.step > 1) showStep(PosnicSetup.step - 1);
  }

  /* -------------------------------------------------------------- catalog */

  function selectedCategories() {
    return Array.from(document.querySelectorAll('#sw_catalog input[type=checkbox]:checked')).map(
      (c) => c.value
    );
  }

  /* The catalog tree: verticals expand to their subcategories, and each
     subcategory expands to the item types it will seed (with the HSN and
     GST rule hints that say what the type really is) plus its SKU scheme
     template as an editable input. Expansion is purely presentational -
     selection stays the subcategory checkbox, exactly the granularity the
     seed understands. Native <details>/<summary> stays the keyboard-operable
     disclosure control; the explicit leading arrow keeps the affordance on
     the row itself rather than as the browser's detached list marker. */
  function disclosureArrow() {
    const arrow = document.createElement('span');
    arrow.className = 'tree-disclosure';
    arrow.setAttribute('aria-hidden', 'true');
    return arrow;
  }

  function schemeExample(template, type) {
    if (!template || !type || !type.code) return '';
    return String(template)
      .replace(/\{type\}/g, type.code)
      .replace(/\{brand\}/g, 'BRND')
      .replace(/\{colour\}/g, 'BL')
      .replace(/\{size\}/g, '38')
      .replace(/\{seq:(\d+)\}/g, (match, width) => '1'.padStart(Number(width) || 3, '0'));
  }

  function renderCatalog(catalog) {
    PosnicSetup.catalog = catalog;
    const host = $('sw_catalog');
    if (!host) return;
    host.innerHTML = '';
    for (const vertical of catalog.verticals || []) {
      const group = document.createElement('details');
      group.className = 'vertical';
      const title = document.createElement('summary');
      title.className = 'catalog-tree-summary';
      title.appendChild(disclosureArrow());
      title.appendChild(document.createTextNode(vertical.label));
      group.appendChild(title);
      for (const sub of vertical.subcategories || []) {
        const subDetails = document.createElement('details');
        subDetails.className = 'sub-details';
        const subSummary = document.createElement('summary');
        subSummary.className = 'catalog-tree-summary';
        subSummary.appendChild(disclosureArrow());
        const label = document.createElement('label');
        label.className = 'sub';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = sub.id;
        box.setAttribute('data-vertical', vertical.id);
        /* A click on the checkbox or its label must check the box, not
           toggle the disclosure. Both clicks need stopping: the label's
           own, and the synthetic click label activation fires on the
           input, which would otherwise bubble up through the summary. */
        label.addEventListener('click', (event) => event.stopPropagation());
        box.addEventListener('click', (event) => event.stopPropagation());
        label.appendChild(box);
        label.appendChild(document.createTextNode(sub.label));
        const count = document.createElement('small');
        count.textContent = sub.itemTypeCount
          ? sub.itemTypeCount + ' item types'
          : 'categories only';
        label.appendChild(count);
        subSummary.appendChild(label);
        subDetails.appendChild(subSummary);

        const body = document.createElement('div');
        body.className = 'sub-detail-body';
        const types = sub.itemTypes || [];
        if (types.length) {
          const list = document.createElement('ul');
          for (const type of types) {
            const li = document.createElement('li');
            let text = type.name + ' (' + type.code + ')';
            const hints = [];
            if (type.hsn) hints.push('HSN ' + type.hsn);
            if (type.gstRule) hints.push(type.gstRule);
            if (hints.length) text += ' - ' + hints.join(', ');
            li.textContent = text;
            list.appendChild(li);
          }
          body.appendChild(list);
        }
        /* The SKU scheme template, editable inline: this input is what
           replaced the old read-only review step. The catalog default is
           the prefilled value; an untouched input sends no override. */
        const schemeRow = document.createElement('label');
        schemeRow.className = 'sku-scheme-edit';
        schemeRow.appendChild(document.createTextNode(t('Item code pattern') + ' '));
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'sku-scheme-input';
        input.setAttribute('data-subcategory', sub.id);
        input.setAttribute('data-default', sub.skuScheme || '');
        input.value = sub.skuScheme || '';
        input.maxLength = 120;
        input.spellcheck = false;
        schemeRow.appendChild(input);
        const example = document.createElement('small');
        const firstType = types[0];
        example.textContent = firstType ? 'e.g. ' + schemeExample(input.value, firstType) : '';
        input.addEventListener('input', () => {
          example.textContent = firstType && input.value.trim()
            ? 'e.g. ' + schemeExample(input.value, firstType)
            : '';
        });
        schemeRow.appendChild(example);
        body.appendChild(schemeRow);
        subDetails.appendChild(body);
        group.appendChild(subDetails);
      }
      host.appendChild(group);
    }
  }

  /* Per-subcategory template overrides for the submit: only for SELECTED
     subcategories, only where the operator actually changed the template,
     and a blanked input means "no override" rather than a broken empty
     template the server would have to refuse. */
  function collectSchemeOverrides() {
    const chosen = new Set(selectedCategories());
    const overrides = {};
    document.querySelectorAll('#sw_catalog .sku-scheme-input').forEach((input) => {
      const sub = input.getAttribute('data-subcategory');
      if (!chosen.has(sub)) return;
      const edited = String(input.value || '').trim();
      const original = input.getAttribute('data-default') || '';
      if (edited && edited !== original) overrides[sub] = edited;
    });
    return overrides;
  }

  function renderReview() {
    const host = $('sw_review');
    if (!host) return;
    const lines = [
      value('sw_shop_name'),
      value('sw_username') + ' · ' + value('sw_email'),
      selectedCategories().length + ' business categories',
    ];
    if (value('sw_shop_gstin')) lines.push('GSTIN ' + value('sw_shop_gstin'));
    host.innerHTML = '';
    const list = document.createElement('ul');
    for (const line of lines) {
      const li = document.createElement('li');
      li.textContent = line;
      list.appendChild(li);
    }
    host.appendChild(list);
  }

  /* --------------------------------------------------------------- submit */

  function collectPayload() {
    return {
      setup_id: PosnicSetup.setupId,
      key: PosnicSetup.credentials ? PosnicSetup.credentials.key : value('sw_key'),
      secret: PosnicSetup.credentials ? PosnicSetup.credentials.secret : value('sw_secret'),
      shop: {
        name: value('sw_shop_name'),
        address: value('sw_shop_address'),
        phone: value('sw_shop_phone'),
        gstin: value('sw_shop_gstin'),
        country: value('sw_shop_country'),
        country_id:
          ($('sw_shop_country') &&
            $('sw_shop_country').selectedOptions &&
            $('sw_shop_country').selectedOptions[0] &&
            $('sw_shop_country').selectedOptions[0].getAttribute('data-country-id')) ||
          '',
        state: value('sw_shop_state'),
        currency: value('sw_shop_currency'),
      },
      admin: {
        firstname: value('sw_firstname'),
        lastname: value('sw_lastname'),
        username: value('sw_username'),
        email: value('sw_email'),
        password: value('sw_password'),
        password_confirm: value('sw_password_confirm'),
      },
      businessCategories: selectedCategories(),
      skuSchemeOverrides: collectSchemeOverrides(),
      printDesign: {
        paper: value('sw_paper') || 'thermal',
        header: value('sw_header'),
        footer: value('sw_footer'),
      },
    };
  }

  function showDone(data) {
    PosnicSetup.result = data || {};
    const done = $('sw_done');
    const finish = $('sw_finish');
    const nextBtn = $('sw_next');
    const backBtn = $('sw_back');
    const skipBtn = $('sw_skip');
    if (finish) finish.style.display = 'none';
    if (nextBtn) nextBtn.style.display = 'none';
    if (backBtn) backBtn.style.display = 'none';
    if (skipBtn) skipBtn.style.display = 'none';
    const review = $('sw_review');
    if (review) review.style.display = 'none';
    const creds = $('sw_cred_fields');
    if (creds) creds.style.display = 'none';
    if (done) done.style.display = '';
    const codes = data && Array.isArray(data.recoveryCodes) ? data.recoveryCodes : null;
    const recovery = $('sw_recovery');
    const codeHost = $('sw_recovery_codes');
    if (codes && codes.length && recovery && codeHost) {
      recovery.style.display = '';
      codeHost.innerHTML = '';
      for (const code of codes) {
        const el = document.createElement('code');
        el.textContent = code;
        codeHost.appendChild(el);
      }
    }
    /* The login page is prefilled with the new username - one less thing to
       type on the screen a new owner is about to meet. */
    const gotoLogin = $('sw_goto_login');
    if (gotoLogin && data && data.username) {
      gotoLogin.href = 'login.html?username=' + encodeURIComponent(data.username);
    }
  }

  async function submit(event) {
    if (event && event.preventDefault) event.preventDefault();
    if (PosnicSetup.submitted) return false;
    /* Steps validate before advancing, but a fast finger on Enter can reach
       the finish button early - check every step once more here. */
    for (let s = 1; s <= 3; s++) {
      const problem = validateStep(s);
      if (problem) {
        showStep(s);
        showError(problem);
        return false;
      }
    }
    PosnicSetup.submitted = true;
    showError('');
    const payload = collectPayload();
    try {
      const { status, json } = await fetchJson('api/install/wizard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (status === 200 && json && json.type === 'success') {
        showDone(json.data || {});
      } else if (status === 401 && !PosnicSetup.credentials) {
        /* Wrong or missing manual key - open the credential fields. */
        const creds = $('sw_cred_fields');
        if (creds) creds.style.display = '';
        showError((json && json.message) || t('The install key or secret is wrong.'));
      } else {
        showError((json && (json.message || (json.data && json.data.readable))) || t('Setup failed.'));
      }
    } catch (e) {
      showError(t('The server did not answer. Is it running?'));
    }
    PosnicSetup.submitted = false;
    return false;
  }

  /* -------------------------------------------------- reference dropdowns
   *
   * Country, state and currency are the SAME reference data the business
   * settings page edits against: the anonymous, byte-identical
   * setting/getJSON* endpoints (see settings.routes.js - static reference
   * data, public by design, so the pre-login wizard can read them). Country
   * options carry data-country-id - what the wizard's payload extraction
   * reads - and data-setting-id, the attribute settings.js keys on, so both
   * readers find the id where they expect it. */

  function makeOption(value, label) {
    const opt = document.createElement('option');
    opt.value = value == null ? '' : String(value);
    opt.textContent = label == null ? '' : String(label);
    return opt;
  }

  function resetSelect(select) {
    select.innerHTML = '';
    select.appendChild(makeOption('', ''));
  }

  function countryListFrom(json) {
    /* The endpoint wraps the file in {type, data}; the bundled fallback IS
       the file. Both end at the same array. */
    return (json && json.data && json.data.countries) || (json && json.countries) || [];
  }

  function fillCountries(countries) {
    const select = $('sw_shop_country');
    if (!select) return;
    resetSelect(select);
    for (const c of countries) {
      if (!c || !c.value) continue;
      const opt = makeOption(c.value, c.value);
      if (c.id != null) {
        opt.setAttribute('data-country-id', String(c.id));
        opt.setAttribute('data-setting-id', String(c.id));
      }
      if (c.sortname) opt.setAttribute('data-sortname', String(c.sortname));
      select.appendChild(opt);
    }
  }

  async function loadCountries() {
    try {
      const res = await fetchJson('api/setting/getJSONCountry?name=countries');
      if (res.status === 200 && countryListFrom(res.json).length) {
        fillCountries(countryListFrom(res.json));
        return;
      }
    } catch (e) {
      /* fall through to the bundled copy */
    }
    try {
      const res = await fetch('static/json/countries.json');
      fillCountries(countryListFrom(await res.json()));
    } catch (e) {
      /* countries are optional - the wizard carries on without the list */
    }
  }

  async function loadCurrencies() {
    const select = $('sw_shop_currency');
    if (!select) return;
    try {
      const res = await fetchJson('api/setting/getJSONCurrency');
      const list = (res.json && res.json.data && res.json.data.currency) || [];
      resetSelect(select);
      for (const c of list) {
        if (!c || !c.text) continue;
        /* The option's VALUE is the ISO-4217 code: it is what the wizard
           payload carries in shop.currency, and what the install service
           matches against currency.json's text field. */
        const opt = makeOption(c.text, c.value || c.text);
        if (c.symbol) opt.setAttribute('data-currency-symbol', c.symbol);
        if (c.id != null) opt.setAttribute('data-currency-id', String(c.id));
        select.appendChild(opt);
      }
    } catch (e) {
      /* optional - currency can still be typed nowhere else, so an empty
         dropdown only means the shop falls back to the server's own
         country-derived resolution at install */
    }
  }

  async function loadCountryCurrencyMap() {
    try {
      /* country_currency.json is the install service's own ISO-3166 →
         ISO-4217 table, served by the same reference-file endpoint. */
      const res = await fetchJson('api/setting/getJSONCountry?name=country_currency');
      const data = res.json && res.json.data;
      if (res.status === 200 && data && typeof data === 'object') {
        const map = {};
        for (const key of Object.keys(data)) {
          if (key.charAt(0) !== '_' && typeof data[key] === 'string') map[key] = data[key];
        }
        PosnicSetup.countryCurrencyMap = map;
      }
    } catch (e) {
      /* auto-select simply stays silent */
    }
  }

  async function loadStates(countryId) {
    const select = $('sw_shop_state');
    if (!select) return;
    /* A country change starts a new race: a slow answer for the previous
       country must never overwrite the states of the one now chosen. */
    const request = (PosnicSetup.stateRequest || 0) + 1;
    PosnicSetup.stateRequest = request;
    /* The previous selection goes with the previous country - a Tamil Nadu
       left over under a Singapore pick is a wrong address, not a helpful
       memory. */
    resetSelect(select);
    if (!countryId) return;
    try {
      const res = await fetchJson('api/setting/getJSONState?id=' + encodeURIComponent(countryId));
      if (PosnicSetup.stateRequest !== request) return;
      const states = (res.json && res.json.data && res.json.data.stateJsonArray) || [];
      for (const name of states) {
        select.appendChild(makeOption(name, name));
      }
    } catch (e) {
      /* a country without a state list leaves the empty choice */
    }
  }

  function autoSelectCurrency() {
    const countrySelect = $('sw_shop_country');
    const currencySelect = $('sw_shop_currency');
    if (!countrySelect || !currencySelect) return;
    const chosen = countrySelect.selectedOptions && countrySelect.selectedOptions[0];
    if (!chosen || !chosen.value) return;
    const sortname = chosen.getAttribute('data-sortname');
    const map = PosnicSetup.countryCurrencyMap || {};
    let code = sortname ? map[String(sortname).toUpperCase()] : null;
    if (!code) {
      /* The same fallback the install service keeps: a currency.json entry
         named after the country itself. */
      const prefix = String(chosen.value).trim().toLowerCase() + ' ';
      const hit = Array.from(currencySelect.options).find(
        (o) => o.textContent.trim().toLowerCase().indexOf(prefix) === 0
      );
      code = hit ? hit.value : null;
    }
    if (!code) return;
    const match = Array.from(currencySelect.options).find((o) => o.value === code);
    /* This runs only on a country CHANGE, so a currency the operator picked
       afterwards is never overwritten - the default is a starting point,
       not a cage. */
    if (match) currencySelect.value = code;
  }

  function onCountryChange() {
    const select = $('sw_shop_country');
    const chosen = select && select.selectedOptions && select.selectedOptions[0];
    loadStates(chosen ? chosen.getAttribute('data-country-id') : '');
    autoSelectCurrency();
  }

  /* ----------------------------------------------------------------- boot */

  async function boot() {
    PosnicSetup.setupId = newSetupId();

    /* First-run only: a server with users sends the page away. */
    let status = null;
    try {
      status = await fetchJson('api/install/status');
    } catch (e) {
      /* unanswered - fall through to the form anyway; submit will say so */
    }
    const loading = $('setup_loading');
    if (loading) loading.style.display = 'none';
    if (status && status.json && status.json.data && status.json.data.needsSetup === false) {
      const already = $('setup_already');
      if (already) already.style.display = '';
      return;
    }

    const form = $('setup_form');
    if (form) {
      form.style.display = '';
      form.addEventListener('submit', submit);
    }

    /* This machine's own setup proof. Not being given it just means the
       browser is on another machine of the network - the finish step asks
       for the key and secret instead. */
    try {
      const creds = await fetchJson('api/install/bootstrap-credentials');
      if (creds.status === 200 && creds.json && creds.json.data) {
        PosnicSetup.credentials = creds.json.data;
      } else {
        const credFields = $('sw_cred_fields');
        if (credFields) credFields.style.display = '';
      }
    } catch (e) {
      const credFields = $('sw_cred_fields');
      if (credFields) credFields.style.display = '';
    }

    /* The business categories. */
    try {
      const catalog = await fetchJson('api/install/catalog');
      if (catalog.status === 200 && catalog.json && catalog.json.data) {
        renderCatalog(catalog.json.data);
      }
    } catch (e) {
      /* the step will say nothing is selected; submit fails validation */
    }

    /* The reference dropdowns - countries, the currency list and the
       country→currency ISO map. Independent of each other, so one slow
       answer never holds the others back. */
    await Promise.all([loadCountries(), loadCurrencies(), loadCountryCurrencyMap()]);
    const countrySelect = $('sw_shop_country');
    if (countrySelect) countrySelect.addEventListener('change', onCountryChange);

    const nextBtn = $('sw_next');
    const backBtn = $('sw_back');
    const skipBtn = $('sw_skip');
    if (nextBtn) nextBtn.addEventListener('click', next);
    if (backBtn) backBtn.addEventListener('click', back);
    if (skipBtn) skipBtn.addEventListener('click', () => showStep(5));
    showStep(1);
  }

  PosnicSetup.boot = boot;
  PosnicSetup.showStep = showStep;
  PosnicSetup.next = next;
  PosnicSetup.back = back;
  PosnicSetup.submit = submit;
  PosnicSetup.validateStep = validateStep;
  PosnicSetup.renderCatalog = renderCatalog;
  PosnicSetup.collectSchemeOverrides = collectSchemeOverrides;
  PosnicSetup.loadStates = loadStates;
  PosnicSetup.loadCurrencies = loadCurrencies;
  PosnicSetup.autoSelectCurrency = autoSelectCurrency;
  PosnicSetup.onCountryChange = onCountryChange;
  PosnicSetup.collectPayload = collectPayload;
  PosnicSetup.selectedCategories = selectedCategories;
  PosnicSetup.showDone = showDone;
  PosnicSetup._el = $;
  window.PosnicSetup = PosnicSetup;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window, document);
