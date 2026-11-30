import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Redactor, findRegexSpans, luhn } from '../src/redact.js';

const loan = readFileSync(new URL('../samples/loan-letter.txt', import.meta.url), 'utf8');
const email = readFileSync(new URL('../samples/email.txt', import.meta.url), 'utf8');
const resume = readFileSync(new URL('../samples/resume.txt', import.meta.url), 'utf8');

const types = (text) => findRegexSpans(text).map((s) => `${s.type}:${s.value}`);

test('regex finds Indian identifiers in the loan letter', () => {
  const r = new Redactor();
  const { text } = r.redact(loan);
  for (const v of ['2345 6789 0123', 'ABCPS1234K', '501002345678', 'HDFC0001234', '+91 98765 43210', 'priya.sharma@example.com']) {
    assert.ok(!text.includes(v), `${v} should be hidden`);
  }
  assert.match(text, /\[AADHAAR_1\]/);
  assert.match(text, /\[PAN_1\]/);
  assert.match(text, /\[PHONE_1\]/);
  assert.match(text, /\[EMAIL_1\]/);
  assert.match(text, /\[IFSC_1\]/);
  assert.match(text, /Account No\. \[ACCOUNT_1\]/);
});

test('card vs aadhaar vs phone vs UPI in the email sample', () => {
  const t = types(email);
  assert.ok(t.includes('CARD:4111 1111 1111 1111'), t.join());
  assert.ok(t.includes('UPI:arjun.nair@okaxis'), t.join());
  assert.ok(t.includes('PHONE:9123456780'), t.join());
  assert.ok(t.includes('AADHAAR:3456-7890-1234'), t.join());
  const r = new Redactor();
  const { text } = r.redact(email);
  assert.ok(!/4111|okaxis|9123456780|3456-7890/.test(text), text);
});

test('non-Luhn long numbers are not cards; amounts are not phones', () => {
  assert.equal(luhn('4111111111111112'), false);
  const t = types('Order 1234567890123 costs Rs 450000 on 14/03/2024.');
  assert.ok(!t.some((x) => x.startsWith('CARD') || x.startsWith('PHONE')), t.join());
});

test('nano entities, stable tokens, task reuse, and restore', () => {
  const r = new Redactor();
  const doc = r.redact(loan, [
    { text: 'Priya Sharma', type: 'PERSON' },
    { text: 'Rohan Mehta', type: 'person' },
    { text: 'Flat 12B, Lotus Residency, MG Road, Kochi, Kerala 682016', type: 'ADDRESS' },
    { text: 'Not in the text', type: 'PERSON' },
    { text: '[PAN_1]', type: 'ID' },
    { text: 'x', type: 'PERSON' },
  ]);
  assert.ok(!doc.text.includes('Priya Sharma'));
  assert.ok(!doc.text.includes('Lotus Residency'));
  assert.equal(r.entries.filter((e) => e.source === 'nano').length, 3);
  // The email address contains "priya.sharma" but must stay one EMAIL token.
  assert.match(doc.text, /write to \[EMAIL_1\]/);

  const task = r.redact('Write a reply to Priya Sharma and call +91 98765 43210');
  assert.equal(task.text, 'Write a reply to [PERSON_2] and call [PHONE_1]');

  const answer = 'Dear [PERSON_2], we received PAN_1 and your Aadhaar [AADHAAR_1]. Unknown [PERSON_9] stays.';
  const out = r.restore(answer);
  assert.equal(out.text, 'Dear Priya Sharma, we received ABCPS1234K and your Aadhaar 2345 6789 0123. Unknown [PERSON_9] stays.');
  assert.equal(out.restored, 3);
});

test('spans index into redacted text', () => {
  const r = new Redactor();
  const { text, spans } = r.redact(resume, [{ text: 'Fatima Shaikh', type: 'PERSON' }]);
  for (const s of spans) assert.equal(text.slice(s.start, s.end), s.token);
  assert.ok(!/87654 32109|BQRPS5678M|fatima\.shaikh@/.test(text), text);
});

test('Remote Config extra patterns, with bad entries skipped', async () => {
  const { compileExtraPatterns } = await import('../src/redact.js');
  const { rules, errors } = compileExtraPatterns(
    JSON.stringify([{ type: 'empid', pattern: 'EMP-\\d{5}' }, { type: 'BAD', pattern: '(' }, { pattern: 'x' }]),
  );
  assert.equal(rules.length, 1);
  assert.equal(errors.length, 2);
  const r = new Redactor({ extraRules: rules });
  const out = r.redact('Employee EMP-48213 called 9123456780.');
  assert.equal(out.text, 'Employee [EMPID_1] called [PHONE_1].');
  assert.equal(r.entries[0].source, 'remote');
  assert.deepEqual(compileExtraPatterns('not json').rules, []);
  assert.deepEqual(compileExtraPatterns('').errors, []);
});

test('click-to-fix: allow list un-redacts, manual entities redact', () => {
  const r = new Redactor({ allow: ['+91 98765 43210'] });
  const out = r.redact(loan, [{ text: 'Priya Sharma', type: 'PERSON' }], [{ text: 'Lotus Residency', type: 'CUSTOM' }]);
  assert.ok(out.text.includes('+91 98765 43210'));
  assert.ok(out.text.includes('[CUSTOM_1]'));
  assert.ok(!out.text.includes('Lotus Residency'));
  assert.equal(r.restore('See [CUSTOM_1]').text, 'See Lotus Residency');
});

test('routing plan and leak guard', async () => {
  const { planRoute, ON_DEVICE_CHAR_BUDGET } = await import('../src/routing.js');
  assert.deepEqual(planRoute('private', 'x', 'unavailable'), { route: 'private', reason: null });
  assert.deepEqual(planRoute('auto', 'short', 'available'), { route: 'auto', reason: null });
  assert.equal(planRoute('auto', 'short', 'unavailable').route, 'auto');
  assert.match(planRoute('auto', 'short', 'unavailable').reason, /fell back to the cloud/);
  const long = planRoute('auto', 'a'.repeat(ON_DEVICE_CHAR_BUDGET + 1), 'available');
  assert.equal(long.route, 'deep');
  assert.match(long.reason, /Too long/);

  const r = new Redactor();
  const { text } = r.redact(loan, [{ text: 'Priya Sharma', type: 'PERSON' }]);
  assert.deepEqual(r.findLeaks(text), []);
  assert.deepEqual(r.findLeaks(text + ' Priya Sharma').map((e) => e.token), ['[PERSON_1]']);
});
