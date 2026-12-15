# First-run setup wizard specification

**Audience:** owner/maintainer of this fork. This describes what the code does now, not what upstream Posnic does and not an aspiration.

Primary implementation files:

- `frontend/setup.html`
- `frontend/static/script/js/setup-wizard.js`
- `api/src/routes/install.routes.js`
- `api/src/controllers/install.controller.js`
- `api/src/middleware/install.validation.js`
- `api/src/services/install-wizard.service.js`
- `api/src/services/install.service.js`
- `api/src/repositories/install.repository.js`

## Purpose

A new self-hosted or desktop installation must not open on a blank login screen with no shop, no owner account, no catalog, and no receipt defaults. The wizard is the first-run-only path that creates exactly one shop in one reviewed submit.

It deliberately reuses the existing install machinery instead of creating a second account/branch writer. Wizard-only orchestration adds:

- browser-generated idempotency (`setup_id`);
- business-catalog seeding;
- business SKU scheme setup;
- optional receipt layout;
- optional GSTIN capture;
- recovery-code display rules;
- a local install lease for concurrent first runs.

## User stories

- As a shopkeeper opening Posnic for the first time, I can create my shop without knowing the internal `register_*` API shape.
- As a developer-shopkeeper installing remotely, I can still use the install key/secret when the browser is not on the server machine.
- As the owner, I can pick the lines of business I actually stock and see what item types will be seeded before committing.
- As the owner, I can choose the business SKU pattern once, with advanced exceptions only where needed.
- As the owner, I can skip receipt layout and finish setup; defaults remain usable.
- As the owner, if my browser double-submits or the connection drops after success, retrying must not create a second shop.
- As the owner, if catalog seeding fails after account creation, a retry must resume rather than duplicate users or catalog rows.

## UX flow

The page is `frontend/setup.html`; the login page links to it only when `GET /api/install/status` says no user exists. It has five steps:

1. **Your shop** — shop name, address, phone, country, state, currency and optional GSTIN.
2. **Your account** — first/last name, username, email, password and confirmation.
3. **What do you sell?** — one business SKU pattern, optional advanced subcategory exceptions, and the catalog tree.
4. **Receipt layout** — optional paper width (`thermal` or `a4`), header and footer. This is the only step with a visible **Skip** button.
5. **Finish** — a plain-language review plus install credentials when they were not supplied by loopback bootstrap.

Important interaction details in `frontend/static/script/js/setup-wizard.js`:

- Enter inside an input/select moves to the next step rather than submitting early.
- A form submit before step 5 is swallowed even if the browser tries to implicit-submit. QA found that a hidden Finish button did not make early submission safe; the handler now refuses unless `step === maxStep`.
- Steps 1-3 are revalidated immediately before posting.
- Any input/change arms the browser `beforeunload` confirmation. The form is not persisted because passwords and install secrets must not be written to browser storage.
- The `setup_id` is generated once per browser tab and stored in `sessionStorage` as `posnic_setup_id`. A refresh on the finish step retries the same logical setup; a new tab is a new setup attempt and is refused if the first one completed.
- After success, the login link is `login.html?username=<username>`.
- If the server accepted setup but dropped a malformed optional GSTIN, `gstinNote` is displayed in a warning on the success panel.

### Country, state and currency dropdowns

These are real selects, not free text:

- countries: `GET api/setting/getJSONCountry?name=countries`, falling back to `frontend/static/json/countries.json`;
- states: `GET api/setting/getJSONState?id=<country-id>`;
- currencies: `GET api/setting/getJSONCurrency`;
- country-to-currency map: `GET api/setting/getJSONCountry?name=country_currency`.

Country options carry both `data-country-id` and `data-setting-id`. Changing country clears the prior state selection, races are ignored with a request counter, and currency auto-selection happens only on the country change. It never overwrites a later manual currency choice.

### Catalog tree and scheme editor

Step 3 renders `GET /api/install/catalog` as an expandable tree. The actual selection is the **subcategory** checkbox. Vertical checkboxes are bulk gestures that select/clear their children but have no value of their own. Expanded rows show item types with code, variant fields, HSN and GST-rule hints.

The default scheme input is seeded from the catalog's `defaultSkuScheme` (currently `{type}-{seq:4}`). The advanced editor can add an exception for a selected subcategory. Rows for unselected subcategories are removed/inert, and overrides identical to the default are not meaningful.

### Receipt layout

The UI value is mapped as follows:

| Wizard value | Branch field written |
| --- | --- |
| `printDesign.paper === 'thermal'` | `print_type: 'standard'` |
| `printDesign.paper === 'a4'` | `print_type: 'a4'` |
| nonblank `printDesign.header` | `header_print`, trimmed, max 500 chars |
| nonblank `printDesign.footer` | `footer_print`, trimmed, max 500 chars |

No `printDesign` object, or an object producing no recognized fields, leaves branch defaults untouched.

## HTTP contract

### `GET /api/install/status`

Unauthenticated by design. Response:

```json
{
  "type": "success",
  "message": "OK",
  "data": { "users": 0, "needsSetup": true }
}
```

It intentionally exposes only a count and derived boolean. It does **not** expose shop name, version, users, resume state or setup completion.

### `GET /api/install/catalog`

Unauthenticated because the wizard runs before any account exists. It returns static committed reference data from `api/src/data/business-catalog.json` through `businessCatalog.listVerticals()`:

```json
{
  "type": "success",
  "message": "OK",
  "data": {
    "version": 3,
    "defaultSkuScheme": "{type}-{seq:4}",
    "schemaNotes": { "brand": "Brand is a universal free-text item attribute, not a separate multibrand-store data model. Every garment, apparel and footwear SKU scheme carries {brand}; a single-brand shop simply enters the same brand on every item, while a multibrand shop enters the brand of each line. Brand stays free text rather than a controlled variant master because shops cannot know every supplier brand in advance." },
    "verticals": [
      {
        "id": "garment-apparel",
        "label": "Garment & Apparel Stores",
        "suggestedSkuScheme": "{type}-{brand}-{colour}-{size}-{seq:3}",
        "subcategories": [
          {
            "id": "readymade-store",
            "label": "Readymade Store",
            "itemTypeCount": 10,
            "categories": ["Men's Wear", "Women's Wear", "Kids Wear"],
            "itemTypes": [
              {
                "name": "Shirt",
                "code": "SHT",
                "variantFields": ["brand", "size", "colour"],
                "hsn": "6205",
                "gstRule": "apparel-threshold"
              }
            ]
          }
        ]
      }
    ]
  }
}
```

### `GET /api/install/bootstrap-credentials`

Pre-setup only and machine-local by intention. On success:

```json
{
  "type": "success",
  "message": "OK",
  "data": { "key": "<posnic_key>", "secret": "<posnic_secret>" }
}
```

The controller checks `req.socket.remoteAddress`, not `req.ip`, because production sets `trust proxy` and `req.ip` can be influenced by forwarded headers. It refuses:

- any request carrying `X-Forwarded-For` (a proxied request cannot prove who originated it);
- non-loopback peers;
- any server with `users > 0`;
- a server without configured `posnic_key`/`posnic_secret` (`503`).

**Important current limitation:** the implementation currently treats the whole IPv6 unique-local range `fc00::/7` as loopback. That is broader than true loopback and means a client on another machine in a ULA private network may pass the socket test before setup. This is explicitly not ideal; do not describe the endpoint as strictly loopback-safe until that is fixed. See `docs/review/round4-review.md`, P1 bootstrap finding.

### `POST /api/install/wizard`

Protected by the same install key/secret middleware as `POST /api/install/add`. Browser payload shape:

```json
{
  "setup_id": "setup-6f4d5d3a-….",
  "key": "install-key",
  "secret": "install-secret",
  "shop": {
    "name": "Asha Garments",
    "address": "12 Bazaar Street",
    "phone": "9876543210",
    "gstin": "33AAAAA0000A1Z5",
    "country": "India",
    "country_id": "101",
    "state": "Tamil Nadu",
    "currency": "INR"
  },
  "admin": {
    "firstname": "Asha",
    "lastname": "Rao",
    "username": "asha",
    "email": "asha@example.com",
    "password": "correct horse battery",
    "password_confirm": "correct horse battery"
  },
  "businessCategories": ["readymade-store", "inner-wear"],
  "skuSchemeDefault": "{type}-{brand}-{colour}-{size}-{seq:3}",
  "skuSchemeOverrides": {
    "readymade-store": "{type}-{size}-{seq:4}"
  },
  "printDesign": {
    "paper": "thermal",
    "header": "Asha Garments",
    "footer": "Thank you for shopping...!"
  }
}
```

`mapWizardPayload` translates that shape onto the legacy install contract:

- `shop.name` → `register_companyname`
- `shop.address` → `register_address`
- `shop.phone` → `register_fullnumber` and `register_userphone`
- `shop.country`, `country_id`, `state`, `city`, `currency`, `timezone` → corresponding `register_*` fields
- `admin.username/email/password/...` → `register_username`, `register_useremail`, `register_userpassword`, `register_password_confirm`, `register_firstname`, `register_lastname`
- a fresh random ObjectId string → `register_license` if absent
- `register_demo` is forced to `false`; wizard catalog seeding is the starter data and demo packs are not implicitly installed.

Wizard validation requires:

- `setup_id`: string, 8-128 chars;
- `businessCategories`: non-empty array of short strings;
- `printDesign.paper`: if present, exactly `thermal` or `a4`;
- header/footer: strings up to 500 chars;
- `shop.gstin`: optional string up to 32 chars (shape cap only; not blocking format validation);
- `skuSchemeDefault` and every `skuSchemeOverrides.*`: optional strings up to 120 chars, and nonblank values must pass `validateTemplate`.

The mapped owner/account fields then pass the same `validateInstallation` chain used by `/api/install/add`; there is not a divergent wizard password or email rule.

## Server execution order and idempotency

`InstallWizardService.processWizard` is the orchestration point.

1. **Replay lookup first.** `setup_submissions` is queried by `setup_id`. If a completed ledger row exists, the original result is returned with `replayed: true`, but `recoveryCodes` is always null and `recoveryNote` explains they were shown once.
2. **Finished-shop refusal.** If users exist and any completed setup ledger exists, a new `setup_id` is refused with code `setup-complete` and HTTP 403.
3. **Resume detection.** If users exist but no completed ledger exists, this is treated as a half-finished install. The first branch is loaded and account creation is skipped.
4. **Fresh install when needed.** Otherwise the existing `InstallService.processInstallation` runs. That service acquires the local `install_state` lock, creates license/branch/users/defaults, and returns recovery codes when recovery codes are enabled.
5. **Catalog seed.** `businessCatalog.applyCatalog` applies `businessCategories` to the branch. Failure returns `catalog-seed-failed` and deliberately writes no completion ledger. Retrying enters the resume path.
6. **SKU scheme configuration.** `skuSchemes.configureBusinessSchemes` writes the business default plus selected subcategory overrides. The wizard then preserves the branch's barcode setting but sets `inventory_internal_identifiers.enabled = true` and `generate_sku = true`. It does not enable barcode generation. Failure returns `sku-scheme-setup-failed` without ledger completion.
7. **Receipt design.** Recognized print fields are written to the branch.
8. **GSTIN.** The value is uppercased and non-alphanumerics stripped. Only a well-formed 15-character Indian GSTIN is written to `branch_gstin_number`; malformed input does not fail setup and produces `gstinNote`.
9. **Completion ledger.** `setup_submissions` stores `setup_id`, username, shop, license and the operator-facing result **without recovery codes**. A lost insert race re-reads the winner and returns a replay.

The operations are sequenced, not transactionally atomic, because account creation spans legacy install behavior. The completion ledger is the truth marker, not merely the presence of users.

## Recovery codes security model

Recovery codes are generated by the legacy install path when enabled. They are shown once in the wizard success panel. The service deliberately omits them from `setup_submissions`; a replayed submit never discloses them again. A resumed install cannot mint replacement codes because the owner account already exists.

## Install lock

`InstallService.processInstallation` wraps installation in `install_state` document `_id: 'install-lock'`. A second install receives code `install-in-progress`. Lock debris older than the 15-minute lease can be atomically replaced.

Known limitation: `releaseInstallLock()` deletes by constant `_id` without an ownership token. In the stale-reclaim sequence, an old installer can delete a newer installer's lock. This is documented in `docs/review/round4-review.md` and remains a security/correctness concern.

## Error behavior

- Validation failure: HTTP 400 with field errors and `data.readable`; the browser displays `readable` before the generic message.
- Bad/missing credentials: HTTP 401; when loopback bootstrap was unavailable the credential fields are revealed.
- Completed setup: HTTP 403.
- Catalog/SKU setup failure: HTTP 400 with a message saying the shop was not lost and to submit again.
- Network failure: browser leaves all fields intact and reports that the server did not answer.

## Edge cases pinned by QA

- A browser implicit-submit before step 5 must not create the shop.
- A refresh with typed fields triggers `beforeunload`; nothing sensitive is persisted.
- A catalog seed failure after user creation is resumable at HTTP level.
- A browser refresh after such a partial install still has a UX gap: `needsSetup` is false and the page shows only the generic “already set up” state, even though the backend supports resume. This is an actual current limitation.
- State responses for an old country cannot overwrite the newly selected country's list.
- The wizard's `register_demo` is false; sample/demo data is not silently installed.
- GSTIN format errors are nonblocking but visible in the success result.
- SKU template errors are blocking because a bad scheme seeds broken configuration into a new shop.

## Settings, permissions and data written

The wizard itself is unauthenticated pre-setup but protected by install key/secret. Later re-seeding is in Inventory Settings and requires branch write.

Data written:

- existing install collections (`users`, `branches`, tax/defaults) through legacy install lanes;
- `categories`, `variants`, `item_types` through catalog seeding;
- `sku_schemes` through scheme configuration;
- branch fields `inventory_internal_identifiers`, print fields and optional `branch_gstin_number`;
- `setup_submissions` and `install_state`, both installation-local.

## Tests

- `tests/setup-wizard.test.js` — shipped markup in JSDOM, payload shape, dropdown behavior, validation, scheme editor, hidden-submit guard and unload warning.
- `api/tests/install-wizard.integration.cjs` — first-run orchestration against in-memory MongoDB.
- `api/tests/install-wizard-resume.integration.cjs` — backend resume after a partial install.
- `api/tests/install-lock.integration.cjs` — install lease behavior.
- `tests/public-routes.test.js` — the deliberately unauthenticated pre-setup routes remain narrow.

Physical/desktop browser behavior beyond the DOM harness is not claimed by these tests.
