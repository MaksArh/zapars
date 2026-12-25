import test from 'node:test';
import assert from 'node:assert/strict';
import { RealtorDB } from '../src/db.js';

test('RealtorDB manages chats, sequential IDs, notes, translations, and duplicate dHash lookup', () => {
  const db = new RealtorDB(':memory:');

  const chat1 = db.getOrCreateChat({ zaloChatId: 'z1', name: '🦭 Minh Tran', isGroup: false });
  const chat2 = db.getOrCreateChat({ zaloChatId: 'z2', name: '🦭 Lan Nguyen', isGroup: false });

  assert.equal(chat1.short_code, 'MT');
  assert.equal(chat2.short_code, 'LN');

  const id1 = db.allocateListingId(chat1.zalo_chat_id);
  const id2 = db.allocateListingId(chat1.zalo_chat_id);
  const id3 = db.allocateListingId(chat2.zalo_chat_id);
  assert.equal(id1, 'MT-001');
  assert.equal(id2, 'MT-002');
  assert.equal(id3, 'LN-001');

  db.saveListing({
    id: id1,
    zaloChatId: chat1.zalo_chat_id,
    senderName: 'Minh Tran',
    senderId: 'u1',
    rawText: '2PN 12tr full NT',
    tgTopicId: 42,
    tgCardMsgId: 1001,
    createdAt: 1700000000000,
  });

  db.addPhotoHash({
    listingId: id1,
    mediaType: 'photo',
    tgFileId: 'file_abc',
    tgMsgId: 1000,
    dhash: 'ffff0000ffff0000',
    sha256: 'sha1',
  });

  // Видео сохраняется с media_type='video' и НЕ участвует в поиске дублей dHash
  db.addPhotoHash({
    listingId: id1,
    mediaType: 'video',
    tgFileId: 'vid_xyz',
    tgMsgId: 1002,
    dhash: '',
    sha256: null,
  });
  const savedMedia = db.getListingPhotos(id1);
  assert.equal(savedMedia.length, 2);
  assert.equal(savedMedia[1].media_type, 'video');

  // Почти идентичный хэш (отличается 2 бита) из объявления другого риэлтора должен найтись
  const dups = db.findDuplicatePhotos('fffe0000fffe0000', id3, 6);
  assert.equal(dups.length, 1);
  assert.equal(dups[0].listingId, 'MT-001');
  assert.equal(dups[0].distance, 2);
  assert.equal(dups[0].senderName, 'Minh Tran');

  // Своё же объявление исключается
  const selfDups = db.findDuplicatePhotos('fffe0000fffe0000', id1, 6);
  assert.equal(selfDups.length, 0);

  // Поиск по tg_msg_id фото/карточки
  assert.equal(db.findListingByTgMsgId(1001).id, 'MT-001');
  assert.equal(db.findListingByTgMsgId(1000).id, 'MT-001');

  // Прикрепление примечания
  const withNote = db.appendNoteToListing(id1, 'Можно с маленькой собакой');
  assert.match(withNote.notes, /маленькой собакой/);

  // Кэш перевода (и защита: перевод не перезаписывает уже найденный точный location_query)
  const translated = db.saveTranslation(id1, {
    internalText: '2 спальни, 12 млн',
    clientText: '2 спальни, 12 млн (без контактов)',
    locationQuery: 'My An, Da Nang',
  });
  assert.equal(translated.translated_internal, '2 спальни, 12 млн');
  assert.equal(translated.location_query, 'My An, Da Nang');

  const translatedAgain = db.saveTranslation(id1, {
    internalText: '2 спальни, 12 млн (v2)',
    clientText: '2 спальни, 12 млн (v2)',
    locationQuery: 'Искажённая транслитерация',
  });
  assert.equal(translatedAgain.location_query, 'My An, Da Nang');

  // Отслеживание обработанных сообщений Zalo и baseline чата
  assert.equal(db.hasProcessedMessagesForChat(chat2.zalo_chat_id), false);
  db.markMessageProcessed(`__baseline__${chat2.zalo_chat_id}`, chat2.zalo_chat_id, null);
  assert.equal(db.hasProcessedMessagesForChat(chat2.zalo_chat_id), true);

  assert.equal(db.isMessageProcessed('msg_99'), false);
  db.markMessageProcessed('msg_99', chat1.zalo_chat_id, id1);
  assert.equal(db.isMessageProcessed('msg_99'), true);
  assert.equal(db.findListingIdByZaloMsgId('msg_99'), 'MT-001');

  const stats = db.getStats();
  assert.equal(stats.chats, 2);
  assert.equal(stats.listings, 1);
  assert.equal(stats.photos, 2);

  db.close();
});

test('RealtorDB manages manual tracked chats with case-insensitive and NBSP normalization', () => {
  const db = new RealtorDB(':memory:');

  assert.deepEqual(db.listTrackedChats(), []);
  assert.equal(db.isTitleTracked('SAMARA APARTMENT RENT'), false);

  const first = db.addTrackedChat('  SAMARA\u00a0APARTMENT  RENT  ');
  assert.equal(first.added, true);
  assert.equal(first.pattern, 'SAMARA APARTMENT RENT');

  const dup = db.addTrackedChat('samara apartment rent');
  assert.equal(dup.added, false);
  assert.equal(dup.pattern, 'SAMARA APARTMENT RENT');

  assert.deepEqual(db.listTrackedChats(), ['SAMARA APARTMENT RENT']);
  assert.equal(db.isTitleTracked('SAMARA\u00a0APARTMENT\u00a0RENT'), true);
  assert.equal(db.isTitleTracked('samara apartment rent — Nha Trang'), true);
  assert.equal(db.isTitleTracked('Oceanus Малышка'), false);

  const removed = db.removeTrackedChat('samara apartment');
  assert.equal(removed.removed, true);
  assert.equal(removed.pattern, 'SAMARA APARTMENT RENT');
  assert.deepEqual(db.listTrackedChats(), []);

  const missing = db.removeTrackedChat('no such group');
  assert.equal(missing.removed, false);

  db.close();
});

test('RealtorDB findNeighborListingByTopic returns nearest listing above or below note message', () => {
  const db = new RealtorDB(':memory:');
  const chat = db.getOrCreateChat({ zaloChatId: 'z1', name: 'Lê Nhật Tân', isGroup: false });

  db.saveListing({
    id: 'LNT-001',
    zaloChatId: chat.zalo_chat_id,
    senderName: 'Tan',
    senderId: 'u1',
    rawText: 'Apt 1',
    tgTopicId: 777,
    tgCardMsgId: 100,
    createdAt: 1000,
  });
  db.saveListing({
    id: 'LNT-002',
    zaloChatId: chat.zalo_chat_id,
    senderName: 'Tan',
    senderId: 'u1',
    rawText: 'Apt 2',
    tgTopicId: 777,
    tgCardMsgId: 200,
    createdAt: 2000,
  });
  db.saveListing({
    id: 'LNT-003',
    zaloChatId: chat.zalo_chat_id,
    senderName: 'Tan',
    senderId: 'u1',
    rawText: 'Apt 3',
    tgTopicId: 999,
    tgCardMsgId: 150,
    createdAt: 1500,
  });

  // Note at msg_id 140 in topic 777 -> up=LNT-001 (100), dn=LNT-002 (200) (ignores topic 999!)
  assert.equal(db.findNeighborListingByTopic(777, 140, 'up').id, 'LNT-001');
  assert.equal(db.findNeighborListingByTopic(777, 140, 'dn').id, 'LNT-002');
  // Edge cases
  assert.equal(db.findNeighborListingByTopic(777, 50, 'up'), null);
  assert.equal(db.findNeighborListingByTopic(777, 250, 'dn'), null);

  db.close();
});
