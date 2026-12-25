import crypto from 'node:crypto';
import sharp from 'sharp';

/**
 * Вычисляет 64-битный перцептивный dHash (16 hex-символов) и точный SHA-256.
 * Работает полностью в оперативной памяти (Buffer), без записи фото на диск.
 */
export async function computePhotoHashes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
  }

  try {
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const raw = await sharp(buffer)
      .rotate()
      .grayscale()
      .resize(9, 8, { fit: 'fill' })
      .raw()
      .toBuffer();

    let hash = 0n;
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const left = raw[row * 9 + col];
        const right = raw[row * 9 + col + 1];
        hash = (hash << 1n) | (left > right ? 1n : 0n);
      }
    }

    const dhash = hash.toString(16).padStart(16, '0');
    return { dhash, sha256 };
  } catch {
    return null;
  }
}

/**
 * Точное расстояние Хэмминга между двумя 64-битными hex dHash.
 */
export function hammingDistance(hexA, hexB) {
  if (!hexA || !hexB) return 64;
  let diff = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
  let count = 0;
  while (diff > 0n) {
    diff &= diff - 1n;
    count++;
  }
  return count;
}

/**
 * Группирует совпадения фото по listingId, чтобы красиво показать:
 * "3 из 5 фото совпали с #MT-014 — Minh Tran, 14.12 15:20"
 */
export function groupDuplicateMatches(perPhotoMatches) {
  const map = new Map();

  for (let i = 0; i < perPhotoMatches.length; i++) {
    const matchesForThisPhoto = perPhotoMatches[i] || [];
    const seenInThisPhoto = new Set();

    for (const match of matchesForThisPhoto) {
      if (seenInThisPhoto.has(match.listingId)) continue;
      seenInThisPhoto.add(match.listingId);

      const existing = map.get(match.listingId);
      if (existing) {
        existing.matchedCount += 1;
        existing.minDistance = Math.min(existing.minDistance, match.distance);
      } else {
        map.set(match.listingId, {
          listingId: match.listingId,
          matchedCount: 1,
          minDistance: match.distance,
          senderName: match.senderName,
          chatName: match.chatName,
          zaloChatId: match.zaloChatId,
          tgTopicId: match.tgTopicId,
          tgCardMsgId: match.tgCardMsgId,
          createdAt: match.createdAt,
        });
      }
    }
  }

  return [...map.values()].sort(
    (a, b) => b.matchedCount - a.matchedCount || a.minDistance - b.minDistance || b.createdAt - a.createdAt
  );
}
