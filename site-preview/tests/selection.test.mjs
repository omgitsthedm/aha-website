import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { recoverSelection } from '../src/scripts/selection.ts';
const products = JSON.parse(await readFile(new URL('../src/data/products.json', import.meta.url), 'utf8'));
const variants = products.flatMap(p => p.variants.map(v => ({ ...v, slug: p.slug, title: p.title, price: p.price })));

test('Meta IDs and supplier SKUs recover the same size without accepting URL prices', () => {
  const result = recoverSelection('?products=KEQN72Y22B5RL3V5NFVACNWQ%3A2%2CAPQ-6208401S8A1%3A2&price=1', variants);
  assert.deepEqual(result.lines.map(v => [v.slug, v.size, v.quantity, v.price]), [['yikes-cropped-hoodie', '2XL', 2, 55], ['yikes-crewneck', 'L', 2, 52]]);
  assert.equal(result.incomplete, false);
});

test('unknown, retired, negative, fractional and excessive quantities cannot become purchasable selections', () => {
  for (const entry of ['retired:1', 'APQ-6208401S8A1:-1', 'APQ-6208401S8A1:0', 'APQ-6208401S8A1:1.5', 'APQ-6208401S8A1:11', 'APQ-6208401S8A1:2:extra', 'APQ-6208401S8A1:Infinity']) {
    const result = recoverSelection(`?products=${encodeURIComponent(entry)}`, variants);
    assert.equal(result.lines.length, 0, entry);
    assert.equal(result.incomplete, true, entry);
  }
  assert.equal(recoverSelection('?products='+'a'.repeat(4097), variants).incomplete, true);
});

test('duplicates merge only within the cap and a bad line does not erase valid selections', () => {
  const result = recoverSelection('?products=APQ-6208401S8A1:2,3CAFSZ345DL6VRX5CNBI6YDQ:3,retired:1', variants);
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0].quantity, 5);
  assert.equal(result.incomplete, true);
});

test('recovery page remains outside the sitemap and explicitly tells crawlers not to index it', async () => {
  const html = await readFile(new URL('../dist/checkout/index.html', import.meta.url), 'utf8');
  assert.match(html, /name="robots" content="noindex, noarchive"/);
  const sitemap = await readFile(new URL('../dist/sitemap.xml', import.meta.url), 'utf8');
  assert.ok(!sitemap.includes('/checkout'));
});

test('a reminder restores declared counts only and cannot turn a malformed line into one unit', () => {
  const id = variants[0].id;
  for (const bad of [id, id + ':', id + ':0', id + ':-3', id + ':1.4', id + ':1e0', id + ':3:2', id + ':11', variants[0].sku + ':1']) {
    const result = recoverSelection('?bag=' + bad, variants);
    assert.deepEqual(result.lines, []);
    assert.equal(result.incomplete, true);
  }
  const partial = recoverSelection('?bag=' + id + ':2,unknown:3,' + id + ':2', variants);
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.lines.map(v => [v.id, v.quantity]), [[id, 2]]);
});

test('repeated keys and mixed bag sources never combine orders', () => {
  const id = variants[0].id;
  for (const [a, b] of [['products', 'products'], ['bag', 'bag'], ['products', 'bag'], ['bag', 'products']]) {
    const result = recoverSelection('?' + a + '=' + id + ':1&' + b + '=' + id + ':1', variants);
    assert.deepEqual(result.lines, []);
    assert.equal(result.incomplete, true);
  }
  assert.equal(recoverSelection('?utm_source=instagram', variants).incomplete, false);
  assert.deepEqual(recoverSelection('?bag=' + 'x'.repeat(8193), variants).lines, []);
});

test('a valid reminder may include every purchased size without truncation at the twentieth line', () => {
  const expected = variants.map((v, i) => [v.id, 1 + i % 10]);
  const result = recoverSelection('?bag=' + expected.map(row => row.join(':')).join(','), variants);
  assert.ok(expected.length > 20);
  assert.equal(result.incomplete, false);
  assert.deepEqual(result.lines.map(v => [v.id, v.quantity]), expected);
});
