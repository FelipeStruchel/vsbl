import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBands, decodeBands, renderBands } from './bands.mjs';

const MAX = 2 ** 32 - 1;
const rnd = () => Math.floor(Math.random() * 2 ** 32);

test('encodeBands gives 32 booleans, MSB first', () => {
  const b = encodeBands(0x80000001);
  assert.equal(b.length, 32);
  assert.equal(b[0], true);
  assert.equal(b[31], true);
  assert.equal(b.filter(Boolean).length, 2);
});

test('roundtrip on edges and random values', () => {
  const vals = [0, 1, MAX, 0x55555555, 0xaaaaaaaa, ...Array.from({ length: 200 }, rnd)];
  for (const t of vals) {
    assert.equal(decodeBands(renderBands(encodeBands(t), 640, 4), 640), t);
  }
});

test('roundtrip tolerates +-20 levels of compression noise and non-divisible widths', () => {
  for (const width of [640, 1000, 333]) {
    for (const t of [0, MAX, ...Array.from({ length: 100 }, rnd)]) {
      const px = renderBands(encodeBands(t), width, 3);
      for (let i = 0; i < px.length; i++) {
        if (i % 4 !== 3) px[i] += Math.round((Math.random() * 2 - 1) * 20);
      }
      assert.equal(decodeBands(px, width), t);
    }
  }
});

test('rejects out-of-range timestamps', () => {
  assert.throws(() => encodeBands(-1));
  assert.throws(() => encodeBands(2 ** 32));
});
