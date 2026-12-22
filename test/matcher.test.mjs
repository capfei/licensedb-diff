// Run with: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, compileTemplate, matchTemplate, rankMatches, tokenEditDistance } from '../src/shared/matcher.js';

const words = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const docs = [
  { key: 'a', text: words('alpha', 200) },
  { key: 'b', text: `${words('alpha', 100)} ${words('beta', 100)}` },
  { key: 'c', text: words('gamma', 200) }
];
const index = buildIndex(docs);
const keys = docs.map((d) => d.key);

test('an identical text ranks first at 100', () => {
  const [top] = rankMatches(index, docs[1].text, keys, 3);
  assert.equal(top.key, 'b');
  assert.equal(top.score.toFixed(2), '100.00');
});

test('a license inside a much longer page is found', () => {
  const page = `${words('page', 2000)} ${docs[2].text} ${words('more', 2000)}`;
  assert.equal(rankMatches(index, page, keys, 3)[0].key, 'c');
});

test('a short excerpt is found', () => {
  const excerpt = docs[0].text.split(' ').slice(120, 160).join(' ');
  assert.equal(rankMatches(index, excerpt, keys, 3)[0].key, 'a');
});

test('edit distance counts token edits across 32-token blocks', () => {
  const a = Array.from({ length: 100 }, (_, i) => i);
  const b = a.filter((n) => n !== 40);
  b[70] = -1;
  assert.equal(tokenEditDistance(a, b), 2);
  assert.equal(tokenEditDistance([], a), 100);
});

const template = compileTemplate([
  { type: 'beginOptional' }, { type: 'text', value: 'Title' }, { type: 'endOptional' },
  { type: 'var', match: '.{0,5000}' },
  { type: 'text', value: 'Granted by ' },
  { type: 'var', match: 'the author|the owner' },
  { type: 'text', value: ' "as is".' }
]);

test('templates accept variable, optional and layout differences', () => {
  assert.ok(matchTemplate(template, 'Title\nCopyright 2020 X\ngranted by the owner \u201Cas is\u201D.'));
  assert.ok(matchTemplate(template, 'Granted by the author "as is".'));
});

test('templates reject changed fixed text', () => {
  assert.ok(!matchTemplate(template, 'Granted by nobody "as is".'));
  assert.ok(!matchTemplate(template, 'Granted by the owner "as was".'));
});

test('many free-text fields do not cause runaway matching', () => {
  const fields = Array.from({ length: 30 }, () => [{ type: 'var', match: '.+' }, { type: 'text', value: 'a' }]).flat();
  const started = performance.now();
  assert.ok(!matchTemplate(compileTemplate([...fields, { type: 'text', value: 'z' }]), 'a'.repeat(5000)));
  assert.ok(performance.now() - started < 2000);
});
