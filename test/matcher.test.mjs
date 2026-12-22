// Run with: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, commonSubsequenceLength, compileTemplate, matchTemplate, rankMatches, tokenEditDistance } from '../src/shared/matcher.js';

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

test('scattered shared words alone score low', () => {
  // Every word of the license appears in the page, but never two in a row.
  const small = buildIndex([{ key: 's', text: words('alpha', 60) }]);
  const page = Array.from({ length: 60 }, (_, i) => `alpha${59 - i} ${words(`page${i}x`, 60)}`).join(' ');
  const [top] = rankMatches(small, page, ['s'], 3);
  assert.equal(top.containment, 100);
  assert.ok(top.score < 5);
});

test('score is the word overlap when texts are close in length', () => {
  const changed = docs[0].text.split(' ').map((w, i) => (i % 10 ? w : `new${i}`)).join(' ');
  const [top] = rankMatches(index, changed, keys, 3);
  assert.equal(top.key, 'a');
  assert.equal(top.overlap.toFixed(2), (100 * 180 / 220).toFixed(2));
  assert.equal(top.score, top.overlap);
});

test('a fragment does not outrank a fuller match', () => {
  // The selection is a changed version of "whole"; "part" is only its last section.
  const ending = words('ending', 80);
  const start = words('start', 160).split(' ');
  const fragments = buildIndex([
    { key: 'whole', text: `${start.join(' ')} ${ending}` },
    { key: 'part', text: ending }
  ]);
  const changed = start.map((w, i) => (i % 8 ? w : `new${i}`)).join(' ');
  const [top, second] = rankMatches(fragments, `${changed} ${ending} ${words('extra', 60)}`, ['whole', 'part'], 3);
  assert.equal(top.key, 'whole');
  assert.equal(second.score, second.overlap);
  // On its own the same passage is still found, and so is the short text itself.
  assert.ok(rankMatches(fragments, `${words('page', 900)} ${ending}`, ['part'], 3)[0].score > 80);
  assert.equal(rankMatches(fragments, ending, ['whole', 'part'], 3)[0].key, 'part');
});

test('a bare warranty disclaimer only matches itself', () => {
  const disclaimer = `this software comes with no warranty and no liability ${words('harm', 60)}`;
  const bare = buildIndex([{ key: 'bare', text: disclaimer }]);
  assert.equal(rankMatches(bare, disclaimer, ['bare'], 3)[0].score, 100);
  const [inside] = rankMatches(bare, `${words('other', 200)} ${disclaimer}`, ['bare'], 3);
  assert.equal(inside.score, inside.overlap);
});

test('common subsequence matches a plain table across 32-token blocks', () => {
  let seed = 5;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 300; round++) {
    const a = Array.from({ length: random(110) }, () => random(6));
    const b = Array.from({ length: random(110) }, () => random(6));
    let row = new Array(b.length + 1).fill(0);
    for (const x of a) {
      const next = [0];
      b.forEach((y, j) => next.push(x === y ? row[j] + 1 : Math.max(row[j + 1], next[j])));
      row = next;
    }
    assert.equal(commonSubsequenceLength(a, b), row[b.length]);
  }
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
