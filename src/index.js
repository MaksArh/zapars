import { loadConfig, validateConfig } from './config.js';
import { RealtorDB } from './db.js';
import { isListingBatch, MessageBatcher } from './classifier.js';
import { RealtorTelegramBot } from './telegram-bot.js';
import { ZaloWatcher } from './zalo-watcher.js';

async function main() {
  const config = loadConfig();
  const errors = validateConfig(config);
  if (errors.length > 0) {
    console.error('=== Ошибка конфигурации (.env) ===');
    for (const err of errors) {
      console.error(' •', err);
    }
    process.exit(1);
  }

  console.log('=== Zalo -> Telegram-форум помощник запускается ===');
  console.log(`Метка чатов: ${config.markerEmoji} | Город: ${config.defaultCity}`);
  console.log(`База SQLite: ${config.dbPath}`);
  console.log(`Склейка пачек: тишина ${config.batchIdleSec}с / макс ${config.batchMaxSec}с`);
  console.log(
    `Импорт старых при подключении чата: ${
      config.importHistoryOnFirstSeen ? `ВКЛ (до ${config.historyLimit})` : 'ВЫКЛ (только новые)'
    }`
  );

  const db = new RealtorDB(config.dbPath);
  let watcher = null;

  const tgBot = new RealtorTelegramBot({
    config,
    db,
    getWatcherStatus: () => (watcher ? watcher.getStatus() : { state: 'starting', markedChats: 0 }),
    getVisibleConversations: () => (watcher ? watcher.getVisibleConversations() : []),
    onTrackedChatsChanged: () => {
      if (watcher) watcher.triggerPollSoon();
    },
    onRefreshQr: async () => (watcher ? watcher.forceRefreshQr() : { ok: false, reason: 'Парсер не готов.' }),
  });

  const batcher = new MessageBatcher({
    idleMs: config.batchIdleSec * 1000,
    maxMs: config.batchMaxSec * 1000,
    onFlush: async (batch) => {
      try {
        const chatRecord = db.getOrCreateChat({
          zaloChatId: batch.chatId,
          name: batch.chatName,
          isGroup: batch.isGroup,
        });

        if (isListingBatch({ text: batch.text, photos: batch.photos, videos: batch.videos })) {
          const listing = await tgBot.publishListingBatch(chatRecord, batch);
          console.log(
            `[Объявление] #${listing.id} | ${chatRecord.name} | фото: ${batch.photos.length}, видео: ${batch.videos?.length || 0} | автор: ${batch.senderName}`
          );
        } else {
          await tgBot.publishNoteMessage(chatRecord, batch);
          console.log(`[Заметка] ${chatRecord.name} | автор: ${batch.senderName}`);
        }
      } catch (err) {
        console.error('[Pipeline] Ошибка публикации пачки в Telegram:', err?.message || err);
      } finally {
        if (watcher) {
          watcher.releaseInFlightMessages(batch.zaloMsgIds);
        }
      }
    },
  });

  watcher = new ZaloWatcher({
    config,
    db,
    onChatDiscovered: async (conv) => {
      const chatRecord = db.getOrCreateChat({
        zaloChatId: conv.chatId,
        name: conv.title,
        isGroup: conv.isGroup,
      });
      await tgBot.ensureTopicForChat(chatRecord);
      console.log(`[Zalo] Чат "${chatRecord.name}" добавлен, тема форума готова.`);
    },
    onMessage: async (msg) => {
      await batcher.addMessage(msg);
    },
    onQrCode: async (pngBuffer) => {
      await tgBot.sendQrCode(pngBuffer);
    },
    onLoginSuccess: async () => {
      await tgBot.clearQrCode();
    },
    onFlushRequested: async () => {
      await batcher.flushAll();
    },
  });

  tgBot.start();
  await watcher.start();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Shutdown] Получен ${signal}, сохраняю активные пачки и закрываю ресурсы...`);
    try {
      await batcher.flushAll();
      await watcher.stop();
      await tgBot.stop();
      db.close();
    } catch (err) {
      console.error('[Shutdown] Ошибка:', err?.message || err);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Fatal]', err);
  process.exit(1);
});
