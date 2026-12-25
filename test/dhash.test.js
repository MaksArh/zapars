import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { computePhotoHashes, hammingDistance, groupDuplicateMatches } from '../src/dhash.js';

async function createPatternImage(variant = 'a') {
  const width = 200;
  const height = 160;
  const raw = Buffer.alloc(width * height * 3);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      if (variant === 'a') {
        raw[idx] = Math.floor((x / width) * 255);
        raw[idx + 1] = Math.floor((y / height) * 255);
        raw[idx + 2] = x > 100 && y > 60 ? 230 : 20;
      } else {
        raw[idx] = x < 80 ? 240 : 15;
        raw[idx + 1] = Math.floor(((width - x) / width) * 255);
        raw[idx + 2] = Math.floor(((height - y) / height) * 255);
      }
    }
  }

  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

test('dHash catches recompressed and resized JPEG copy of same image', async () => {
  const originalPng = await createPatternImage('a');
  const recompressedJpeg = await sharp(originalPng)
    .resize(120, 96)
    .jpeg({ quality: 55 })
    .toBuffer();

  const hOrig = await computePhotoHashes(originalPng);
  const hCopy = await computePhotoHashes(recompressedJpeg);

  assert.ok(hOrig && hCopy);
  assert.equal(hOrig.dhash.length, 16);
  assert.notEqual(hOrig.sha256, hCopy.sha256, 'sha256 differs after recompression');

  const dist = hammingDistance(hOrig.dhash, hCopy.dhash);
  assert.ok(dist <= 6, `Expected Hamming distance <= 6, got ${dist}`);
});

test('dHash separates different images clearly', async () => {
  const imgA = await createPatternImage('a');
  const imgB = await createPatternImage('b');

  const hA = await computePhotoHashes(imgA);
  const hB = await computePhotoHashes(imgB);

  const dist = hammingDistance(hA.dhash, hB.dhash);
  assert.ok(dist > 15, `Expected Hamming distance > 15, got ${dist}`);
});

test('computePhotoHashes returns null for invalid buffer', async () => {
  const res = await computePhotoHashes(Buffer.from('not-an-image'));
  assert.equal(res, null);
});

test('groupDuplicateMatches aggregates matches per listing', () => {
  const grouped = groupDuplicateMatches([
    [
      { listingId: 'MT-001', distance: 2, senderName: 'Minh', chatName: 'Minh', createdAt: 100 },
      { listingId: 'MT-001', distance: 3, senderName: 'Minh', chatName: 'Minh', createdAt: 100 },
      { listingId: 'DN-002', distance: 5, senderName: 'Lan', chatName: 'DN Group', createdAt: 200 },
    ],
    [{ listingId: 'MT-001', distance: 1, senderName: 'Minh', chatName: 'Minh', createdAt: 100 }],
  ]);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].listingId, 'MT-001');
  assert.equal(grouped[0].matchedCount, 2);
  assert.equal(grouped[0].minDistance, 1);
});
