'use strict';

/*
 * First-run setup wizard.
 *
 * Fully offline: the catalog, the countries list and the submit all talk to
 * the API on the same origin that served this page; nothing here reaches for
 * a CDN, a font or a font-of-wisdom outside the box. The wizard is six steps,
 * one submit at the end, and the submit carries a setup_id generated once
 * per browser tab so a retried or repeated submit is a replay, never a
 * second shop.
 *
 * Written without jQuery on purpose: the page loads before any of the app
 * boot machinery exists, and the fewer moving parts a first-run screen has,
 * the fewer ways it can fail in front of somebody setting up their shop.
 */
(function (window, document) {
  const PosnicSetup = {
    step: 1,
    maxStep: 6,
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
    if (skip) skip.style.display = step === 5 && !PosnicSetup.result ? '' : 'none';
    showError('');
    if (step === 4) renderSchemes();
    if (step === 6) renderReview();
    const first = document.querySelector('.setup-step.active input, .setup-step.active select');
    if (first && step < 6) first.focus();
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

  function renderCatalog(catalog) {
    PosnicSetup.catalog = catalog;
    const host = $('sw_catalog');
    if (!host) return;
    host.innerHTML = '';
    for (const vertical of catalog.verticals || []) {
      const group = document.createElement('div');
      group.className = 'vertical';
      const title = document.createElement('label');
      title.textContent = vertical.label;
      group.appendChild(title);
      for (const sub of vertical.subcategories || []) {
        const label = document.createElement('label');
        label.className = 'sub';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = sub.id;
        box.setAttribute('data-vertical', vertical.id);
        label.appendChild(box);
        label.appendChild(document.createTextNode(' ' + sub.label));
        const count = document.createElement('small');
        count.textContent = sub.itemTypeCount
          ? sub.itemTypeCount + ' item types'
          : 'categories only';
        label.appendChild(count);
        group.appendChild(label);
      }
      host.appendChild(group);
    }
  }

  function findSubcategory(id) {
    for (const v of (PosnicSetup.catalog && PosnicSetup.catalog.verticals) || []) {
      for (const s of v.subcategories || []) {
        if (s.id === id) return { vertical: v, sub: s };
      }
    }
    return null;
  }

  function renderSchemes() {
    const host = $('sw_schemes');
    if (!host) return;
    host.innerHTML = '';
    const chosen = selectedCategories();
    const seen = new Set();
    for (const id of chosen) {
      const hit = findSubcategory(id);
      if (!hit || seen.has(hit.sub.skuScheme + ':' + hit.sub.label)) continue;
      seen.add(hit.sub.skuScheme + ':' + hit.sub.label);
      const row = document.createElement('div');
      row.className = 'setup-scheme-row';
      const name = document.createElement('div');
      const strong = document.createElement('b');
      strong.textContent = hit.sub.label;
      name.appendChild(strong);
      const code = document.createElement('code');
      code.textContent = hit.sub.skuScheme;
      const example = document.createElement('div');
      example.className = 'setup-note';
      const firstType = (hit.sub.itemTypes || [])[0];
      example.textContent = firstType
        ? 'e.g. ' + firstType.code + '-BLU-38-001'
        : '';
      row.appendChild(name);
      row.appendChild(code);
      if (example.textContent) row.appendChild(example);
      host.appendChild(row);
    }
    if (!host.children.length) {
      host.textContent = t('Nothing selected yet - go back and pick what you sell.');
    }
  }

  function renderReview() {
    const host = $('sw_review');
    if (!host) return;
    const lines = [
      value('sw_shop_name'),
      value('sw_username') + ' · ' + value('sw_email'),
      selectedCategories().length + ' business categories',
    ];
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

  /* ----------------------------------------------------------------- boot */

  async function loadCountries() {
    const select = $('sw_shop_country');
    if (!select) return;
    try {
      const res = await fetch('static/json/countries.json');
      const data = await res.json();
      const countries = data.countries || [];
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = '';
      select.appendChild(empty);
      for (const c of countries) {
        const opt = document.createElement('option');
        opt.value = c.value;
        opt.textContent = c.value;
        if (c.id != null) opt.setAttribute('data-country-id', String(c.id));
        select.appendChild(opt);
      }
    } catch (e) {
      /* countries are optional - the wizard carries on without the list */
    }
  }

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

    await loadCountries();

    const nextBtn = $('sw_next');
    const backBtn = $('sw_back');
    const skipBtn = $('sw_skip');
    if (nextBtn) nextBtn.addEventListener('click', next);
    if (backBtn) backBtn.addEventListener('click', back);
    if (skipBtn) skipBtn.addEventListener('click', () => showStep(6));
    showStep(1);
  }

  PosnicSetup.boot = boot;
  PosnicSetup.showStep = showStep;
  PosnicSetup.next = next;
  PosnicSetup.back = back;
  PosnicSetup.submit = submit;
  PosnicSetup.validateStep = validateStep;
  PosnicSetup.renderCatalog = renderCatalog;
  PosnicSetup.renderSchemes = renderSchemes;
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
