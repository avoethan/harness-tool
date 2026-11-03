/**
 * The JSON-quoted secret pattern (`"token": "..."`) is opt-in: ordinary JSON
 * (a locale's `"password": "Password"`, an API example's
 * `"token": "Your session token"`) hits it, so the gate's added-line scan and
 * the pause hook keep the value patterns of 0.13, while the area bundle heads
 * and the agent's note text ask for it.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { findSecrets, redactText } from '../../../src/lib/redact';
import { scanAddedLines } from '../../../src/gate/secrets';

const LOCALE = ['  "password": "Password",', '  "token": "Your session token",', '  "apiKey": "Enter your API key"'];

test('json-secret: ordinary JSON lines pass the gate secrets scan as they did in 0.13', () => {
  for (const l of LOCALE) assert.deepEqual(findSecrets(l), [], l);
  const added = new Map([['src/locales/en.json', LOCALE.map((text, i) => ({ line: i + 2, text }))]]);
  assert.deepEqual(scanAddedLines(added), []);
  // a real value in a JSON line is still caught by the value patterns
  assert.deepEqual(scanAddedLines(new Map([['a.json', [{ line: 1, text: '"token": "ghp_abcdefghijklmnopqrstuvwxyz0123"' }]]])).map((f) => f.pattern), ['github-token']);
});

test('json-secret: asked for, it finds and redacts a JSON-quoted secret key; replaced values are not hits', () => {
  const l = '{ "token": "abcdefgh12345678xyz" }';
  assert.deepEqual(findSecrets(l), []);
  assert.deepEqual(findSecrets(l, { jsonKeys: true }).map((h) => h.name), ['json-secret']);
  assert.equal(redactText(l), l);
  assert.equal(redactText(l, { jsonKeys: true }), '{ [REDACTED] }');
  assert.deepEqual(findSecrets('{ "token": "[REDACTED]" }', { jsonKeys: true }), []);
});
