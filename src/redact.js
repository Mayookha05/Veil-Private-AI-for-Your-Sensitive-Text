// Veil redaction engine.
//
// Pure JavaScript, no Firebase or browser APIs, so it runs (and is tested) in Node.
// Detection has two layers:
//   1. Regex rules for structured identifiers (Aadhaar, PAN, phone, email, ...).
//   2. Entities found by Gemini Nano on-device (names, addresses, ...), passed in
//      as { text, type } pairs. See detectEntities() in ai.js.
// Each distinct value gets a stable placeholder such as [PERSON_1], and restore()
// swaps placeholders in the AI's answer back to the real values.

/** Regex rules, highest priority first. Earlier rules win when spans overlap. */
export const REGEX_RULES = [
  {
    type: 'EMAIL',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
  },
  {
    // UPI IDs look like name@bank, with no dot after the @.
    type: 'UPI',
    re: /(?<![\w.@-])[A-Za-z0-9._-]{2,64}@(?:ok)?(?:upi|ybl|paytm|axl|ibl|sbi|icici|hdfcbank|axis|apl|kotak|yapl|axisbank|pz|waicici|oksbi|okaxis|okhdfcbank|okicici)(?![\w.])/gi,
  },
  {
    // Bank account numbers, only when introduced by an account label.
    // Above CARD/AADHAAR so a labelled 12-digit account isn't called an Aadhaar.
    type: 'ACCOUNT',
    re: /(?:a\/c|acct|account)(?:\s*(?:no\.?|number|#))?\s*[:.-]?\s*(\d{9,18})(?!\d)/gi,
    group: 1,
  },
  {
    // 13 to 19 digit card numbers, kept only when the Luhn checksum passes.
    type: 'CARD',
    re: /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g,
    validate: (m) => luhn(m.replace(/\D/g, '')),
  },
  {
    // Indian mobile numbers: optional +91 / 91 / 0 prefix, then 10 digits starting 6-9.
    type: 'PHONE',
    re: /(?<![\d+])(?:\+91[\s-]?|91[\s-]|0)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g,
  },
  {
    // Aadhaar: 12 digits, first digit 2-9, optionally grouped 4-4-4.
    // No Verhoeff check, so fake demo numbers are caught too (better safe).
    type: 'AADHAAR',
    re: /(?<!\d)[2-9]\d{3}([\s-]?)\d{4}\1\d{4}(?!\d)/g,
  },
  {
    // PAN: AAAAA9999A, where the 4th letter encodes the holder type.
    type: 'PAN',
    re: /\b[A-Z]{3}[ABCFGHLJPTK][A-Z]\d{4}[A-Z]\b/g,
  },
  {
    type: 'IFSC',
    re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/g,
  },
  {
    type: 'IP',
    re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
  },
];

/** Entity types Gemini Nano is asked to find (see ai.js). */
export const NANO_TYPES = ['PERSON', 'ADDRESS', 'ORG', 'DOB', 'ID', 'ACCOUNT', 'OTHER'];

const TOKEN_RE = /\[([A-Z]+)_(\d+)\]/g;

export function luhn(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Turn Remote Config's `extra_patterns` JSON into regex rules.
 * Format: [{ "type": "EMPID", "pattern": "EMP-\\d{5}", "flags": "i" }]
 * Bad entries are skipped and reported in `errors`, so a typo in the console
 * can never break redaction.
 */
export function compileExtraPatterns(json) {
  const rules = [];
  const errors = [];
  if (!json || !String(json).trim()) return { rules, errors };
  let list;
  try {
    list = typeof json === 'string' ? JSON.parse(json) : json;
  } catch (e) {
    return { rules, errors: [`extra_patterns is not valid JSON: ${e.message}`] };
  }
  if (!Array.isArray(list)) return { rules, errors: ['extra_patterns must be a JSON array'] };
  for (const item of list.slice(0, 50)) {
    const type = String(item?.type || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 20);
    const pattern = String(item?.pattern || '');
    if (!type || !pattern || pattern.length > 300) {
      errors.push(`Skipped pattern ${JSON.stringify(item)}: needs a letters-only "type" and a "pattern" under 300 characters`);
      continue;
    }
    try {
      const flags = 'g' + (/i/.test(item.flags || '') ? 'i' : '');
      rules.push({ type, re: new RegExp(pattern, flags), remote: true });
    } catch (e) {
      errors.push(`Skipped ${type}: ${e.message}`);
    }
  }
  return { rules, errors };
}

/** Find regex matches as spans: { start, end, value, type, source, priority }. */
export function findRegexSpans(text, extraRules = []) {
  const spans = [];
  [...REGEX_RULES, ...extraRules].forEach((rule, priority) => {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      let value = m[0];
      let start = m.index;
      if (rule.group) {
        value = m[rule.group];
        start = m.index + m[0].lastIndexOf(value);
      }
      if (rule.validate && !rule.validate(value)) continue;
      if (!value) continue;
      spans.push({ start, end: start + value.length, value, type: rule.type, source: rule.remote ? 'remote' : 'regex', priority });
    }
  });
  return spans;
}

/** Every exact occurrence of `needle` in `text`, as spans. */
function occurrences(text, needle, type, source, priority) {
  const spans = [];
  if (!needle) return spans;
  let i = text.indexOf(needle);
  while (i !== -1) {
    spans.push({ start: i, end: i + needle.length, value: needle, type, source, priority });
    i = text.indexOf(needle, i + needle.length);
  }
  return spans;
}

/** Clean up what the model returned: keep plausible, de-duplicated entities. */
export function sanitizeEntities(entities) {
  const seen = new Set();
  const out = [];
  for (const e of entities || []) {
    if (!e || typeof e.text !== 'string') continue;
    const text = e.text.trim();
    let type = String(e.type || 'OTHER').toUpperCase().replace(/[^A-Z]/g, '');
    if (!NANO_TYPES.includes(type)) type = 'OTHER';
    if (text.length < 2 || text.length > 200) continue;
    if (/^\[[A-Z]+_\d+\]$/.test(text)) continue; // already a placeholder
    if (seen.has(text)) continue;
    seen.add(text);
    out.push({ text, type });
  }
  return out;
}

/** Pick non-overlapping spans, preferring higher priority, then longer spans. */
function resolveOverlaps(spans) {
  const sorted = [...spans].sort(
    (a, b) => a.priority - b.priority || b.end - b.start - (a.end - a.start) || a.start - b.start,
  );
  const accepted = [];
  for (const s of sorted) {
    if (accepted.some((a) => s.start < a.end && a.start < s.end)) continue;
    accepted.push(s);
  }
  return accepted.sort((a, b) => a.start - b.start);
}

/**
 * Holds one placeholder table, shared by every text redacted in a session
 * (the document and the task), so the same value always gets the same token.
 */
export class Redactor {
  /**
   * extraRules: compiled Remote Config patterns (compileExtraPatterns).
   * allow: values the user chose to show (click-to-fix), never redacted.
   */
  constructor({ extraRules = [], allow = [] } = {}) {
    this.extraRules = extraRules;
    this.allow = new Set([...allow].map((v) => v.trim()));
    this.byValue = new Map(); // value -> entry
    this.byToken = new Map(); // token -> entry
    this.counters = {};
  }

  tokenFor(value, type, source) {
    const key = value.trim();
    let entry = this.byValue.get(key);
    if (!entry) {
      this.counters[type] = (this.counters[type] || 0) + 1;
      const token = `[${type}_${this.counters[type]}]`;
      entry = { token, value: key, type, source };
      this.byValue.set(key, entry);
      this.byToken.set(token, entry);
    }
    return entry.token;
  }

  /**
   * Redact `text`. `nanoEntities` are { text, type } pairs from Gemini Nano.
   * Returns { text, spans } where spans index into the *redacted* text,
   * so the UI can highlight each placeholder.
   */
  redact(text, nanoEntities = [], manual = []) {
    const candidates = findRegexSpans(text, this.extraRules);
    const MANUAL_PRIORITY = 90;
    const NANO_PRIORITY = 100;
    const KNOWN_PRIORITY = 200;
    // Text the user selected and hid by hand (click-to-fix).
    for (const m of manual) {
      const value = String(m.text || m).trim();
      if (value) candidates.push(...occurrences(text, value, m.type || 'CUSTOM', 'manual', MANUAL_PRIORITY));
    }
    for (const e of sanitizeEntities(nanoEntities)) {
      candidates.push(...occurrences(text, e.text, e.type, 'nano', NANO_PRIORITY));
    }
    // Values already hidden elsewhere (e.g. a name from the document reused in the task).
    for (const entry of this.byValue.values()) {
      candidates.push(...occurrences(text, entry.value, entry.type, entry.source, KNOWN_PRIORITY));
    }
    // Never re-redact an existing placeholder.
    const existing = [...text.matchAll(TOKEN_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
    const allowed = candidates.filter((c) => !this.allow.has(c.value.trim()));
    const spans = resolveOverlaps(allowed).filter(
      (s) => !existing.some((t) => s.start < t.end && t.start < s.end),
    );

    let out = '';
    let cursor = 0;
    const outSpans = [];
    for (const s of spans) {
      out += text.slice(cursor, s.start);
      const token = this.tokenFor(s.value, s.type, s.source);
      outSpans.push({ start: out.length, end: out.length + token.length, token });
      out += token;
      cursor = s.end;
    }
    out += text.slice(cursor);
    return { text: out, spans: outSpans };
  }

  /** The placeholder table, in token order. */
  get entries() {
    return [...this.byToken.values()];
  }

  /**
   * Leak guard: hidden values that still appear in `text`. Veil checks the
   * final prompt with this before anything can go to the cloud.
   */
  findLeaks(text) {
    return [...this.byValue.values()].filter((e) => e.value.length >= 3 && text.includes(e.value));
  }

  /** Counts per source, used for the "Nano + regex" badge. */
  sourceCounts() {
    const counts = { regex: 0, nano: 0, manual: 0, remote: 0 };
    for (const e of this.byToken.values()) counts[e.source] = (counts[e.source] || 0) + 1;
    return counts;
  }

  /**
   * Put real values back into the AI's answer. Accepts [PERSON_1] and, since
   * models sometimes drop the brackets, a bare PERSON_1 too.
   */
  restore(text) {
    const parts = this.restoreParts(text);
    return {
      text: parts.map((p) => p.text).join(''),
      restored: parts.filter((p) => p.entry).length,
    };
  }

  /** Like restore(), but as [{ text, entry? }] parts so the UI can highlight restored values. */
  restoreParts(text) {
    const parts = [];
    let cursor = 0;
    for (const m of text.matchAll(/\[?\b([A-Z]+)_(\d+)\b\]?/g)) {
      const entry = this.byToken.get(`[${m[1]}_${m[2]}]`);
      if (!entry) continue;
      if (m.index > cursor) parts.push({ text: text.slice(cursor, m.index) });
      parts.push({ text: entry.value, entry });
      cursor = m.index + m[0].length;
    }
    if (cursor < text.length) parts.push({ text: text.slice(cursor) });
    return parts;
  }
}
