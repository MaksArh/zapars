import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateChatCode,
  countRealEstateSignals,
  isFullListingText,
  isListingBatch,
  extractListingIdFromText,
  MessageBatcher,
} from '../src/classifier.js';
import { parseBubbleTimestamp, normalizeZaloMsgId } from '../src/zalo-watcher.js';

test('generateChatCode handles Latin, Vietnamese diacritics, Cyrillic, and collisions', () => {
  const used = new Set();
  const c1 = generateChatCode('🦭 Minh Tran', used);
  assert.equal(c1, 'MT');
  used.add(c1);

  const c2 = generateChatCode('Mỹ Tâm', used);
  assert.equal(c2, 'MT2');
  used.add(c2);

  const c3 = generateChatCode('Да Нанг Аренда', used);
  assert.equal(c3, 'DNA');

  const c4 = generateChatCode('Đà Nẵng Rent', used);
  assert.equal(c4, 'DNR');
});

test('isListingBatch distinguishes rental ads from casual chat', () => {
  assert.equal(
    isListingBatch({
      text: 'Cho thuê căn hộ 2PN full nội thất Mỹ An, giá 12tr/tháng, bao phí quản lý, cọc 1 tháng',
      photos: [],
    }),
    true
  );
  assert.equal(
    isListingBatch({
      text: '',
      photos: [{ buffer: Buffer.from([1]) }, { buffer: Buffer.from([2]) }],
    }),
    true
  );
  assert.equal(
    isListingBatch({
      text: 'Ok em, còn trống nhé',
      photos: [],
    }),
    false
  );
  assert.equal(
    isListingBatch({
      text: 'Cảm ơn chị nhiều',
      photos: [],
    }),
    false
  );
  assert.equal(
    isListingBatch({
      text: '',
      photos: [],
      videos: [{ buffer: Buffer.from('mp4') }],
    }),
    true
  );
});

test('extractListingIdFromText parses codes with or without #', () => {
  assert.equal(extractListingIdFromText('Посмотрите вот эту квартиру #MT-014 пожалуйста'), 'MT-014');
  assert.equal(extractListingIdFromText('/find dn2-007'), 'DN2-007');
  assert.equal(extractListingIdFromText('просто текст без кода'), null);
});

test('MessageBatcher merges separate photos, description, and note in sliding window', async () => {
  const flushed = [];
  const batcher = new MessageBatcher({
    idleMs: 80,
    maxMs: 400,
    onFlush: async (b) => {
      flushed.push(b);
    },
  });

  batcher.addMessage({
    chatId: 'c1',
    chatName: 'Minh Tran',
    senderId: 'u1',
    senderName: 'Minh Tran',
    zaloMsgId: 'm1',
    text: '',
    photos: [{ buffer: Buffer.from('p1') }, { buffer: Buffer.from('p2') }],
  });

  await new Promise((r) => setTimeout(r, 30));
  batcher.addMessage({
    chatId: 'c1',
    chatName: 'Minh Tran',
    senderId: 'u1',
    senderName: 'Minh Tran',
    zaloMsgId: 'm2',
    text: 'Cho thuê 2PN full NT 12tr',
    photos: [],
  });

  await new Promise((r) => setTimeout(r, 30));
  batcher.addMessage({
    chatId: 'c1',
    chatName: 'Minh Tran',
    senderId: 'u1',
    senderName: 'Minh Tran',
    zaloMsgId: 'm3',
    text: 'Không nuôi pet, cọc 1 tháng',
    photos: [],
  });

  await new Promise((r) => setTimeout(r, 150));

  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].photos.length, 2);
  assert.deepEqual(flushed[0].zaloMsgIds, ['m1', 'm2', 'm3']);
  assert.match(flushed[0].text, /2PN full NT 12tr/);
  assert.match(flushed[0].text, /Không nuôi pet/);
});

test('parseBubbleTimestamp extracts 13-digit ms timestamp from Zalo bubble IDs', () => {
  assert.equal(
    parseBubbleTimestamp('bb_msg_id_1797846844567_1052698757839964320_1052698757839964320'),
    1797846844567
  );
  assert.equal(parseBubbleTimestamp('bb_msg_id_1797846848822'), 1797846848822);
  assert.equal(parseBubbleTimestamp('dom_conv_123'), null);
});

test('normalizeZaloMsgId collapses growing photo album IDs into stable group ID', () => {
  assert.equal(
    normalizeZaloMsgId('bb_msg_id_1797846844567_1052698757839964320_999111222'),
    'bb_grp_1052698757839964320'
  );
  assert.equal(
    normalizeZaloMsgId('bb_msg_id_1797846849999_1052698757839964320_888333444'),
    'bb_grp_1052698757839964320'
  );
  assert.equal(normalizeZaloMsgId('bb_msg_id_1797846848822'), 'bb_msg_id_1797846848822');
});

test('countRealEstateSignals and isFullListingText distinguish full ads from follow-up notes', () => {
  const fullListing = [
    'Cho thuê căn hộ Napoleon view trực diện biển - Bắc Nha Trang',
    'Giá thuê: 14.5 triệu / tháng',
    'Diện tích 56m2 - 2 Phòng Ngủ - 1wc',
    'Cọc 2 - thanh toán 1',
  ].join('\n');
  assert.ok(countRealEstateSignals(fullListing) >= 4);
  assert.equal(isFullListingText(fullListing), true);

  const followUp = 'Đây là ảnh hôm nay ạ, đang vô nội thất như miêu tả ở bài viết ạ';
  assert.equal(countRealEstateSignals(followUp), 0);
  assert.equal(isFullListingText(followUp), false);
  assert.equal(isListingBatch({ text: followUp, photos: [] }), false);
  assert.equal(
    isListingBatch({
      text: 'Пожалуйста, сделайте это до ее приезда; я напомню об этом менеджеру.',
      photos: [{ buffer: Buffer.from([1]) }],
    }),
    false
  );
});

test('MessageBatcher splits two separate full listings, casual chat, and new album into distinct batches', async () => {
  const flushed = [];
  const batcher = new MessageBatcher({
    idleMs: 120,
    maxMs: 500,
    onFlush: async (b) => {
      flushed.push(b);
    },
  });

  const apt1 = [
    'Cho thuê căn hộ Studio Cồn Tân Lập Nha Trang',
    'Giá Thuê: 10 triệu / tháng',
    'Diện tích: 30m2',
    'Cọc 1 thanh toán 2',
  ].join('\n');
  const apt2 = [
    'Cho thuê căn hộ Napoleon view trực diện biển - Bắc Nha Trang',
    'Giá Thuê: 14.5 triệu / tháng',
    'Diện tích: 56m2 - 2 Phòng Ngủ - 1wc',
    'Cọc 2 - thanh toán 1',
  ].join('\n');

  // 1. Casual chat BEFORE an apartment must stay separate
  await batcher.addMessage({
    chatId: 'c1',
    chatName: 'Tan',
    senderId: 'u1',
    senderName: 'Tan',
    zaloMsgId: 'chat1',
    text: 'Chúng ta đều phải cố gắng haha',
    photos: [],
  });

  // 2. First full listing + its photos
  await batcher.addMessage({
    chatId: 'c1',
    chatName: 'Tan',
    senderId: 'u1',
    senderName: 'Tan',
    zaloMsgId: 'apt1',
    text: apt1,
    photos: [{ buffer: Buffer.from('a1') }],
  });

  // 3. Banter reply right after listing -> flushes apt1 and starts note batch
  await batcher.addMessage({
    chatId: 'c1',
    chatName: 'Tan',
    senderId: 'u1',
    senderName: 'Tan',
    zaloMsgId: 'banter1',
    text: 'Họ muốn gần biển 🤣',
    photos: [],
  });

  // 4. Second full listing -> flushes banter and starts apt2
  await batcher.addMessage({
    chatId: 'c1',
    chatName: 'Tan',
    senderId: 'u1',
    senderName: 'Tan',
    zaloMsgId: 'apt2',
    text: apt2,
    photos: [{ buffer: Buffer.from('b1') }],
  });

  // 5. New photo album after apt2 -> flushes apt2 and starts new album batch
  await batcher.addMessage({
    chatId: 'c1',
    chatName: 'Tan',
    senderId: 'u1',
    senderName: 'Tan',
    zaloMsgId: 'alb3',
    text: '',
    photos: [{ buffer: Buffer.from('c1') }, { buffer: Buffer.from('c2') }],
  });

  await batcher.flushAll();

  assert.equal(flushed.length, 5);
  assert.deepEqual(flushed[0].zaloMsgIds, ['chat1']);
  assert.deepEqual(flushed[1].zaloMsgIds, ['apt1']);
  assert.deepEqual(flushed[2].zaloMsgIds, ['banter1']);
  assert.deepEqual(flushed[3].zaloMsgIds, ['apt2']);
  assert.deepEqual(flushed[4].zaloMsgIds, ['alb3']);
});
