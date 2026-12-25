import { Bot, InlineKeyboard, InputFile } from 'grammy';
import { extractListingIdFromText } from './classifier.js';
import { extractLocationCandidate, buildSafeLocation } from './geocoder.js';
import { translateListing } from './translator.js';

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatTimestamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function truncateText(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

const THROTTLED_METHODS = new Set([
  'sendMessage',
  'sendPhoto',
  'sendVideo',
  'sendMediaGroup',
  'createForumTopic',
  'editMessageText',
  'editMessageCaption',
  'editMessageMedia',
  'deleteMessage',
]);

/**
 * grammY API transformer: сериализует исходящие записи в Telegram-форум,
 * выдерживает безопасную паузу (учитывая размер альбома) и автоматически
 * повторяет запросы при 429 Too Many Requests с учётом retry_after.
 */
export function createTelegramRateLimitTransformer({
  minGapMs = 1100,
  mediaGroupExtraMs = 2500,
  maxRetries = 6,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  log = console.warn,
} = {}) {
  let queue = Promise.resolve();
  let nextAllowedAt = 0;

  return (prev, method, payload, signal) => {
    if (!THROTTLED_METHODS.has(method)) {
      return prev(method, payload, signal);
    }

    const run = async () => {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const waitMs = nextAllowedAt - now();
        if (waitMs > 0) {
          await sleep(waitMs);
        }

        const res = await prev(method, payload, signal);
        if (res && res.ok === false && res.error_code === 429 && attempt < maxRetries) {
          const retryAfterSec = Number(res.parameters?.retry_after) || 5;
          const cooldownMs = (retryAfterSec + 1) * 1000;
          nextAllowedAt = Math.max(nextAllowedAt, now() + cooldownMs);
          log(
            `[Telegram] Лимит частоты (429) на ${method} — жду ${retryAfterSec + 1} сек и повторяю автоматически (${attempt + 1}/${maxRetries})...`
          );
          continue;
        }

        const extra =
          method === 'sendMediaGroup' && Array.isArray(payload?.media)
            ? Math.min(payload.media.length * 450, mediaGroupExtraMs)
            : 0;
        nextAllowedAt = now() + minGapMs + extra;
        return res;
      }
    };

    const task = queue.then(run);
    queue = task.then(
      () => {},
      () => {}
    );
    return task;
  };
}

export class RealtorTelegramBot {
  constructor({ config, db, getWatcherStatus, getVisibleConversations, onTrackedChatsChanged, onRefreshQr }) {
    this.config = config;
    this.db = db;
    this.getWatcherStatus = getWatcherStatus || (() => ({ state: 'unknown' }));
    this.getVisibleConversations = getVisibleConversations || (() => []);
    this.onTrackedChatsChanged = onTrackedChatsChanged || (() => {});
    this.onRefreshQr = onRefreshQr || null;
    this.bot = new Bot(config.telegramBotToken);
    this.bot.api.config.use(createTelegramRateLimitTransformer());
    this.forumChatId = Number(config.telegramForumChatId);
    this.internalChatId = String(config.telegramForumChatId).replace(/^-100/, '');
    this.started = false;
    this.activeQrMsgId = null;
    this.pendingTranslations = new Map();
    this.chatPickerList = [];

    this.registerHandlers();
  }

  isUserAllowed(userId) {
    if (!this.config.telegramAllowedUserIds || this.config.telegramAllowedUserIds.length === 0) {
      return true;
    }
    return this.config.telegramAllowedUserIds.includes(userId);
  }

  buildForumMessageLink(topicId, msgId) {
    if (!msgId) return null;
    if (topicId) {
      return `https://t.me/c/${this.internalChatId}/${topicId}/${msgId}`;
    }
    return `https://t.me/c/${this.internalChatId}/${msgId}`;
  }

  buildListingKeyboard(listing) {
    return new InlineKeyboard().text('📋 Пост для клиента', `cl:${listing.id}`);
  }

  buildOriginalBody(listing) {
    const parts = [];
    if (listing.raw_text) parts.push(listing.raw_text.trim());
    if (listing.notes) parts.push(listing.notes.trim());
    return parts.join('\n\n').trim();
  }

  buildClientPostText(listing) {
    const translated = (listing.translated_client || listing.translated_internal || '').trim();
    const body = translated || this.buildOriginalBody(listing);
    const footerParts = [];
    if (listing.location_maps_url) {
      footerParts.push(
        `📍 <a href="${escapeHtml(listing.location_maps_url)}">${escapeHtml(
          listing.location_query || 'Локация на Google Maps'
        )}</a>`
      );
    }
    footerParts.push(`<code>#${escapeHtml(listing.id)}</code>`);
    return [body ? escapeHtml(body) : '', footerParts.join('\n')].filter(Boolean).join('\n\n');
  }

  formatControlCard(listing, _duplicates = [], photoCount = 0, videoCount = 0) {
    const lines = [];
    lines.push(`🏷 <b>#${escapeHtml(listing.id)}</b> · 👤 ${escapeHtml(listing.sender_name)}`);
    lines.push(`🕒 ${formatTimestamp(listing.created_at)}`);

    if (listing.raw_text) {
      lines.push('');
      lines.push(escapeHtml(truncateText(listing.raw_text, 2400)));
    }

    if (listing.notes) {
      lines.push('');
      lines.push('📎 <b>Примечания:</b>');
      lines.push(escapeHtml(truncateText(listing.notes, 700)));
    }

    if (listing.location_maps_url) {
      const label = listing.location_query
        ? `Открыть на карте (${escapeHtml(listing.location_query)})`
        : 'Открыть на Google Maps';
      lines.push('');
      lines.push(`📍 <a href="${escapeHtml(listing.location_maps_url)}">${label}</a>`);
    }

    return truncateText(lines.join('\n'), 4000);
  }

  formatActionBar(listing, _duplicates = [], includeMapLink = false) {
    const parts = [`🏷 <b>#${escapeHtml(listing.id)}</b>`, escapeHtml(listing.sender_name), formatTimestamp(listing.created_at)];
    const lines = [parts.join(' · ')];
    if (listing.notes) {
      lines.push('');
      lines.push(`📎 ${escapeHtml(truncateText(listing.notes, 700))}`);
    }
    if (includeMapLink && listing.location_maps_url) {
      lines.push(
        `📍 <a href="${escapeHtml(listing.location_maps_url)}">${escapeHtml(
          listing.location_query || 'Google Maps'
        )}</a>`
      );
    }
    return truncateText(lines.join('\n'), 4000);
  }

  async ensureTopicForChat(chatRecord) {
    if (chatRecord.tg_topic_id) {
      return chatRecord.tg_topic_id;
    }

    const emoji = this.config.markerEmoji || '🦭';
    const rawName = chatRecord.name || chatRecord.zalo_chat_id;
    const cleanName = rawName.includes(emoji) ? rawName : `${emoji} ${rawName}`;
    const topicTitle = truncateText(cleanName, 120);

    const topic = await this.bot.api.createForumTopic(this.forumChatId, topicTitle);
    this.db.setChatTopicId(chatRecord.zalo_chat_id, topic.message_thread_id);
    return topic.message_thread_id;
  }

  async withTopicRetry(chatRecord, actionFn) {
    let topicId = await this.ensureTopicForChat(chatRecord);
    try {
      return await actionFn(topicId);
    } catch (err) {
      const desc = String(err?.description || err?.message || '');
      if (/TOPIC_DELETED|TOPIC_ID_INVALID|message thread not found/i.test(desc)) {
        this.db.setChatTopicId(chatRecord.zalo_chat_id, null);
        chatRecord.tg_topic_id = null;
        topicId = await this.ensureTopicForChat(chatRecord);
        return await actionFn(topicId);
      }
      throw err;
    }
  }

  async sendQrCode(pngBuffer) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const caption =
      '📲 <b>Отсканируйте QR-код в приложении Zalo</b>\n' +
      '(Телефон → Zalo → иконка QR сверху справа).\n' +
      `🕒 Обновлено: <code>${timeStr}</code>\n` +
      'Если код протух — нажмите кнопку <b>«🔄 Обновить QR»</b> ниже.\n' +
      'После входа это сообщение удалится автоматически, и парсер начнёт следить за чатами с ' +
      escapeHtml(this.config.markerEmoji);
    const qrKeyboard = new InlineKeyboard().text('🔄 Обновить QR', 'qr:refresh');

    try {
      if (this.activeQrMsgId) {
        try {
          await this.bot.api.editMessageMedia(
            this.forumChatId,
            this.activeQrMsgId,
            {
              type: 'photo',
              media: new InputFile(pngBuffer, 'zalo-qr.png'),
              caption,
              parse_mode: 'HTML',
            },
            { reply_markup: qrKeyboard }
          );
          return;
        } catch (editErr) {
          const desc = String(editErr?.description || editErr?.message || '');
          if (/message is not modified/i.test(desc)) {
            return;
          }
          // Если старое сообщение удалено или недоступно — отправим новое
          this.activeQrMsgId = null;
        }
      }

      const msg = await this.bot.api.sendPhoto(
        this.forumChatId,
        new InputFile(pngBuffer, 'zalo-qr.png'),
        {
          caption,
          parse_mode: 'HTML',
          reply_markup: qrKeyboard,
        }
      );
      this.activeQrMsgId = msg.message_id;
    } catch (err) {
      console.error('[Telegram] Не удалось отправить QR:', err?.message || err);
    }
  }

  async clearQrCode() {
    if (this.activeQrMsgId) {
      try {
        await this.bot.api.deleteMessage(this.forumChatId, this.activeQrMsgId);
      } catch {
        // Игнорируем, если сообщение уже удалено
      }
      this.activeQrMsgId = null;
    }

    try {
      await this.bot.api.sendMessage(
        this.forumChatId,
        `🟢 <b>Zalo подключён!</b> Отслеживаю чаты с ${escapeHtml(this.config.markerEmoji)}`,
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      console.error('[Telegram] Не удалось отправить уведомление о входе в Zalo:', err?.message || err);
    }
  }

  async publishListingBatch(chatRecord, batch) {
    // Сначала убеждаемся, что тема в форуме существует/создаётся — чтобы при ошибке прав
    // в SQLite не оставались «фантомные» объявления без сообщений в Telegram.
    await this.ensureTopicForChat(chatRecord);

    const listingId = this.db.allocateListingId(chatRecord.zalo_chat_id);
    const createdAt = batch.firstAt || Date.now();

    // 1. Собираем медиа-буферы в RAM (без хэширования и без поиска дублей фото)
    const photoItems = [];
    for (const photo of batch.photos || []) {
      const buffer = Buffer.isBuffer(photo) ? photo : photo?.buffer;
      if (!buffer || buffer.length === 0) continue;
      photoItems.push({ buffer });
    }

    const videoItems = [];
    for (const video of batch.videos || []) {
      const buffer = Buffer.isBuffer(video) ? video : video?.buffer;
      if (!buffer || buffer.length === 0) continue;
      videoItems.push({ buffer });
    }

    // Объединяем фото и видео в единый список медиа (лимит альбома Telegram — 10 шт.)
    const mediaItems = [
      ...photoItems.map((p) => ({ type: 'photo', buffer: p.buffer, dhash: '', sha256: null })),
      ...videoItems.map((v) => ({ type: 'video', buffer: v.buffer, dhash: '', sha256: null })),
    ];

    // 2. Сохраняем запись объявления в SQLite (сами файлы хранятся только в Telegram!)
    let listing = this.db.saveListing({
      id: listingId,
      zaloChatId: chatRecord.zalo_chat_id,
      senderName: batch.senderName || chatRecord.name,
      senderId: batch.senderId || 'unknown',
      rawText: batch.text || '',
      createdAt,
    });

    // Сразу вычисляем безопасную геоссылку, но только если найден конкретный адрес/район/ЖК (не голый город)
    if (listing.raw_text) {
      try {
        const candidate = extractLocationCandidate(listing.raw_text, this.config.defaultCity);
        const defaultCityLower = String(this.config.defaultCity || '').trim().toLowerCase();
        if (candidate && candidate.trim().toLowerCase() !== defaultCityLower) {
          const geo = buildSafeLocation(candidate, this.config.defaultCity);
          listing = this.db.saveLocation(listing.id, {
            query: geo.query,
            lat: geo.lat,
            lon: geo.lon,
            mapsUrl: geo.mapsUrl,
          });
        }
      } catch (err) {
        console.warn('[Geocoder] Не удалось определить локацию при публикации:', err?.message || err);
      }
    }

    const fullCardText = this.formatControlCard(
      listing,
      [],
      photoItems.length,
      videoItems.length
    );
    const fitsInCaption = fullCardText.length <= 1020;

    // 3. Отправляем ОДНИМ постом (текст прямо в подписи к фото/видео/альбому, когда помещается в 1024 симв.)
    const sent = await this.withTopicRetry(chatRecord, async (topicId) => {
      const albumMsgIds = [];
      const savedMediaMeta = [];

      if (mediaItems.length === 1 && fitsInCaption) {
        const item = mediaItems[0];
        const msg =
          item.type === 'video'
            ? await this.bot.api.sendVideo(
                this.forumChatId,
                new InputFile(item.buffer, `${listingId}-1.mp4`),
                {
                  message_thread_id: topicId,
                  caption: fullCardText,
                  parse_mode: 'HTML',
                  supports_streaming: true,
                  reply_markup: this.buildListingKeyboard(listing),
                }
              )
            : await this.bot.api.sendPhoto(
                this.forumChatId,
                new InputFile(item.buffer, `${listingId}-1.jpg`),
                {
                  message_thread_id: topicId,
                  caption: fullCardText,
                  parse_mode: 'HTML',
                  reply_markup: this.buildListingKeyboard(listing),
                }
              );

        albumMsgIds.push(msg.message_id);
        const fileObj =
          item.type === 'video'
            ? msg.video
            : msg.photo?.[msg.photo.length - 1];
        savedMediaMeta.push({
          mediaType: item.type,
          tgFileId: fileObj?.file_id || null,
          tgMsgId: msg.message_id,
          dhash: item.dhash,
          sha256: item.sha256,
        });

        return { topicId, albumMsgIds, savedMediaMeta, cardMsgId: msg.message_id };
      }

      if (mediaItems.length >= 1) {
        const chunks = chunkArray(mediaItems, 10);
        let mediaIdx = 0;
        for (const chunk of chunks) {
          const media = chunk.map((item, idx) => {
            const isFirst = mediaIdx === 0 && idx === 0;
            const filename =
              item.type === 'video'
                ? `${listingId}-${mediaIdx + idx + 1}.mp4`
                : `${listingId}-${mediaIdx + idx + 1}.jpg`;
            return {
              type: item.type,
              media: new InputFile(item.buffer, filename),
              ...(item.type === 'video' ? { supports_streaming: true } : {}),
              ...(isFirst && fitsInCaption
                ? { caption: fullCardText, parse_mode: 'HTML' }
                : {}),
            };
          });
          const msgs = await this.bot.api.sendMediaGroup(this.forumChatId, media, {
            message_thread_id: topicId,
          });
          msgs.forEach((msg, idx) => {
            const item = chunk[idx];
            albumMsgIds.push(msg.message_id);
            const fileObj =
              item.type === 'video'
                ? msg.video
                : msg.photo?.[msg.photo.length - 1];
            savedMediaMeta.push({
              mediaType: item.type,
              tgFileId: fileObj?.file_id || null,
              tgMsgId: msg.message_id,
              dhash: item.dhash,
              sha256: item.sha256,
            });
          });
          mediaIdx += chunk.length;
        }

        // Telegram Bot API не позволяет прикрепить inline-кнопки напрямую к sendMediaGroup,
        // поэтому если текст поместился в подпись альбома — ниже ставим компактную 1-строчную панель кнопок.
        const cardMsg = await this.bot.api.sendMessage(
          this.forumChatId,
          fitsInCaption ? this.formatActionBar(listing, []) : fullCardText,
          {
            message_thread_id: topicId,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            reply_parameters: { message_id: albumMsgIds[0] },
            reply_markup: this.buildListingKeyboard(listing),
          }
        );
        return { topicId, albumMsgIds, savedMediaMeta, cardMsgId: cardMsg.message_id };
      }

      const cardMsg = await this.bot.api.sendMessage(this.forumChatId, fullCardText, {
        message_thread_id: topicId,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: this.buildListingKeyboard(listing),
      });

      return { topicId, albumMsgIds, savedMediaMeta, cardMsgId: cardMsg.message_id };
    });

    // 4. Фиксируем tg_file_id и dHash в SQLite (RAM-буферы освобождаются после выхода из функции)
    this.db.updateListingTelegramIds(listingId, {
      tgTopicId: sent.topicId,
      tgCardMsgId: sent.cardMsgId,
      tgAlbumMsgIds: sent.albumMsgIds,
    });
    for (const meta of sent.savedMediaMeta) {
      this.db.addPhotoHash({
        listingId,
        mediaType: meta.mediaType,
        tgFileId: meta.tgFileId,
        tgMsgId: meta.tgMsgId,
        dhash: meta.dhash,
        sha256: meta.sha256,
        createdAt,
      });
    }
    for (const msgId of batch.zaloMsgIds || []) {
      this.db.markMessageProcessed(msgId, chatRecord.zalo_chat_id, listingId);
    }

    const savedListing = this.db.getListingById(listingId);
    // Запускаем перевод на русский в фоне (без блокировки публикации), чтобы кнопка «Пост для клиента»
    // отдавала готовый переведённый пост мгновенно.
    this.triggerBackgroundTranslation(savedListing);
    return savedListing;
  }

  async publishNoteMessage(chatRecord, batch) {
    // Если это ответ в Zalo на уже сохранённое объявление — сразу прикрепляем как примечание
    if (batch.replyToMsgId && batch.text) {
      const targetListingId = this.db.findListingIdByZaloMsgId(batch.replyToMsgId);
      if (targetListingId) {
        const updated = this.db.appendNoteToListing(targetListingId, batch.text);
        if (updated) {
          await this.refreshControlCard(updated);
          this.triggerBackgroundTranslation(updated, { force: true });
          for (const msgId of batch.zaloMsgIds || []) {
            this.db.markMessageProcessed(msgId, chatRecord.zalo_chat_id, targetListingId);
          }
          return;
        }
      }
    }

    const kb = new InlineKeyboard()
      .text('⬆️ К верхнему', 'att:up')
      .text('⬇️ К нижнему', 'att:dn');

    const textLines = [
      `💬 <b>${escapeHtml(batch.senderName || chatRecord.name)}</b> · ${formatTimestamp(batch.firstAt || Date.now())}`,
    ];
    if (batch.text) {
      textLines.push(escapeHtml(truncateText(batch.text, 3500)));
    }

    await this.withTopicRetry(chatRecord, async (topicId) => {
      if (batch.photos?.length === 1) {
        await this.bot.api.sendPhoto(
          this.forumChatId,
          new InputFile(batch.photos[0].buffer, 'note.jpg'),
          {
            message_thread_id: topicId,
            caption: truncateText(textLines.join('\n'), 1000),
            parse_mode: 'HTML',
            reply_markup: kb,
          }
        );
      } else {
        await this.bot.api.sendMessage(this.forumChatId, textLines.join('\n'), {
          message_thread_id: topicId,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          reply_markup: kb,
        });
      }
    });

    for (const msgId of batch.zaloMsgIds || []) {
      this.db.markMessageProcessed(msgId, chatRecord.zalo_chat_id, null);
    }
  }

  async refreshControlCard(listing) {
    if (!listing?.tg_card_msg_id) return;
    const mediaRows = this.db.getListingPhotos(listing.id);
    const photoCount = mediaRows.filter((r) => (r.media_type || 'photo') === 'photo').length;
    const videoCount = mediaRows.filter((r) => r.media_type === 'video').length;
    const isSingleMediaCard =
      Array.isArray(listing.tg_album_msg_ids) &&
      listing.tg_album_msg_ids.includes(listing.tg_card_msg_id);
    const fullText = this.formatControlCard(listing, [], photoCount, videoCount);

    try {
      if (isSingleMediaCard) {
        await this.bot.api.editMessageCaption(this.forumChatId, listing.tg_card_msg_id, {
          caption: truncateText(fullText, 1020),
          parse_mode: 'HTML',
          reply_markup: this.buildListingKeyboard(listing),
        });
      } else {
        const useActionBar = mediaRows.length >= 1 && fullText.length <= 1020;
        await this.bot.api.editMessageText(
          this.forumChatId,
          listing.tg_card_msg_id,
          useActionBar ? this.formatActionBar(listing, [], false) : fullText,
          {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            reply_markup: this.buildListingKeyboard(listing),
          }
        );
      }
    } catch (err) {
      const desc = String(err?.description || err?.message || '');
      if (!/message is not modified/i.test(desc)) {
        console.warn('[Telegram] Не удалось обновить карточку:', desc);
      }
    }
  }

  triggerBackgroundTranslation(listing, options = {}) {
    if (!listing?.id || (!listing.raw_text && !listing.notes)) return;
    if (!options.force && listing.translated_client) return;
    if (this.pendingTranslations.has(listing.id)) return;

    const task = (async () => {
      try {
        const result = await translateListing({
          rawText: listing.raw_text,
          notes: listing.notes,
          defaultCity: this.config.defaultCity,
          config: this.config,
        });
        this.db.saveTranslation(listing.id, {
          internalText: result.internalText,
          clientText: result.clientText,
          locationQuery: result.locationQuery,
        });
        console.log(`[Перевод] #${listing.id} готов в фоне (${result.engine}).`);
      } catch (err) {
        console.warn(`[Перевод] Не удалось перевести #${listing.id}:`, err?.message || err);
      } finally {
        this.pendingTranslations.delete(listing.id);
      }
    })();

    this.pendingTranslations.set(listing.id, task);
  }

  async ensureTranslated(listing) {
    if (listing.translated_client || listing.translated_internal) {
      return listing;
    }
    if (this.pendingTranslations.has(listing.id)) {
      await this.pendingTranslations.get(listing.id);
      return this.db.getListingById(listing.id) || listing;
    }
    try {
      const result = await translateListing({
        rawText: listing.raw_text,
        notes: listing.notes,
        defaultCity: this.config.defaultCity,
        config: this.config,
      });
      const updated = this.db.saveTranslation(listing.id, {
        internalText: result.internalText,
        clientText: result.clientText,
        locationQuery: result.locationQuery,
      });
      console.log(`[Перевод] #${listing.id} готов (${result.engine}).`);
      return updated || listing;
    } catch (err) {
      console.warn(`[Перевод] Fallback на оригинал для #${listing.id}:`, err?.message || err);
      return listing;
    }
  }

  async ensureGeolocated(listing) {
    if (listing.location_maps_url) {
      return listing;
    }
    const candidate =
      listing.location_query ||
      extractLocationCandidate(`${listing.raw_text}\n${listing.notes}`, this.config.defaultCity);
    const defaultCityLower = String(this.config.defaultCity || '').trim().toLowerCase();
    if (!candidate || candidate.trim().toLowerCase() === defaultCityLower) {
      return listing;
    }
    const geo = buildSafeLocation(candidate, this.config.defaultCity);
    const updated = this.db.saveLocation(listing.id, {
      query: geo.query,
      lat: geo.lat,
      lon: geo.lon,
      mapsUrl: geo.mapsUrl,
    });
    await this.refreshControlCard(updated);
    return updated;
  }

  async downloadPhotoBufferByFileId(fileId) {
    const file = await this.bot.api.getFile(fileId);
    if (!file?.file_path) return null;
    const url = `https://api.telegram.org/file/bot${this.config.telegramBotToken}/${file.file_path}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  }

  async sendLookupReply(ctx, listing) {
    const link = this.buildForumMessageLink(listing.tg_topic_id, listing.tg_card_msg_id);
    const photos = this.db.getListingPhotos(listing.id);
    const lines = [
      `🔎 <b>Найдено: #${escapeHtml(listing.id)}</b>`,
      `👤 <b>Риэлтор:</b> ${escapeHtml(listing.sender_name)}`,
      `💬 <b>Чат Zalo:</b> ${escapeHtml(listing.chat_name || listing.sender_name)}`,
      `🕒 <b>Дата:</b> ${formatTimestamp(listing.created_at)}`,
      `🖼 <b>Фото:</b> ${photos.length} шт.`,
    ];
    if (link) {
      lines.push(`🔗 <a href="${link}">Перейти к оригиналу в форуме</a>`);
    }
    if (listing.location_maps_url) {
      lines.push(`📍 <a href="${escapeHtml(listing.location_maps_url)}">Google Maps</a>`);
    }
    if (listing.raw_text) {
      lines.push('');
      lines.push('<b>Оригинал:</b>');
      lines.push(escapeHtml(truncateText(listing.raw_text, 1200)));
    }
    if (listing.notes) {
      lines.push('');
      lines.push('<b>Примечания:</b>');
      lines.push(escapeHtml(truncateText(listing.notes, 500)));
    }
    if (listing.translated_internal) {
      lines.push('');
      lines.push('<b>Перевод:</b>');
      lines.push(escapeHtml(truncateText(listing.translated_internal, 900)));
    }

    await ctx.reply(truncateText(lines.join('\n'), 4000), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  }

  buildChatsPickerView() {
    const visible = (this.getVisibleConversations() || []).filter(
      (c) => c && c.title && c.title.toLowerCase() !== 'zalo'
    );
    const trackedRules = this.db.listTrackedChats();
    const trackedLower = trackedRules.map((p) => p.toLowerCase());
    const marker = this.config.markerEmoji || '🦭';

    const pickerItems = visible.slice(0, 20);
    this.chatPickerList = pickerItems;

    const lines = [
      '<b>💬 Чаты и группы Zalo</b>',
      '',
      `Парсер отслеживает чаты со смайликом ${escapeHtml(marker)} в имени <b>или</b> добавленные вручную ниже.`,
    ];

    if (trackedRules.length > 0) {
      lines.push('');
      lines.push('<b>Добавлены вручную:</b>');
      for (const rule of trackedRules) {
        lines.push(`• ${escapeHtml(rule)}`);
      }
    }

    lines.push('');
    if (pickerItems.length > 0) {
      lines.push('Нажмите на любой чат или группу, чтобы <b>включить / выключить</b> парсинг:');
    } else {
      lines.push(
        'Список видимых чатов Zalo пока пуст (подождите 5–10 сек после входа в Zalo и нажмите «Обновить список» или используйте <code>/track Название группы</code>).'
      );
    }

    const kb = new InlineKeyboard();
    pickerItems.forEach((item, idx) => {
      const isManual = trackedLower.some((p) => item.title.toLowerCase().includes(p));
      const isTracked = Boolean(item.hasMarker) || isManual;
      const statusIcon = isTracked ? '✅' : '➕';
      const typeIcon = item.isGroup ? '👥' : '👤';
      kb.text(truncateText(`${statusIcon} ${typeIcon} ${item.title}`, 48), `trk:t:${idx}`).row();
    });
    kb.text('🔄 Обновить список', 'trk:refresh');

    return { text: lines.join('\n'), reply_markup: kb };
  }

  registerHandlers() {
    this.bot.use(async (ctx, next) => {
      if (ctx.from && !this.isUserAllowed(ctx.from.id)) {
        if (ctx.callbackQuery) {
          await ctx.answerCallbackQuery({ text: 'Нет доступа.', show_alert: true });
        }
        return;
      }
      await next();
    });

    this.bot.command(['start', 'help'], async (ctx) => {
      const msg = [
        '<b>🏠 Zalo → Telegram-форум помощник</b>',
        '',
        `• Пометьте в Zalo нужные контакты/группы смайликом ${escapeHtml(this.config.markerEmoji)} (в имени контакта или в ярлыке Phân loại).`,
        '• Новые квартиры (фото, видео и текст) автоматически попадают в свою тему форума с кодом <code>#XX-001</code>.',
        '• К отдельным заметкам можно прикрепить объявление кнопками <b>⬆️ К верхнему</b> / <b>⬇️ К нижнему</b>.',
        '• Кнопка <b>📋 Пост для клиента</b> отправляет фото/видео отдельно и чистый перевод на русский (без комиссии и контактов риэлтора) со ссылкой на Google Maps и кодом объекта.',
        '• Ссылка на Google Maps добавляется автоматически в каждый пост.',
        '• Чтобы узнать, <b>кто и когда прислал квартиру</b> — просто отправьте код (например <code>#MT-014</code>) или перешлите пост сюда.',
        '',
        'Команды:',
        '<code>/chats</code> — список чатов/групп Zalo (вкл/выкл в 1 клик)',
        '<code>/track Название группы</code> — добавить группу/чат вручную',
        '<code>/untrack Название группы</code> — убрать из отслеживания',
        '<code>/status</code> — состояние парсера и базы',
        '<code>/find #MT-014</code> — поиск объекта по коду',
      ].join('\n');
      await ctx.reply(msg, { parse_mode: 'HTML' });
    });

    this.bot.command('status', async (ctx) => {
      const stats = this.db.getStats();
      const watcher = this.getWatcherStatus();
      const lines = [
        '<b>📊 Статус системы</b>',
        `• Zalo-парсер: <b>${escapeHtml(watcher.state || 'неизвестно')}</b>`,
        watcher.markedChats != null ? `• Отслеживаемых чатов (${escapeHtml(this.config.markerEmoji)}): <b>${watcher.markedChats}</b>` : null,
        `• Чатов в базе: <b>${stats.chats}</b>`,
        `• Объявлений: <b>${stats.listings}</b>`,
        `• Медиафайлов (фото/видео) в базе: <b>${stats.photos}</b> (хранятся в Telegram)`,
      ].filter(Boolean);
      await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
    });

    this.bot.command(['chats', 'groups'], async (ctx) => {
      const view = this.buildChatsPickerView();
      await ctx.reply(view.text, {
        parse_mode: 'HTML',
        reply_markup: view.reply_markup,
      });
    });

    this.bot.command('track', async (ctx) => {
      const rawArg = String(ctx.match || '').trim();
      if (!rawArg) {
        await ctx.reply(
          'Укажите название группы или контакта Zalo, например:\n<code>/track SAMARA APARTMENT RENT</code>',
          { parse_mode: 'HTML' }
        );
        return;
      }
      const res = this.db.addTrackedChat(rawArg);
      this.onTrackedChatsChanged();
      if (res.added) {
        await ctx.reply(
          `✅ Добавлено в отслеживание: <b>${escapeHtml(res.pattern)}</b>\nПарсер подхватит чат в ближайшие секунды.`,
          { parse_mode: 'HTML' }
        );
      } else {
        await ctx.reply(
          `ℹ️ <b>${escapeHtml(res.pattern)}</b> уже есть в списке отслеживания.`,
          { parse_mode: 'HTML' }
        );
      }
    });

    this.bot.command('untrack', async (ctx) => {
      const rawArg = String(ctx.match || '').trim();
      if (!rawArg) {
        await ctx.reply(
          'Укажите название группы или контакта Zalo, например:\n<code>/untrack SAMARA APARTMENT RENT</code>',
          { parse_mode: 'HTML' }
        );
        return;
      }
      const res = this.db.removeTrackedChat(rawArg);
      this.onTrackedChatsChanged();
      if (res.removed) {
        await ctx.reply(
          `🗑 Убрано из отслеживания: <b>${escapeHtml(res.pattern)}</b>`,
          { parse_mode: 'HTML' }
        );
      } else {
        await ctx.reply(
          `Не найдено в списке ручного отслеживания: <b>${escapeHtml(rawArg)}</b>`,
          { parse_mode: 'HTML' }
        );
      }
    });

    this.bot.command('find', async (ctx) => {
      const rawArg = String(ctx.match || '').trim();
      const id = extractListingIdFromText(rawArg) || rawArg.replace(/^#/, '');
      if (!id) {
        await ctx.reply('Укажите код объекта, например: <code>/find #MT-014</code>', {
          parse_mode: 'HTML',
        });
        return;
      }
      const listing = this.db.getListingById(id);
      if (!listing) {
        await ctx.reply(`Объект <b>#${escapeHtml(id)}</b> не найден.`, { parse_mode: 'HTML' });
        return;
      }
      await this.sendLookupReply(ctx, listing);
    });

    // Поиск по коду #XX-001 или пересланному посту (в личке или в General-топике)
    this.bot.on('message', async (ctx) => {
      const text = ctx.message.text || ctx.message.caption || '';
      const isPrivate = ctx.chat?.type === 'private';
      const isGeneral = !ctx.message.message_thread_id;

      // Не спамим в обычных темах риэлторов, если это не явный код
      const explicitCode = extractListingIdFromText(text);
      if (!explicitCode) return;
      if (!isPrivate && !isGeneral && !text.trim().startsWith('#')) return;

      const listing = this.db.getListingById(explicitCode);
      if (!listing) return;
      await this.sendLookupReply(ctx, listing);
    });

    // Кнопки под карточками
    this.bot.on('callback_query:data', async (ctx) => {
      const data = ctx.callbackQuery.data || '';

      if (data === 'trk:refresh') {
        try {
          await ctx.answerCallbackQuery({ text: 'Обновляю список чатов…' });
        } catch {
          // ignore
        }
        const view = this.buildChatsPickerView();
        try {
          await ctx.editMessageText(view.text, {
            parse_mode: 'HTML',
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          const desc = String(err?.description || err?.message || '');
          if (!/message is not modified/i.test(desc)) {
            console.warn('[Telegram] Не удалось обновить список чатов:', desc);
          }
        }
        return;
      }

      if (data.startsWith('trk:t:')) {
        const idx = Number.parseInt(data.slice('trk:t:'.length), 10);
        const item = Number.isFinite(idx) ? this.chatPickerList[idx] : null;
        if (!item) {
          await ctx.answerCallbackQuery({
            text: 'Список устарел — нажмите «Обновить список».',
            show_alert: true,
          });
          return;
        }
        const trackedRules = this.db.listTrackedChats();
        const isManual = trackedRules.some((p) =>
          item.title.toLowerCase().includes(p.toLowerCase())
        );
        if (item.hasMarker && !isManual) {
          await ctx.answerCallbackQuery({
            text: `Этот чат отмечен ${this.config.markerEmoji || '🦭'} в самом Zalo. Чтобы отключить — уберите ${this.config.markerEmoji || '🦭'} в Zalo.`,
            show_alert: true,
          });
          return;
        }
        if (isManual) {
          const matchedRule = trackedRules.find((p) =>
            item.title.toLowerCase().includes(p.toLowerCase())
          );
          this.db.removeTrackedChat(matchedRule || item.title);
          this.onTrackedChatsChanged();
          await ctx.answerCallbackQuery({ text: `Отключено: ${truncateText(item.title, 40)}` });
        } else {
          this.db.addTrackedChat(item.title);
          this.onTrackedChatsChanged();
          await ctx.answerCallbackQuery({ text: `Добавлено: ${truncateText(item.title, 40)}` });
        }
        const view = this.buildChatsPickerView();
        try {
          await ctx.editMessageText(view.text, {
            parse_mode: 'HTML',
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          const desc = String(err?.description || err?.message || '');
          if (!/message is not modified/i.test(desc)) {
            console.warn('[Telegram] Не удалось обновить список чатов:', desc);
          }
        }
        return;
      }

      if (data === 'att:up' || data === 'att:dn') {
        const dir = data === 'att:up' ? 'up' : 'dn';
        const topicId = ctx.callbackQuery.message?.message_thread_id;
        const noteMsgId = ctx.callbackQuery.message?.message_id;
        const target = this.db.findNeighborListingByTopic(topicId, noteMsgId, dir);
        if (!target) {
          await ctx.answerCallbackQuery({
            text:
              dir === 'up'
                ? 'Выше в этой теме нет объявления.'
                : 'Ниже пока нет объявления — нажмите, когда оно придёт.',
          });
          return;
        }

        const msgText = ctx.callbackQuery.message?.text || ctx.callbackQuery.message?.caption || '';
        const lines = msgText.split(/\r?\n/);
        const noteBody = lines.length > 1 ? lines.slice(1).join('\n').trim() : '';
        const photos = ctx.callbackQuery.message?.photo || [];

        if (!noteBody && photos.length === 0) {
          await ctx.answerCallbackQuery({ text: 'Нечего прикреплять.', show_alert: true });
          return;
        }

        let updated = target;
        if (noteBody) {
          updated = this.db.appendNoteToListing(target.id, noteBody) || target;
        }
        if (photos.length > 0) {
          const best = photos[photos.length - 1];
          this.db.addPhotoHash({
            listingId: target.id,
            mediaType: 'photo',
            tgFileId: best.file_id,
            tgMsgId: noteMsgId,
            dhash: '',
            sha256: null,
          });
        }

        await this.refreshControlCard(updated);
        if (noteBody) {
          this.triggerBackgroundTranslation(updated, { force: true });
        }
        await ctx.answerCallbackQuery({ text: `✅ Прикреплено к #${target.id}!` });
        try {
          await ctx.editMessageReplyMarkup({ reply_markup: undefined });
        } catch {
          // Игнорируем если кнопка уже убрана
        }
        return;
      }

      if (data === 'qr:refresh') {
        try {
          await ctx.answerCallbackQuery({ text: 'Обновляю QR-код в браузере…' });
        } catch {
          // ignore
        }
        try {
          if (typeof this.onRefreshQr === 'function') {
            const res = await this.onRefreshQr();
            if (res && !res.ok && res.reason) {
              console.log(`[Telegram] Обновление QR: ${res.reason}`);
              await this.bot.api.sendMessage(
                this.forumChatId,
                `ℹ️ ${escapeHtml(res.reason)}`,
                { parse_mode: 'HTML' }
              );
            }
          }
        } catch (err) {
          console.error('[Telegram] Ошибка ручного обновления QR:', err?.message || err);
        }
        return;
      }

      const sepIdx = data.indexOf(':');
      if (sepIdx === -1) return;

      const action = data.slice(0, sepIdx);
      const listingId = data.slice(sepIdx + 1);
      const listing = this.db.getListingById(listingId);

      if (!listing) {
        await ctx.answerCallbackQuery({ text: `Объект #${listingId} не найден.`, show_alert: true });
        return;
      }

      const topicId = ctx.callbackQuery.message?.message_thread_id;
      const chatId = ctx.callbackQuery.message?.chat?.id || this.forumChatId;

      try {
        if (action === 'cl') {
          await ctx.answerCallbackQuery({ text: 'Собираю пост для клиента…' });
          let updated = await this.ensureTranslated(listing);
          updated = await this.ensureGeolocated(updated);
          const postText = this.buildClientPostText(updated);
          const mediaRows = this.db.getListingPhotos(updated.id).filter((p) => p.tg_file_id);

          // 1. Сначала отправляем фото/видео ОТДЕЛЬНО (без подписи)
          if (mediaRows.length === 1) {
            const item = mediaRows[0];
            if (item.media_type === 'video') {
              await this.bot.api.sendVideo(chatId, item.tg_file_id, {
                message_thread_id: topicId,
                supports_streaming: true,
              });
            } else {
              await this.bot.api.sendPhoto(chatId, item.tg_file_id, {
                message_thread_id: topicId,
              });
            }
          } else if (mediaRows.length > 1) {
            const chunks = chunkArray(mediaRows, 10);
            for (const chunk of chunks) {
              const media = chunk.map((m) => {
                const mType = m.media_type === 'video' ? 'video' : 'photo';
                return {
                  type: mType,
                  media: m.tg_file_id,
                  ...(mType === 'video' ? { supports_streaming: true } : {}),
                };
              });
              await this.bot.api.sendMediaGroup(chatId, media, { message_thread_id: topicId });
            }
          }

          // 2. Затем ОТДЕЛЬНЫМ сообщением — чистые условия, геометка и #ID
          if (postText) {
            await this.bot.api.sendMessage(chatId, truncateText(postText, 4000), {
              message_thread_id: topicId,
              parse_mode: 'HTML',
              link_preview_options: { is_disabled: true },
            });
          }
          return;
        }

        if (action === 'att') {
          const msgText = ctx.callbackQuery.message?.text || ctx.callbackQuery.message?.caption || '';
          const lines = msgText.split(/\r?\n/);
          const noteBody = lines.length > 1 ? lines.slice(1).join('\n').trim() : msgText.trim();
          if (!noteBody) {
            await ctx.answerCallbackQuery({ text: 'Текст примечания пуст.', show_alert: true });
            return;
          }
          const updated = this.db.appendNoteToListing(listing.id, noteBody);
          await this.refreshControlCard(updated);
          this.triggerBackgroundTranslation(updated, { force: true });
          await ctx.answerCallbackQuery({ text: `Прикреплено к #${listing.id}!` });
          try {
            await ctx.editMessageReplyMarkup({ reply_markup: undefined });
          } catch {
            // Игнорируем если кнопка уже убрана
          }
        }
      } catch (err) {
        console.error(`[Telegram] Ошибка callback ${data}:`, err?.message || err);
        try {
          await ctx.answerCallbackQuery({
            text: truncateText(`Ошибка: ${err?.message || 'неизвестная'}`, 180),
            show_alert: true,
          });
        } catch {
          // Callback мог уже истечь
        }
      }
    });

    this.bot.catch((err) => {
      console.error('[Telegram] Bot error:', err?.message || err);
    });
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.bot.start({
      drop_pending_updates: false,
      onStart: (me) => {
        console.log(`[Telegram] Бот запущен: @${me.username}`);
      },
    });
  }

  async stop() {
    if (!this.started) return;
    this.started = false;
    await this.bot.stop();
  }
}
