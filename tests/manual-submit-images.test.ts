import test from 'node:test';
import assert from 'node:assert/strict';
import { appendTaskImages } from '../web/src/features/manual-submit-images.js';

test('pasted images append to existing attachments without replacing them', () => {
  const selected = new File(['first'], 'selected.png', { type: 'image/png' });
  const pasted = new File(['second'], 'clipboard.png', { type: 'image/png' });
  const existing = [selected];
  assert.deepEqual(appendTaskImages(existing, [pasted]), [selected, pasted]);
  assert.deepEqual(existing, [selected]);
  assert.deepEqual(appendTaskImages([], [selected, pasted]), [selected, pasted]);
});

test('image validation enforces the combined limit, file size and supported MIME types', () => {
  const png = new File(['image'], 'image.png', { type: 'image/png' });
  const existing = [png, png];
  assert.throws(() => appendTaskImages(existing, [png]), /最多上传 2 张/);
  assert.deepEqual(existing, [png, png]);
  const large = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' });
  assert.throws(() => appendTaskImages([], [large]), /每张不超过 10 MB/);
  assert.throws(() => appendTaskImages([], [new File(['<svg/>'], 'image.svg', { type: 'image/svg+xml' })]), /仅支持/);
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
    assert.equal(appendTaskImages([], [new File(['data'], 'image', { type })]).length, 1);
});
