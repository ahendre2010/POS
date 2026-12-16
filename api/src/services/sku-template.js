'use strict';

/*
 * SKU template parsing, validation and rendering.
 *
 * This module deliberately has no database or route knowledge: it owns the
 * template language and nothing else, so scheme persistence and generation
 * policy can change without re-testing string rendering inline.
 *
 * Template rules from the benchmark: uppercase letters/digits/dashes only;
 * letters O and I are dropped from attribute-derived fragments because
 * digits 0 and 1 legitimately appear in sizes and sequences and a printed
 * tag must never make a person guess which they are looking at; a rendered
 * SKU beyond 16 characters earns a warning, not an error.
 */

const LENGTH_GUIDANCE = 16;
const TOKEN_RE = /\{([a-z]+)(?::(\d+))?\}/g;
const KNOWN_TOKENS = new Set(['type', 'brand', 'colour', 'size', 'seq']);

function parseTemplate(template) {
  const source = String(template || '');
  const segments = [];
  let cursor = 0;
  for (const match of source.matchAll(TOKEN_RE)) {
    if (match.index > cursor) {
      segments.push({ kind: 'text', text: source.slice(cursor, match.index) });
    }
    const name = match[1];
    if (name === 'seq') {
      segments.push({ kind: 'seq', width: Number(match[2] || 3) });
    } else if (name === 'type') {
      segments.push({ kind: 'type' });
    } else {
      segments.push({ kind: 'attr', name });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) segments.push({ kind: 'text', text: source.slice(cursor) });
  return segments;
}

/*
 * Validation is a save-time gate, not a render-time surprise. A template
 * that cannot produce a unique uppercase code is refused; a merely long or
 * unconventional one is accepted with warnings the settings page can show.
 */
function validateTemplate(template) {
  const errors = [];
  const warnings = [];
  const source = String(template || '').trim();
  if (!source) errors.push('The template is empty.');
  const segments = parseTemplate(source);
  const seqs = segments.filter((s) => s.kind === 'seq');
  if (seqs.length !== 1) {
    errors.push(
      'The template needs exactly one {seq:n} segment - the sequence is what keeps generated SKUs unique.'
    );
  }
  for (const seq of seqs) {
    if (!Number.isInteger(seq.width) || seq.width < 1 || seq.width > 8) {
      errors.push('The sequence width in {seq:n} must be between 1 and 8.');
    }
  }
  if (!segments.some((s) => s.kind === 'type')) {
    warnings.push(
      'The template has no {type} segment - every item type will share one sequence of lookalike SKUs.'
    );
  }
  for (const segment of segments) {
    if (segment.kind === 'attr' && !KNOWN_TOKENS.has(segment.name)) {
      errors.push(
        `Unknown segment {${segment.name}}. Use {type}, {brand}, {colour}, {size} or {seq:n}.`
      );
    }
    if (segment.kind !== 'text') continue;
    if (!/^[A-Za-z0-9-]*$/.test(segment.text)) {
      errors.push(
        'Constant text may use only letters, digits and dashes - no spaces or special characters.'
      );
      break;
    }
  }
  const bracesStripped = source.replace(TOKEN_RE, '');
  if (/{|}/.test(bracesStripped)) {
    errors.push(
      'A segment brace is unclosed or unknown. Use {type}, {brand}, {colour}, {size} or {seq:n}.'
    );
  }
  /* Length guidance uses the fixed parts only: attribute lengths are not
    knowable at save time, so the live warning at generation is the precise
    one and this is the early one. */
  const fixedLength =
    segments.filter((s) => s.kind === 'text').reduce((n, s) => n + s.text.length, 0) +
    (seqs[0] ? seqs[0].width : 0);
  if (fixedLength > LENGTH_GUIDANCE) {
    warnings.push(
      `The constant text and sequence alone already exceed ${LENGTH_GUIDANCE} characters.`
    );
  }
  return { ok: errors.length === 0, errors, warnings, segments };
}

/*
 * Attribute value -> code fragment. Letters O and I are dropped wherever
 * they appear, because digits 0 and 1 are legitimate elsewhere in the SKU
 * and a person reading a printed tag cannot tell the pairs apart. If that
 * stripping would empty the fragment the original letters are kept - an
 * imperfect code beats an absent segment.
 */
function fragment(value, cap) {
  let out = String(value == null ? '' : value)
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9]/g, '');
  if (!out) return '';
  const stripped = out.replace(/[OI]/g, '');
  if (stripped) out = stripped;
  return cap ? out.slice(0, cap) : out;
}

function colourFragment(value, cap) {
  const name = String(value || '')
    .trim()
    .toLowerCase();
  if (!name) return '';
  try {
    /* The seeded colour master carries hand-chosen ambiguity-free codes;
       a colour the shop knows by the master's name uses that code instead
       of a mechanical abbreviation. */
    const master = require('./business-catalog').catalog().colourMaster || [];
    const hit = master.find((c) => String(c.name || '').toLowerCase() === name);
    if (hit && hit.code) return fragment(hit.code, cap || 4);
  } catch (e) {
    /* The catalog file is static seed data; never let a lookup aid break generation. */
  }
  return fragment(value, cap || 4);
}

/*
 * Conservative compression (SKU-012). The 16-character guidance is a
 * scanning-density budget, so when an honestly-rendered SKU would exceed it
 * the renderer retries with tighter fragments - never touching {type} or
 * {seq}, which carry identity and uniqueness:
 *
 *   pass 1 - natural caps (brand 4, colour 4, size 5): unchanged legacy
 *            behaviour, and what most inputs produce;
 *   pass 2 - compressed caps (brand 3, colour 2, size 3). A brand fragment
 *            longer than its cap sheds interior vowels before truncation:
 *            consonants are what a reader recognises ("Amanté" -> AMN,
 *            not AMA), and O/I are already gone as ambiguous letters;
 *   pass 3 - the compressed fragments without the dash separators. Only
 *            the template's own dashes go - fragments never contain any.
 *
 * Compression only ever applies at generation time. A SKU once generated is
 * immutable - nothing here rewrites stored values - and findability does not
 * depend on the fragments: sale search matches the item NAME (which carries
 * the brand and attribute text) and the barcode, so a compressed SKU still
 * finds its item.
 */
const RENDER_PASSES = [
  { brand: 4, colour: 4, size: 5, other: 4, compress: false, dashes: true },
  { brand: 3, colour: 2, size: 3, other: 3, compress: true, dashes: true },
  { brand: 3, colour: 2, size: 3, other: 3, compress: true, dashes: false },
];

function vowelCompress(text, cap) {
  if (text.length <= cap) return text;
  const squashed = text[0] + text.slice(1).replace(/[AEU]/g, '');
  /* If vowels alone do not bring it inside the cap, truncation of the
     squashed consonant form is still a better abbreviation than chopping
     the original - the leading letters a reader scans for survive. */
  return (squashed || text).slice(0, cap);
}

function renderSegments(segments, { typeCode, attributes = {}, seq }, profile = RENDER_PASSES[0]) {
  const parts = [];
  for (const segment of segments) {
    if (segment.kind === 'text') {
      parts.push(
        profile.dashes ? segment.text.toUpperCase() : segment.text.toUpperCase().replace(/-/g, '')
      );
    } else if (segment.kind === 'type') {
      parts.push(fragment(typeCode || '', 0));
    } else if (segment.kind === 'seq') {
      parts.push(String(seq).padStart(segment.width, '0'));
    } else if (segment.kind === 'attr') {
      const raw = attributes[segment.name];
      if (segment.name === 'colour') {
        parts.push(colourFragment(raw, profile.colour));
      } else if (segment.name === 'size') {
        parts.push(fragment(raw, profile.size));
      } else {
        const cap = segment.name === 'brand' ? profile.brand : profile.other;
        const plain = fragment(raw, 0);
        parts.push(profile.compress ? vowelCompress(plain, cap) : plain.slice(0, cap));
      }
    }
  }
  return parts.join('');
}

function collapseBlanks(rendered) {
  /* Blank optional attributes (an unbranded piece, a one-size item) must not
    leave doubled separators behind: fragments never contain dashes, so a
    dash run is always an empty segment's artefact. */
  return rendered.replace(/-{2,}/g, '-').replace(/^-|-$/g, '');
}

function render(template, input) {
  const segments = parseTemplate(template);
  const natural = collapseBlanks(renderSegments(segments, input, RENDER_PASSES[0]));
  /* Inside the scanning budget the natural render wins untouched. Only an
     over-length result earns compression, and each pass applies wholesale -
     never per item beyond the input's own need - so two identical pieces
     always mint the same shape. */
  if (natural.length <= LENGTH_GUIDANCE) return natural;
  for (let pass = 1; pass < RENDER_PASSES.length; pass += 1) {
    const compressed = collapseBlanks(renderSegments(segments, input, RENDER_PASSES[pass]));
    if (compressed.length <= LENGTH_GUIDANCE) return compressed;
  }
  return collapseBlanks(renderSegments(segments, input, RENDER_PASSES[RENDER_PASSES.length - 1]));
}

function lengthWarning(sku) {
  return sku.length > LENGTH_GUIDANCE
    ? `This SKU is ${sku.length} characters - beyond the ${LENGTH_GUIDANCE}-character scanning guidance. Shorten the template or the values.`
    : null;
}

module.exports = {
  LENGTH_GUIDANCE,
  parseTemplate,
  validateTemplate,
  fragment,
  render,
  lengthWarning,
};
