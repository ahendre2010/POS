'use strict';

(function (window, document) {
  const PosnicSetup = {
    step: 1,
    maxStep: 5,
    catalog: null,
    credentials: null,
    setupId: null,
    submitted: false,
    result: null,
    receiptSkipped: false,
    currencyManual: false,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function apiBase() {
    return (window.API_URL || window.location.origin + '/').replace(/\/?$/, '/');
  }

  function storedLanguageCode() {
    try {
      const direct = window.localStorage.getItem('language_code');
      if (direct) return direct;
      const legacy = window.localStorage.getItem('language_herf') || '';
      const match = /^([a-z]{2}(?:-[A-Za-z]{2,4})?)_/.exec(legacy);
      return match ? match[1] : '';
    } catch (e) {
      return '';
    }
  }

  function chooseLanguage(list) {
    const available = (Array.isArray(list) ? list : [])
      .map((entry) => String((entry && entry.code) || ''))
      .filter(Boolean);
    const stored = storedLanguageCode();
    if (available.includes(stored)) return stored;
    const wanted = Array.isArray(window.navigator.languages) && window.navigator.languages.length
      ? window.navigator.languages
      : [window.navigator.language || ''];
    for (const locale of wanted) {
      const exact = available.find((code) => code.toLowerCase() === String(locale).toLowerCase());
      if (exact) return exact;
      const primary = String(locale).split('-')[0].toLowerCase();
      const partial = available.find((code) => code.toLowerCase().split('-')[0] === primary);
      if (partial) return partial;
    }
    return 'en';
  }

  function translationKey(el, attr) {
    if (attr) return el.getAttribute('data-t-' + attr) || '';
    const own = el.getAttribute && el.getAttribute('data-t');
    if (own) return own;
    return Array.from(el.classList || []).find((name) => name.indexOf('lang_') === 0) || '';
  }

  function applyTranslationDict(dict) {
    const rtl = { ar: 1, he: 1, fa: 1, ur: 1, ps: 1, sd: 1, ug: 1, yi: 1, dv: 1, ckb: 1 };
    const value = (key) => {
      const translated = dict && dict[key];
      return typeof translated === 'string' && translated.trim() ? translated : '';
    };
    document.querySelectorAll('lang[class*="lang_"]').forEach((el) => {
      const translated = value(translationKey(el));
      if (translated) el.textContent = translated;
    });
    document.querySelectorAll('[data-t]').forEach((el) => {
      const translated = value(translationKey(el));
      if (translated) el.textContent = translated;
    });
    ['placeholder', 'title', 'aria-label'].forEach((attr) => {
      document.querySelectorAll('[data-t-' + attr + ']').forEach((el) => {
        const translated = value(translationKey(el, attr));
        if (translated) el.setAttribute(attr, translated);
      });
    });
    const code = PosnicSetup.languageCode || 'en';
    document.documentElement.lang = code;
    document.documentElement.dir = rtl[code.split('-')[0]] ? 'rtl' : 'ltr';
  }

  // The pre-login wizard cannot use the signed-in app's i18n runtime.
  async function applyTranslations() {
    try {
      const index = await fetch('languages/index.json');
      if (!index.ok) return;
      const list = await index.json();
      const code = chooseLanguage(list);
      PosnicSetup.languageCode = code;
      if (!code || code === 'en') {
        document.documentElement.lang = 'en';
        return;
      }
      const [response, messages] = await Promise.all([
        fetch('languages/' + encodeURIComponent(code) + '.json'),
        fetch('languages/msg-' + encodeURIComponent(code) + '.json'),
      ]);
      if (messages.ok) PosnicSetup.serverMessages = await messages.json();
      if (response.ok) applyTranslationDict(await response.json());
    } catch (e) {
    }
  }

  function say(text) {
    const messages = PosnicSetup.serverMessages || {};
    return typeof text === 'string' && messages[text] ? messages[text] : text;
  }

  function showError(message) {
    const box = $('setup_error');
    if (!box) return;
    box.textContent = say(message) || '';
    box.style.display = message ? 'block' : 'none';
  }

  // Stable per tab so retries replay the same setup; it is not a secret.
  function newSetupId() {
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

  // Mirrors the app CSRF contract: learn the token, return it on writes, and retry once after rotation.
  let csrfToken = '';
  async function fetchJson(path, options, csrfRetried) {
    const opts = Object.assign({}, options);
    if (csrfToken && opts.method && opts.method !== 'GET') {
      opts.headers = Object.assign({}, opts.headers, { 'X-XSRF-TOKEN': csrfToken });
    }
    const res = await fetch(apiBase() + path.replace(/^\//, ''), opts);
    const learned = res.headers.get('X-CSRF-TOKEN');
    if (learned) csrfToken = learned;
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
    }
    if (
      res.status === 403 &&
      learned &&
      json &&
      json.code === 'CSRF_TOKEN_MISMATCH' &&
      opts.method &&
      opts.method !== 'GET' &&
      !csrfRetried
    ) {
      return fetchJson(path, options, true);
    }
    return { status: res.status, json };
  }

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

    if (skip) skip.style.display = step === 4 && !PosnicSetup.result ? '' : 'none';
    showError('');
    if (step === 4) PosnicSetup.receiptSkipped = false;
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
      if (!value('sw_shop_name')) return 'Your shop needs a name.';
      return null;
    }
    if (step === 2) {
      if (value('sw_username').length < 3) return 'Choose a username of at least 3 characters.';
      const email = value('sw_email');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter a valid email address.';
      const password = value('sw_password');
      if (password.length < 8) return 'The password must be at least 8 characters.';
      if (new TextEncoder().encode(password).length > 72)
        return 'The password must not exceed 72 UTF-8 bytes.';
      if (password !== value('sw_password_confirm'))
        return 'The two passwords do not match.';
      return null;
    }
    if (step === 3) {
      if (!selectedCategories().length) return 'Pick at least one line of business.';
      if (!value('sw_sku_default')) return 'Choose the business item code pattern.';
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

  // Enter navigates; only the visible final submit may install.
  function handleFormEnter(event) {
    if (event.key !== 'Enter') return;
    const target = event.target;
    if (!target || !target.matches || !target.matches('input, select')) return;
    if (target.type === 'checkbox' || target.type === 'radio' || target.type === 'button' || target.type === 'submit') return;
    event.preventDefault();
    if (PosnicSetup.step < PosnicSetup.maxStep) next();
  }

  // Vertical boxes are bulk gestures; leaf subcategories are the payload.
  function selectedCategories() {
    return Array.from(
      document.querySelectorAll('#sw_catalog input[type=checkbox][data-vertical]:checked')
    ).map((c) => c.value);
  }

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

  function firstCatalogType(catalog) {
    for (const vertical of (catalog && catalog.verticals) || []) {
      for (const sub of vertical.subcategories || []) {
        if ((sub.itemTypes || []).length) return sub.itemTypes[0];
      }
    }
    return { code: 'ABC' };
  }

  function updateDefaultExample() {
    const input = $('sw_sku_default');
    const example = $('sw_sku_example');
    if (!input || !example) return;
    const template = input.value.trim();
    example.textContent = template
      ? 'e.g.' + ' ' + schemeExample(template, firstCatalogType(PosnicSetup.catalog))
      : '';
  }

  function verticalById(id) {
    return ((PosnicSetup.catalog && PosnicSetup.catalog.verticals) || []).find((v) => v.id === id) || null;
  }

  function subcategoryRecord(id) {
    for (const vertical of (PosnicSetup.catalog && PosnicSetup.catalog.verticals) || []) {
      const hit = (vertical.subcategories || []).find((sub) => sub.id === id);
      if (hit) return { vertical, sub: hit };
    }
    return null;
  }

  function applyVerticalDefaultSuggestion() {
    const input = $('sw_sku_default');
    if (!input || input.getAttribute('data-touched') === '1') return;
    for (const box of document.querySelectorAll('#sw_catalog input[type=checkbox][data-vertical]:checked')) {
      const vertical = verticalById(box.getAttribute('data-vertical'));
      if (vertical && vertical.suggestedSkuScheme) {
        input.value = vertical.suggestedSkuScheme;
        updateDefaultExample();
        return;
      }
    }
  }

  function refreshOverrideChoices() {
    const select = $('sw_override_subcategory');
    if (!select) return;
    const current = select.value;
    select.innerHTML = '';
    const chosen = selectedCategories();
    for (const id of chosen) {
      const found = subcategoryRecord(id);
      if (!found) continue;
      const option = document.createElement('option');
      option.value = id;
      option.textContent = found.sub.label;
      select.appendChild(option);
    }
    if (chosen.includes(current)) select.value = current;
    prefillOverrideTemplate();

    document.querySelectorAll('#sw_override_rows .sku-override-row').forEach((row) => {
      if (!chosen.includes(row.getAttribute('data-subcategory'))) row.remove();
    });
  }

  function prefillOverrideTemplate() {
    const select = $('sw_override_subcategory');
    const template = $('sw_override_template');
    if (!select || !template) return;
    const row = document.querySelector('#sw_override_rows .sku-override-row[data-subcategory="' + select.value + '"]');
    if (row) {
      template.value = row.getAttribute('data-template') || '';
      return;
    }
    const found = subcategoryRecord(select.value);
    template.value = (found && found.vertical.suggestedSkuScheme) || value('sw_sku_default');
  }

  function addSchemeOverride() {
    const select = $('sw_override_subcategory');
    const templateInput = $('sw_override_template');
    if (!select || !templateInput || !select.value) return;
    const template = templateInput.value.trim();
    if (!template) return;
    const existing = document.querySelector('#sw_override_rows .sku-override-row[data-subcategory="' + select.value + '"]');
    if (existing) existing.remove();
    const found = subcategoryRecord(select.value);
    const row = document.createElement('div');
    row.className = 'sku-override-row';
    row.setAttribute('data-subcategory', select.value);
    row.setAttribute('data-template', template);
    const label = document.createElement('span');
    label.textContent = (found ? found.sub.label : select.value) + ': ';
    const code = document.createElement('code');
    code.textContent = template;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-sm btn-light sku-override-remove';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => row.remove());
    row.appendChild(label);
    row.appendChild(code);
    row.appendChild(remove);
    $('sw_override_rows').appendChild(row);
  }

  function bindSchemeEditor() {
    const input = $('sw_sku_default');
    if (!input || input.getAttribute('data-bound') === '1') return;
    input.setAttribute('data-bound', '1');
    input.addEventListener('input', () => {
      input.setAttribute('data-touched', '1');
      updateDefaultExample();
    });
    const select = $('sw_override_subcategory');
    if (select) select.addEventListener('change', prefillOverrideTemplate);
    const add = $('sw_override_add');
    if (add) add.addEventListener('click', addSchemeOverride);
  }

  function clearSatisfiedError() {
    const box = $('setup_error');
    if (!box || !box.textContent) return;
    if (PosnicSetup.step === 3 && !validateStep(3)) showError('');
  }

  function syncVerticalBox(vbox, group) {
    const subs = group.querySelectorAll('input[data-vertical][type=checkbox]');
    const chosen = Array.from(subs).filter((c) => c.checked).length;
    vbox.checked = subs.length > 0 && chosen === subs.length;
    vbox.indeterminate = chosen > 0 && chosen < subs.length;
  }

  function renderCatalog(catalog) {
    PosnicSetup.catalog = catalog;
    const host = $('sw_catalog');
    if (!host) return;
    host.innerHTML = '';
    bindSchemeEditor();
    const defaultInput = $('sw_sku_default');
    if (defaultInput && !defaultInput.getAttribute('data-touched')) {
      defaultInput.value = catalog.defaultSkuScheme || '{type}-{seq:4}';
    }
    updateDefaultExample();
    for (const vertical of catalog.verticals || []) {
      const group = document.createElement('details');
      group.className = 'vertical';
      const title = document.createElement('summary');
      title.className = 'catalog-tree-summary';
      title.appendChild(disclosureArrow());
      const vlabel = document.createElement('label');
      vlabel.className = 'sub vertical-select';
      const vbox = document.createElement('input');
      vbox.type = 'checkbox';
      vbox.className = 'vertical-cascade';
      vbox.setAttribute('aria-label', vertical.label);

      vlabel.addEventListener('click', (event) => event.stopPropagation());
      vbox.addEventListener('click', (event) => event.stopPropagation());
      vbox.addEventListener('change', () => {
        const subs = group.querySelectorAll('input[data-vertical][type=checkbox]');
        subs.forEach((c) => {
          c.checked = vbox.checked;
        });
        vbox.indeterminate = false;
        refreshOverrideChoices();
        applyVerticalDefaultSuggestion();
        clearSatisfiedError();
      });
      vlabel.appendChild(vbox);
      vlabel.appendChild(document.createTextNode(vertical.label));
      title.appendChild(vlabel);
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

        label.addEventListener('click', (event) => event.stopPropagation());
        box.addEventListener('click', (event) => event.stopPropagation());
        box.addEventListener('change', () => {
          refreshOverrideChoices();
          applyVerticalDefaultSuggestion();
          clearSatisfiedError();
          const cascade = group.querySelector('.vertical-cascade');
          if (cascade) syncVerticalBox(cascade, group);
        });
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
        subDetails.appendChild(body);
        group.appendChild(subDetails);
      }
      host.appendChild(group);
    }
  }

  function collectSchemeOverrides() {
    const chosen = new Set(selectedCategories());
    const overrides = {};
    document.querySelectorAll('#sw_override_rows .sku-override-row').forEach((row) => {
      const sub = row.getAttribute('data-subcategory');
      const template = String(row.getAttribute('data-template') || '').trim();
      if (chosen.has(sub) && template) overrides[sub] = template;
    });
    return overrides;
  }

  function renderReview() {
    const host = $('sw_review');
    if (!host) return;

    const categoryCount = selectedCategories().length;
    const lines = [
      value('sw_shop_name'),
      value('sw_username') + ' · ' + value('sw_email'),
      categoryCount + (categoryCount === 1 ? ' business category' : ' business categories'),
    ];
    const place = [value('sw_shop_state'), value('sw_shop_country')].filter(Boolean).join(', ');
    if (place) lines.push(place);
    if (value('sw_shop_currency')) lines.push('Currency' + ': ' + value('sw_shop_currency'));
    if (value('sw_shop_gstin')) lines.push('GSTIN ' + value('sw_shop_gstin'));
    if (value('sw_sku_default')) lines.push('Item code pattern' + ': ' + value('sw_sku_default'));
    const overrides = collectSchemeOverrides();
    for (const sub of Object.keys(overrides)) {
      const found = subcategoryRecord(sub);
      lines.push(
        (found ? found.sub.label : sub) + ' ' + 'pattern' + ': ' + overrides[sub]
      );
    }
    const printDesign = printDesignPayload();
    if (printDesign) {
      const paperSelect = $('sw_paper');
      const paperOption =
        paperSelect && paperSelect.selectedOptions && paperSelect.selectedOptions[0];
      const paperLabel = paperOption ? paperOption.textContent.trim() : printDesign.paper;
      lines.push('Receipt paper' + ': ' + paperLabel);
      if (printDesign.header) lines.push('Receipt header' + ': ' + printDesign.header);
      if (printDesign.footer) lines.push('Receipt footer' + ': ' + printDesign.footer);
    }
    host.innerHTML = '';
    const list = document.createElement('ul');
    for (const line of lines) {
      const li = document.createElement('li');
      li.textContent = line;
      list.appendChild(li);
    }
    host.appendChild(list);
  }

  function printDesignPayload() {
    if (PosnicSetup.receiptSkipped) return null;
    return {
      paper: value('sw_paper') || 'thermal',
      header: value('sw_header'),
      footer: value('sw_footer'),
    };
  }

  function writeLocaleHandoff(locale) {
    if (!locale || typeof locale !== 'object') return;
    const keys = {
      country_setting: locale.country,
      countryid: locale.country_id,
      state_setting: locale.state,
      currency_setting: locale.currency_text,
      currencySign: locale.currency_type,
      timezone: locale.time_zone === 'Asia/Calcutta' ? 'Asia/Kolkata' : locale.time_zone,
      dateformatset: locale.client_dateformat,
      setdateformat: locale.server_dateformat,
    };
    try {
      Object.keys(keys).forEach((key) => {
        if (typeof keys[key] === 'string') window.localStorage.setItem(key, keys[key]);
      });
    } catch (e) {
    }
  }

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
      skuSchemeDefault: value('sw_sku_default'),
      skuSchemeOverrides: collectSchemeOverrides(),
      printDesign: printDesignPayload(),
    };
  }

  function showDone(data) {
    writeLocaleHandoff(data && data.locale);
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

    const gotoLogin = $('sw_goto_login');
    if (gotoLogin && data && data.username) {
      gotoLogin.href = 'login.html?username=' + encodeURIComponent(data.username);
    }

    if (data && data.gstinNote && done) {
      const note = document.createElement('div');
      note.className = 'alert alert-warning text-left';
      note.id = 'sw_gstin_note';
      note.style.marginTop = '12px';
      note.textContent = say(data.gstinNote);
      done.insertBefore(note, done.firstChild);
    }
  }

  async function submit(event) {
    if (event && event.preventDefault) event.preventDefault();
    if (PosnicSetup.submitted) return false;

    if (PosnicSetup.step !== PosnicSetup.maxStep || PosnicSetup.result) return false;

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
        const creds = $('sw_cred_fields');
        if (creds) creds.style.display = '';
        showError((json && json.message) || 'The install key or secret is wrong.');
      } else {
        showError((json && ((json.data && json.data.readable) || json.message)) || 'Setup failed.');
      }
    } catch (e) {
      showError('The server did not answer. Is it running?');
    }
    PosnicSetup.submitted = false;
    return false;
  }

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
    }
    try {
      const res = await fetch('static/json/countries.json');
      fillCountries(countryListFrom(await res.json()));
    } catch (e) {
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

        const opt = makeOption(c.text, c.value || c.text);
        if (c.symbol) opt.setAttribute('data-currency-symbol', c.symbol);
        if (c.id != null) opt.setAttribute('data-currency-id', String(c.id));
        select.appendChild(opt);
      }
    } catch (e) {
    }
  }

  async function loadCountryCurrencyMap() {
    try {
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
    }
  }

  // Ignore stale responses when the country changes mid-request.
  async function loadStates(countryId) {
    const select = $('sw_shop_state');
    if (!select) return;

    const request = (PosnicSetup.stateRequest || 0) + 1;
    PosnicSetup.stateRequest = request;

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
      const prefix = String(chosen.value).trim().toLowerCase() + ' ';
      const hit = Array.from(currencySelect.options).find(
        (o) => o.textContent.trim().toLowerCase().indexOf(prefix) === 0
      );
      code = hit ? hit.value : null;
    }
    if (!code) return;
    const match = Array.from(currencySelect.options).find((o) => o.value === code);

    if (match) currencySelect.value = code;
  }

  function onCountryChange() {
    const select = $('sw_shop_country');
    const chosen = select && select.selectedOptions && select.selectedOptions[0];
    loadStates(chosen ? chosen.getAttribute('data-country-id') : '');
    if (!PosnicSetup.currencyManual) autoSelectCurrency();
  }

  // Secrets stay out of storage; the browser warning is the draft protection.
  function armUnloadWarning() {
    if (PosnicSetup.unloadArmed) return;
    PosnicSetup.unloadArmed = true;
    document.addEventListener('input', () => {
      PosnicSetup.dirty = true;
    });
    document.addEventListener('change', () => {
      PosnicSetup.dirty = true;
    });
    window.addEventListener('beforeunload', (event) => {
      if (!PosnicSetup.dirty || PosnicSetup.result) return;
      event.preventDefault();
      event.returnValue = '';
    });
  }

  async function boot() {
    PosnicSetup.setupId = newSetupId();
    armUnloadWarning();

    let status = null;
    try {
      status = await fetchJson('api/install/status');
    } catch (e) {
      status = null;
    }
    const loading = $('setup_loading');
    if (loading) loading.style.display = 'none';
    const statusData = status && status.json ? status.json.data : null;
    if (!statusData || typeof statusData.needsSetup !== 'boolean') {
      showError('The server did not answer. Is it running?');
      return;
    }
    if (statusData.needsSetup === false) {
      const already = $('setup_already');
      if (already) already.style.display = '';
      return;
    }
    if (statusData && statusData.users > 0 && statusData.needsSetup === true) {
      const resume = $('setup_resume');
      if (resume) resume.style.display = '';
    }

    const form = $('setup_form');
    if (form) {
      form.style.display = '';
      form.addEventListener('submit', submit);
      form.addEventListener('keydown', handleFormEnter);
    }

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

    try {
      const catalog = await fetchJson('api/install/catalog');
      if (catalog.status === 200 && catalog.json && catalog.json.data) {
        renderCatalog(catalog.json.data);
      }
    } catch (e) {
    }

    await Promise.all([loadCountries(), loadCurrencies(), loadCountryCurrencyMap()]);
    const countrySelect = $('sw_shop_country');
    if (countrySelect) countrySelect.addEventListener('change', onCountryChange);
    const currencySelect = $('sw_shop_currency');
    if (currencySelect) {
      currencySelect.addEventListener('change', () => {
        PosnicSetup.currencyManual = Boolean(currencySelect.value);
      });
    }

    const nextBtn = $('sw_next');
    const backBtn = $('sw_back');
    const skipBtn = $('sw_skip');
    if (nextBtn) nextBtn.addEventListener('click', next);
    if (backBtn) backBtn.addEventListener('click', back);
    if (skipBtn) {
      skipBtn.addEventListener('click', () => {
        PosnicSetup.receiptSkipped = true;
        showStep(5);
      });
    }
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
  PosnicSetup.addSchemeOverride = addSchemeOverride;
  PosnicSetup.refreshOverrideChoices = refreshOverrideChoices;
  PosnicSetup.updateDefaultExample = updateDefaultExample;
  PosnicSetup.loadStates = loadStates;
  PosnicSetup.loadCurrencies = loadCurrencies;
  PosnicSetup.autoSelectCurrency = autoSelectCurrency;
  PosnicSetup.onCountryChange = onCountryChange;
  PosnicSetup.say = say;
  PosnicSetup.applyTranslations = applyTranslations;
  PosnicSetup.applyTranslationDict = applyTranslationDict;
  PosnicSetup.collectPayload = collectPayload;
  PosnicSetup.writeLocaleHandoff = writeLocaleHandoff;
  PosnicSetup.printDesignPayload = printDesignPayload;
  PosnicSetup.selectedCategories = selectedCategories;
  PosnicSetup.showDone = showDone;
  PosnicSetup._el = $;
  window.PosnicSetup = PosnicSetup;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      applyTranslations();
      boot();
    });
  } else {
    applyTranslations();
    boot();
  }
})(window, document);
