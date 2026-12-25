const CYRILLIC_TO_LATIN = {
  а: 'A', б: 'B', в: 'V', г: 'G', д: 'D', е: 'E', ё: 'E', ж: 'Z',
  з: 'Z', и: 'I', й: 'Y', к: 'K', л: 'L', м: 'M', н: 'N', о: 'O',
  п: 'P', р: 'R', с: 'S', т: 'T', у: 'U', ф: 'F', х: 'H', ц: 'C',
  ч: 'C', ш: 'S', щ: 'S', ъ: '', ы: 'Y', ь: '', э: 'E', ю: 'U', я: 'Y',
};

const SIGNAL_PATTERNS = [
  // 1. Заголовок предложения
  /(?:^|[^\p{L}\p{N}_])(?:cho\s*thu[eê]|sang\s*nh[uư][oợ]ng|for\s*rent|аренда|сда[её]тся)(?=$|[^\p{L}\p{N}_])/iu,
  // 2. Цена / валюта
  /(?:^|[^\p{L}\p{N}_])(?:gi[áa]|price|cost)(?=$|[^\p{L}\p{N}_])|\d+(?:[.,]\d+)?\s*(?:tr|tri[ệe]u|vnd|₫|đ|usd)(?=$|[^\p{L}\p{N}_])|\$/iu,
  // 3. Площадь / комнаты / тип жилья
  /\d+\s*(?:m2|m²|pn|br|wc|bed|ph[òo]ng\s*ng[ủu])(?=$|[^\p{L}\p{N}_])|(?:^|[^\p{L}\p{N}_])(?:studio|duplex|penthouse|c[ăa]n\s*h[ộo]|apartment)(?=$|[^\p{L}\p{N}_])/iu,
  // 4. Условия / депозит / контракт
  /(?:^|[^\p{L}\p{N}_])(?:c[ọo]c|thanh\s*to[áa]n|h[đd]|h[ợo]p\s*[đd][ồo]ng|deposit|contract|депозит|контракт)(?=$|[^\p{L}\p{N}_])/iu,
  // 5. Коммунальные / сервисы
  /(?:^|[^\p{L}\p{N}_])(?:[đd]i[ệe]n|n[uư][ớo]c|ph[íi]\s*qu[ảa]n\s*l[ýy]|ph[íi]\s*d[ịi]ch\s*v[ụu]|wifi|kwh|d[ọo]n\s*ph[òo]ng|d[ọo]n\s*v[ệe]\s*sinh|g[ửu]i\s*xe)(?=$|[^\p{L}\p{N}_])/iu,
];

/**
 * Считает, сколько разных категорий признаков объявления о недвижимости есть в тексте (0..5).
 */
export function countRealEstateSignals(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  let count = 0;
  for (const re of SIGNAL_PATTERNS) {
    if (re.test(trimmed)) count++;
  }
  return count;
}

/**
 * Проверяет, похож ли текст на полноценное описание квартиры/объекта.
 */
export function isFullListingText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const signals = countRealEstateSignals(trimmed);
  return (signals >= 2 && trimmed.length >= 60) || signals >= 3;
}

export function toAsciiLetters(input) {
  let text = String(input || '')
    .replace(/🦭/g, ' ')
    .replace(/[đĐ]/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  let out = '';
  for (const ch of text) {
    const lower = ch.toLowerCase();
    if (Object.hasOwn(CYRILLIC_TO_LATIN, lower)) {
      out += CYRILLIC_TO_LATIN[lower];
    } else {
      out += ch;
    }
  }

  return out.toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Генерирует короткий уникальный код чата из 2-3 латинских букв (например "Minh Tran" -> "MT").
 */
export function generateChatCode(name, existingCodes = new Set()) {
  const clean = toAsciiLetters(name);
  const words = clean
    .split(' ')
    .map((w) => w.replace(/[^A-Z]/g, ''))
    .filter(Boolean);

  let base = 'CH';
  if (words.length >= 3) {
    base = `${words[0][0]}${words[1][0]}${words[2][0]}`;
  } else if (words.length === 2) {
    base = `${words[0][0]}${words[1][0]}`;
  } else if (words.length === 1) {
    base = words[0].slice(0, 3);
    if (base.length < 2) base = `${base}X`;
  }

  if (!existingCodes.has(base)) {
    return base;
  }

  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}${i}`;
    if (!existingCodes.has(candidate)) {
      return candidate;
    }
  }
  return `${base}${Date.now().toString(36).slice(-3).toUpperCase()}`;
}

/**
 * Лёгкий классификатор "объявление vs обычная переписка" без вызова ИИ.
 */
export function isListingBatch({ text = '', photos = [], videos = [] }) {
  const photoCount = Array.isArray(photos) ? photos.length : 0;
  const videoCount = Array.isArray(videos) ? videos.length : 0;
  const mediaCount = photoCount + videoCount;
  const trimmed = String(text || '').trim();

  if (mediaCount >= 2 || videoCount >= 1) return true;
  if (isFullListingText(trimmed)) return true;
  if (mediaCount === 1 && countRealEstateSignals(trimmed) >= 2) return true;

  return false;
}

/**
 * Извлекает код объявления формата #MT-014 или MT-014 из текста/подписи.
 */
export function extractListingIdFromText(text) {
  if (!text) return null;
  const match = String(text).match(/#?([A-Z]{2,5}\d{0,3}-\d{2,5})/i);
  return match ? match[1].toUpperCase() : null;
}

/**
 * Скользящее окно склейки сообщений от одного отправителя в одном чате.
 * Позволяет объединить: пачка фото -> описание -> пара примечаний в одно объявление.
 */
export class MessageBatcher {
  constructor({ idleMs = 45000, maxMs = 180000, onFlush }) {
    this.idleMs = idleMs;
    this.maxMs = maxMs;
    this.onFlush = onFlush;
    this.batches = new Map();
  }

  makeKey(chatId, senderId) {
    return `${chatId}::${senderId}`;
  }

  async addMessage(msg) {
    const key = this.makeKey(msg.chatId, msg.senderId || 'unknown');
    const now = msg.timestamp || Date.now();
    const text = String(msg.text || '').trim();
    const incomingFull = isFullListingText(text);
    const incomingPhotos = Array.isArray(msg.photos) ? msg.photos.length : 0;
    const incomingVideos = Array.isArray(msg.videos) ? msg.videos.length : 0;

    let batch = this.batches.get(key);
    if (batch) {
      const hasBatchMedia = batch.photos.length > 0 || batch.videos.length > 0;
      const shouldSplitTwoListings = batch.hasFullListingText && incomingFull;
      const shouldSplitNewAlbum =
        batch.hasFullListingText && hasBatchMedia && (incomingPhotos >= 2 || incomingVideos >= 1);
      const shouldSplitChatBeforeListing =
        !batch.hasFullListingText && !hasBatchMedia && batch.texts.length > 0 && incomingFull;
      const shouldSplitBanterAfterListing =
        batch.hasFullListingText &&
        !incomingFull &&
        incomingPhotos === 0 &&
        incomingVideos === 0 &&
        countRealEstateSignals(text) === 0 &&
        (Boolean(msg.replyToMsgId) || /[🤣😂😄😁]|haha|hhaha/i.test(text));

      if (
        shouldSplitTwoListings ||
        shouldSplitNewAlbum ||
        shouldSplitChatBeforeListing ||
        shouldSplitBanterAfterListing
      ) {
        await this.flushKey(key);
        batch = undefined;
      }
    }

    if (!batch) {
      batch = {
        key,
        chatId: msg.chatId,
        chatName: msg.chatName,
        isGroup: Boolean(msg.isGroup),
        senderId: msg.senderId || 'unknown',
        senderName: msg.senderName || msg.chatName,
        firstAt: now,
        lastAt: now,
        texts: [],
        photos: [],
        videos: [],
        zaloMsgIds: [],
        replyToMsgId: null,
        hasFullListingText: false,
        idleTimer: null,
        maxTimer: null,
      };
      this.batches.set(key, batch);

      batch.maxTimer = setTimeout(() => {
        this.flushKey(key).catch((err) => {
          console.error('[Batcher] Ошибка отправки пачки:', err?.message || err);
        });
      }, this.maxMs);
    }

    batch.lastAt = now;
    if (msg.chatName) batch.chatName = msg.chatName;
    if (msg.senderName) batch.senderName = msg.senderName;
    if (msg.zaloMsgId && !batch.zaloMsgIds.includes(msg.zaloMsgId)) {
      batch.zaloMsgIds.push(msg.zaloMsgId);
    }
    if (msg.replyToMsgId && !batch.replyToMsgId) {
      batch.replyToMsgId = msg.replyToMsgId;
    }

    if (text) {
      batch.texts.push(text);
    }
    if (incomingFull) {
      batch.hasFullListingText = true;
    }

    if (incomingPhotos > 0) {
      batch.photos.push(...msg.photos);
    }

    if (incomingVideos > 0) {
      batch.videos.push(...msg.videos);
    }

    if (batch.idleTimer) {
      clearTimeout(batch.idleTimer);
    }
    batch.idleTimer = setTimeout(() => {
      this.flushKey(key).catch((err) => {
        console.error('[Batcher] Ошибка отправки пачки:', err?.message || err);
      });
    }, this.idleMs);
  }

  async flushKey(key) {
    const batch = this.batches.get(key);
    if (!batch) return null;

    if (batch.idleTimer) clearTimeout(batch.idleTimer);
    if (batch.maxTimer) clearTimeout(batch.maxTimer);
    this.batches.delete(key);

    const finalized = {
      chatId: batch.chatId,
      chatName: batch.chatName,
      isGroup: batch.isGroup,
      senderId: batch.senderId,
      senderName: batch.senderName,
      firstAt: batch.firstAt,
      lastAt: batch.lastAt,
      text: batch.texts.join('\n').trim(),
      photos: batch.photos,
      videos: batch.videos,
      zaloMsgIds: batch.zaloMsgIds,
      replyToMsgId: batch.replyToMsgId,
    };

    if (typeof this.onFlush === 'function') {
      await this.onFlush(finalized);
    }
    return finalized;
  }

  async flushAll() {
    const keys = [...this.batches.keys()];
    for (const key of keys) {
      await this.flushKey(key);
    }
  }
}
