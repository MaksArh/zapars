import fs from 'node:fs';
import crypto from 'node:crypto';
import { chromium } from 'playwright';

/**
 * Набор селекторов Zalo Web вынесен наверх, чтобы при обновлении вёрстки Zalo
 * можно было быстро поправить их после запуска `Диагностика_Zalo.bat`.
 */
const ZALO_SELECTORS = {
  qrContainer: [
    'canvas[class*="qr"]',
    'img[alt*="QR"]',
    '.qrcode-container',
    '.qr-container',
    '[data-translate-inner="STR_QR_LOGIN_TITLE"]',
  ],
  conversationItem: [
    '.conv-item',
    '[data-id^="div_TabMsg_ThreadChatItem"]',
    '#conversationListId .msg-item',
    '.ReactVirtualized__Grid__innerScrollContainer > div',
  ],
  convTitle: [
    '.conv-item-title__name',
    '.conv-name',
    '[class*="conv-item-title"]',
    '.truncate',
  ],
  convSnippet: [
    '.conv-item-body__main',
    '.conv-message',
    '[class*="conv-item-body"]',
  ],
  convUnread: [
    '.conv-action__unread',
    '[class*="unread"]',
    '.badge-unread',
  ],
  convLabel: [
    '[class*="tag"]',
    '[class*="label"]',
    '[class*="category"]',
    '[data-id*="Label"]',
  ],
  messageBubble: [
    '[id^="bb_msg_id_"]',
    '.chat-message',
    '[data-id^="div_ReceivedMsg"]',
    '.msg-item-container',
  ],
  messageSender: [
    '.message-sender-name',
    '[class*="sender-name"]',
    '[class*="msg-sender"]',
  ],
  messageText: [
    '[data-id="div_ReceivedMsg_Text"]',
    '[data-id="div_ReceivedMsg_Link"]',
    '.text-message__container',
    '.text',
    '[data-component="message-text"]',
    '[class*="text-message"]',
  ],
};

export function parseBubbleTimestamp(msgId) {
  if (!msgId) return null;
  const match = String(msgId).match(/^bb_msg_id_(\d{13})/);
  if (!match) return null;
  const ts = Number.parseInt(match[1], 10);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Нормализует ID фотоальбома Zalo: bb_msg_id_<ts>_<groupId>_<photoId> -> bb_grp_<groupId>,
 * чтобы при догрузке фото в альбом сообщение не публиковалось повторно.
 */
export function normalizeZaloMsgId(rawId) {
  const s = String(rawId || '');
  const m = s.match(/^bb_msg_id_(\d+)_(\d+)_(\d+)$/);
  if (m) return `bb_grp_${m[2]}`;
  return s;
}

function makeFallbackMsgId(chatId, senderName, text, imageUrls) {
  const digest = crypto
    .createHash('sha1')
    .update(`${chatId}|${senderName}|${text}|${imageUrls.join(',')}`)
    .digest('hex')
    .slice(0, 16);
  return `dom_${chatId}_${digest}`;
}

export class ZaloWatcher {
  constructor({ config, db, onMessage, onQrCode, onLoginSuccess, onChatDiscovered, onFlushRequested }) {
    this.config = config;
    this.db = db;
    this.onMessage = onMessage;
    this.onQrCode = onQrCode;
    this.onLoginSuccess = onLoginSuccess;
    this.onChatDiscovered = onChatDiscovered;
    this.onFlushRequested = onFlushRequested;

    this.context = null;
    this.page = null;
    this.running = false;
    this.loopTimer = null;
    this.keepAliveTimer = null;
    this.lastQrHash = null;
    this.lastQrSentAt = 0;
    this.wasWaitingQr = false;
    this.isRefreshingQr = false;
    this.lastChatSignatures = new Map();
    this.announcedChatIds = new Set();
    this.inFlightMsgIds = new Set();
    this.lastVisibleConversations = [];
    this.isPolling = false;
    this.markedChatsCount = 0;
    this.state = 'stopped';
  }

  getVisibleConversations() {
    return this.lastVisibleConversations.slice();
  }

  triggerPollSoon() {
    if (!this.running || this.isPolling) return;
    this.scheduleNextPoll(500);
  }

  releaseInFlightMessages(zaloMsgIds) {
    for (const id of zaloMsgIds || []) {
      this.inFlightMsgIds.delete(id);
    }
  }

  getStatus() {
    return {
      state: this.state,
      markedChats: this.markedChatsCount,
    };
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.state = 'starting';

    fs.mkdirSync(this.config.browserProfileDir, { recursive: true });
    process.env.PLAYWRIGHT_BROWSERS_PATH = this.config.browsersPath;

    this.context = await chromium.launchPersistentContext(this.config.browserProfileDir, {
      headless: this.config.browserHeadless,
      viewport: { width: 1280, height: 820 },
      args: [
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
      ],
    });

    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();

    // Держим строго одну вкладку
    this.context.on('page', async (extraPage) => {
      try {
        if (extraPage !== this.page) await extraPage.close();
      } catch {
        // Игнорируем
      }
    });

    console.log(`[Zalo] Открываю ${this.config.zaloUrl} …`);
    await this.page.goto(this.config.zaloUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Лёгкий keep-alive внутри вкладки, чтобы Chrome/Windows не усыплял JS-таймеры
    this.keepAliveTimer = setInterval(async () => {
      if (!this.running || !this.page || this.page.isClosed()) return;
      try {
        await this.page.evaluate(() => {
          window.__zaloRealtorHeartbeat = Date.now();
        });
      } catch {
        // Игнорируем во время навигации
      }
    }, 25000);

    this.scheduleNextPoll(2500);
  }

  scheduleNextPoll(delayMs) {
    if (!this.running) return;
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = setTimeout(() => {
      this.pollOnce()
        .catch((err) => {
          console.error('[Zalo] Ошибка цикла опроса:', err?.message || err);
        })
        .finally(() => {
          if (this.running) {
            this.scheduleNextPoll(this.config.pollIntervalSec * 1000);
          }
        });
    }, delayMs);
  }

  async captureQrScreenshot() {
    for (const sel of ZALO_SELECTORS.qrContainer) {
      try {
        const loc = this.page.locator(sel).first();
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          const box = await loc.boundingBox();
          if (box && box.width >= 100 && box.height >= 100) {
            const vp = this.page.viewportSize() || { width: 1280, height: 820 };
            const pad = 48;
            const x = Math.max(0, Math.floor(box.x - pad));
            const y = Math.max(0, Math.floor(box.y - pad));
            const right = Math.min(vp.width, Math.ceil(box.x + box.width + pad));
            const bottom = Math.min(vp.height, Math.ceil(box.y + box.height + pad));
            const width = Math.max(100, right - x);
            const height = Math.max(100, bottom - y);
            return await this.page.screenshot({
              type: 'png',
              clip: { x, y, width, height },
            });
          }
        }
      } catch {
        // Пробуем следующий селектор
      }
    }
    return await this.page.screenshot({ type: 'png' });
  }

  async waitForQrElement(timeoutMs = 10000) {
    try {
      await this.page.waitForFunction(
        (qrSelectors) => {
          for (const sel of qrSelectors) {
            const el = document.querySelector(sel);
            if (el && el.getBoundingClientRect().width >= 80) return true;
          }
          return false;
        },
        ZALO_SELECTORS.qrContainer,
        { timeout: timeoutMs }
      );
    } catch {
      // Если селектор не совпал — всё равно сделаем скриншот всей страницы
    }
  }

  async checkAndSendQrIfVisible() {
    if (this.isRefreshingQr) return true;

    const isLoginUrl = this.page.url().includes('id.zalo.me');
    const hasQr = await this.page.evaluate((qrSelectors) => {
      for (const sel of qrSelectors) {
        const el = document.querySelector(sel);
        if (el && el.getBoundingClientRect().width > 80) {
          return true;
        }
      }
      return false;
    }, ZALO_SELECTORS.qrContainer);

    if (!isLoginUrl && !hasQr) return false;

    this.state = 'waiting_qr';
    this.wasWaitingQr = true;

    // Отправляем QR ОДИН раз при появлении страницы входа; не кликаем ничего в фоне,
    // чтобы случайно не сбросить/не инвалидировать активный токен QR.
    if (this.lastQrHash === null && typeof this.onQrCode === 'function') {
      try {
        await this.page.waitForTimeout(2000);
        const shot = await this.captureQrScreenshot();
        this.lastQrHash = crypto.createHash('sha1').update(shot).digest('hex');
        this.lastQrSentAt = Date.now();
        await this.onQrCode(shot);
        console.log('[Zalo] Ожидание входа по QR (отправлено в Telegram).');
      } catch {
        // Игнорируем временный сбой скриншота
      }
    }
    return true;
  }

  async forceRefreshQr() {
    if (!this.running || !this.page || this.page.isClosed()) {
      return { ok: false, reason: 'Парсер не запущен.' };
    }
    if (this.isRefreshingQr) {
      return { ok: false, reason: 'QR уже обновляется, подождите пару секунд.' };
    }

    const isLoginUrl = this.page.url().includes('id.zalo.me');
    const hasQr = await this.page.evaluate((qrSelectors) => {
      for (const sel of qrSelectors) {
        const el = document.querySelector(sel);
        if (el && el.getBoundingClientRect().width > 80) {
          return true;
        }
      }
      return false;
    }, ZALO_SELECTORS.qrContainer);

    if (!isLoginUrl && !hasQr) {
      if (this.wasWaitingQr) {
        this.wasWaitingQr = false;
        this.lastQrHash = null;
        this.lastQrSentAt = 0;
        if (typeof this.onLoginSuccess === 'function') {
          try {
            await this.onLoginSuccess();
          } catch {
            // ignore
          }
        }
      }
      return { ok: false, reason: 'Zalo уже подключён!' };
    }

    this.isRefreshingQr = true;
    try {
      console.log('[Zalo] Перезагружаю страницу входа для получения свежего QR-кода...');
      await this.page.goto(this.config.zaloUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await this.waitForQrElement(10000);
      await this.page.waitForTimeout(2000);

      const shot = await this.captureQrScreenshot();
      this.lastQrHash = crypto.createHash('sha1').update(shot).digest('hex');
      this.lastQrSentAt = Date.now();
      this.state = 'waiting_qr';
      this.wasWaitingQr = true;

      if (typeof this.onQrCode === 'function') {
        await this.onQrCode(shot);
      }
      console.log('[Zalo] QR-код обновлён по кнопке из Telegram.');
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err?.message || 'Не удалось обновить QR.' };
    } finally {
      this.isRefreshingQr = false;
    }
  }

  async listMarkedConversations() {
    const trackedPatterns = this.db.listTrackedChats();
    const { allVisible, marked } = await this.page.evaluate(
      ({ selectors, marker, trackedPatterns: patterns }) => {
        const normalizeSpaces = (s) =>
          String(s || '')
            .replace(/\u00a0/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        const patternsLower = (patterns || [])
          .map((p) => normalizeSpaces(p).toLowerCase())
          .filter(Boolean);

        const findItems = () => {
          for (const sel of selectors.conversationItem) {
            const found = [...document.querySelectorAll(sel)];
            if (found.length > 0) return found;
          }
          return [];
        };

        const pickText = (root, selList) => {
          for (const sel of selList) {
            const el = root.querySelector(sel);
            if (el && el.textContent?.trim()) return el.textContent.trim();
          }
          return '';
        };

        const items = findItems();
        const allVisible = [];
        const marked = [];

        items.forEach((el, index) => {
          const rawTitle = pickText(el, selectors.convTitle);
          const normTitle = normalizeSpaces(rawTitle);
          if (!normTitle) return;

          const snippet = pickText(el, selectors.convSnippet);
          const labelAttrValues = [...el.querySelectorAll(selectors.convLabel.join(','))]
            .filter((node) => !node.closest('[class*="conv-item-body"], .conv-message'))
            .map((node) => `${node.textContent || ''} ${node.getAttribute('title') || ''} ${node.getAttribute('aria-label') || ''}`)
            .join(' ');

          // Ищем метку ТОЛЬКО в имени контакта/группы или в ярлыке (Phân loại),
          // но НЕ в тексте последнего сообщения, чтобы чужие группы случайно не подсасывались.
          const hasMarker =
            rawTitle.includes(marker) ||
            normTitle.includes(marker) ||
            labelAttrValues.includes(marker);

          const normLower = normTitle.toLowerCase();
          const matchedByRule = patternsLower.some((p) => normLower.includes(p));

          const unreadEl = el.querySelector(selectors.convUnread.join(','));
          const unreadText = unreadEl ? unreadEl.textContent?.trim() || '1' : '';
          const rawId =
            el.getAttribute('data-id') ||
            el.getAttribute('id') ||
            `conv_${rawTitle.replace(/\s+/g, '_').slice(0, 40)}`;
          const isGroup = Boolean(
            el.querySelector('[class*="group"], [data-group="true"]') ||
              /nhóm|group/i.test(el.getAttribute('aria-label') || '')
          );

          allVisible.push({
            chatId: rawId,
            title: normTitle,
            rawTitle,
            isGroup,
            hasMarker,
            matchedByRule,
          });

          if (!hasMarker && !matchedByRule) return;

          marked.push({
            index,
            chatId: rawId,
            title: normTitle,
            rawTitle,
            snippet,
            unreadText,
            isGroup,
            hasMarker,
            matchedByRule,
          });
        });

        return { allVisible, marked };
      },
      { selectors: ZALO_SELECTORS, marker: this.config.markerEmoji, trackedPatterns }
    );

    this.lastVisibleConversations = allVisible;
    return marked;
  }

  async openConversationAndExtractMessages(conv, options = {}) {
    const loadHistory = Boolean(options.loadHistory);
    const historyLimit = this.config.historyLimit || 25;

    // Кликаем СТРОГО по точному совпадению заголовка чата (нормализуя \u00a0) или data-id/id,
    // чтобы не попадать в чужую группу, если имя риэлтора мелькает в превью последнего сообщения.
    const clicked = await this.page.evaluate(
      ({ selectors, targetTitle, targetId }) => {
        const normalizeSpaces = (s) => String(s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        const findItems = () => {
          for (const sel of selectors.conversationItem) {
            const found = [...document.querySelectorAll(sel)];
            if (found.length > 0) return found;
          }
          return [];
        };

        const pickText = (root, selList) => {
          for (const sel of selList) {
            const el = root.querySelector(sel);
            if (el && el.textContent?.trim()) return el.textContent.trim();
          }
          return '';
        };

        const normTarget = normalizeSpaces(targetTitle);
        for (const el of findItems()) {
          const id = el.getAttribute('data-id') || el.getAttribute('id') || '';
          const title = normalizeSpaces(pickText(el, selectors.convTitle));
          const matchById = Boolean(targetId && id && id === targetId);
          const matchByExactTitle = Boolean(normTarget && title === normTarget);
          if (matchById || matchByExactTitle) {
            el.click();
            return true;
          }
        }
        return false;
      },
      { selectors: ZALO_SELECTORS, targetTitle: conv.title, targetId: conv.chatId }
    );

    if (!clicked) {
      return { clicked: false, totalBubbles: 0, messages: [], skippedEmptyIncoming: [] };
    }
    await this.page.waitForTimeout(1500);

    const extracted = await this.page.evaluate(
      async ({ selectors, fallbackSender, isGroupConv, historyLimit: limit, shouldScrollHistory }) => {
        const findBubbles = () => {
          for (const sel of selectors.messageBubble) {
            const found = [...document.querySelectorAll(sel)];
            if (found.length > 0) return found;
          }
          return [];
        };

        const findScrollContainer = () => {
          const firstBubble = document.querySelector('[id^="bb_msg_id_"], .chat-message');
          let node = firstBubble ? firstBubble.parentElement : null;
          while (node && node !== document.body) {
            const style = window.getComputedStyle(node);
            if (
              node.scrollHeight > node.clientHeight + 20 &&
              /(auto|scroll|overlay)/i.test(style.overflowY || '')
            ) {
              return node;
            }
            node = node.parentElement;
          }
          node = firstBubble ? firstBubble.parentElement : null;
          while (node && node !== document.body) {
            if (node.scrollHeight > node.clientHeight + 20) return node;
            node = node.parentElement;
          }
          return null;
        };

        const parseTs = (id) => {
          const m = String(id || '').match(/^bb_msg_id_(\d{13})/);
          return m ? Number.parseInt(m[1], 10) : null;
        };

        // НЕ используем [class*="reaction"] — у каждого пузыря Zalo есть класс "-reaction"!
        const ignoreAncestors =
          '[class*="avatar"], .zavatar, .avatar, [data-id*="React"], [class*="default-react"], [class*="emoji-sizer"], [class*="sticker"]';
        const ignoreUrlRe = /avatar|emoji|sticker|\/assets\/|\/static\/|iconlike|default-react/i;

        const collected = new Map();
        const skippedEmptyIncoming = [];
        let seenOrder = 0;

        const collectVisible = () => {
          const allBubbles = findBubbles();
          let lastGroupSender = null;
          for (const b of allBubbles) {
            // Пропускаем собственные исходящие сообщения (класс содержит "me")
            const cls = `${b.className || ''} ${b.getAttribute('data-id') || ''}`;
            if (/\bme\b|send-msg|Div_SentMsg/i.test(cls)) {
              lastGroupSender = null;
              continue;
            }

            const msgId = b.getAttribute('id') || b.getAttribute('data-id') || '';
            const key = msgId || `ord_${seenOrder}`;

            const senderEl = b.querySelector(selectors.messageSender.join(','));
            const senderText = senderEl?.textContent?.trim() || '';
            if (senderText) {
              lastGroupSender = senderText;
            }
            if (collected.has(key)) continue;

            const senderName =
              senderText || (isGroupConv && lastGroupSender ? lastGroupSender : fallbackSender);

            // Собираем текст из всех текстовых блоков и ссылок внутри пузыря (вырезая цитаты Reply!)
            const quoteSelector =
              '[class*="quote"], [data-id*="Quote"], [class*="reply-quote"], .quote-banner, [class*="quoted"]';
            const extractCleanText = (node) => {
              if (!node) return '';
              const clone = node.cloneNode(true);
              for (const q of clone.querySelectorAll(quoteSelector)) {
                q.remove();
              }
              const blockTags = new Set([
                'DIV',
                'P',
                'LI',
                'TR',
                'H1',
                'H2',
                'H3',
                'H4',
                'H5',
                'H6',
                'BLOCKQUOTE',
              ]);
              const parts = [];
              const walk = (el) => {
                if (!el) return;
                if (el.nodeType === 3) {
                  parts.push(el.nodeValue || '');
                  return;
                }
                if (el.nodeType !== 1) return;
                const tag = el.tagName;
                if (tag === 'BR') {
                  parts.push('\n');
                  return;
                }
                const isBlock = blockTags.has(tag);
                if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
                  parts.push('\n');
                }
                for (const child of el.childNodes) {
                  walk(child);
                }
                if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
                  parts.push('\n');
                }
              };
              walk(clone);
              return parts
                .join('')
                .replace(/\r\n/g, '\n')
                .replace(/[ \t]+\n/g, '\n')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            };

            let text = '';
            for (const sel of selectors.messageText) {
              const nodes = [...b.querySelectorAll(sel)];
              if (nodes.length > 0) {
                const parts = nodes.map((n) => extractCleanText(n)).filter(Boolean);
                if (parts.length > 0) {
                  text = [...new Set(parts)].join('\n').trim();
                  break;
                }
              }
            }
            const linkEl = b.querySelector('[data-id="div_ReceivedMsg_Link"] a[href], a[href*="maps.google"], a[href*="goo.gl/maps"]');
            const href = linkEl?.getAttribute('href') || '';
            if (href && /^https?:\/\//i.test(href) && !text.includes(href)) {
              text = text ? `${text}\n${href}` : href;
            }

            // 1. Собираем <img> (приоритетно реальный класс фото Zalo Web: img.zimg-el!)
            const imgs = [];
            const rawImgEls = [...b.querySelectorAll('img')];
            for (const img of rawImgEls) {
              if (img.classList.contains('default-react-icon-thumb')) continue;
              if (img.closest(ignoreAncestors)) continue;
              const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
              if (!src || src.startsWith('data:image/svg') || ignoreUrlRe.test(src)) continue;

              if (img.classList.contains('zimg-el')) {
                imgs.push(src);
                continue;
              }
              const rect = img.getBoundingClientRect();
              const w = Math.max(rect.width || 0, img.naturalWidth || 0);
              const h = Math.max(rect.height || 0, img.naturalHeight || 0);
              if ((w >= 55 && h >= 55) || w >= 100 || h >= 100) {
                imgs.push(src);
              }
            }

            // 2. Fallback: CSS background-image: url(...) (плитки вне .zimg-el)
            let bgCount = 0;
            const bgEls = [...b.querySelectorAll('div, span, a, figure')];
            for (const el of bgEls) {
              if (el.closest(ignoreAncestors)) continue;
              const bg = el.style?.backgroundImage || window.getComputedStyle(el).backgroundImage || '';
              if (!bg || bg === 'none' || !bg.includes('url(')) continue;
              if (/emoji-md|assets\/emoji/i.test(bg)) continue;
              bgCount++;
              const rect = el.getBoundingClientRect();
              if (rect.width < 48 || rect.height < 48) continue;
              const urlRe = /url\(["']?([^"')]+)["']?\)/gi;
              let match;
              while ((match = urlRe.exec(bg)) !== null) {
                const src = (match[1] || '').trim();
                if (!src || src.startsWith('data:image/svg') || ignoreUrlRe.test(src)) continue;
                imgs.push(src);
              }
            }

            // 3. Собираем видео (<video> / <source> / контейнеры div_ReceivedMsg_Video)
            const videoUrls = [];
            const videoEls = [
              ...b.querySelectorAll(
                'video, video source, [data-id*="Video"] video, [data-id*="Video"] source'
              ),
            ];
            for (const el of videoEls) {
              const src =
                el.currentSrc || el.src || el.getAttribute('src') || el.getAttribute('data-src') || '';
              if (!src || src.startsWith('data:image/svg') || ignoreUrlRe.test(src)) continue;
              videoUrls.push(src);
            }

            const quoteEl = b.querySelector('[class*="quote"], [data-quote-id]');
            const replyToMsgId = quoteEl?.getAttribute('data-quote-id') || null;

            if (!text && imgs.length === 0 && videoUrls.length === 0) {
              skippedEmptyIncoming.push({
                id: b.id || null,
                dataId: b.getAttribute('data-id') || null,
                imgCount: rawImgEls.length,
                bgCount,
                videoCount: videoEls.length,
                className: String(b.className || '').slice(0, 80),
              });
              continue;
            }

            collected.set(key, {
              msgId,
              senderName,
              text,
              imageUrls: [...new Set(imgs)],
              videoUrls: [...new Set(videoUrls)],
              replyToMsgId,
              ts: parseTs(msgId),
              order: seenOrder++,
            });
          }
          return allBubbles.length;
        };

        let totalBubbles = collectVisible();

        // При первичном импорте истории мягко прокручиваем виртуализированный список вверх до 2 раз
        if (shouldScrollHistory && collected.size < limit) {
          const scroller = findScrollContainer();
          if (scroller) {
            for (let step = 0; step < 2 && collected.size < limit; step++) {
              const prevTop = scroller.scrollTop;
              if (prevTop <= 0) break;
              scroller.scrollTop = Math.max(0, prevTop - 1200);
              scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
              scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -1200, bubbles: true }));
              await new Promise((r) => setTimeout(r, 1400));
              totalBubbles = Math.max(totalBubbles, collectVisible());
            }
          }
        }

        const messages = [...collected.values()]
          .sort((a, b) => {
            if (a.ts != null && b.ts != null && a.ts !== b.ts) return a.ts - b.ts;
            return a.order - b.order;
          })
          .slice(-limit);

        return { totalBubbles, messages, skippedEmptyIncoming };
      },
      {
        selectors: ZALO_SELECTORS,
        fallbackSender: conv.title,
        isGroupConv: Boolean(conv.isGroup),
        historyLimit,
        shouldScrollHistory: loadHistory,
      }
    );

    return {
      clicked: true,
      totalBubbles: extracted.totalBubbles,
      messages: extracted.messages,
      skippedEmptyIncoming: extracted.skippedEmptyIncoming || [],
    };
  }

  async downloadImageInsideBrowser(url, options = {}) {
    if (!url) return null;
    const maxBytes = options.maxBytes ?? 48 * 1024 * 1024;
    const timeoutMs = options.timeoutMs ?? 15000;

    // 1. Для http/https скачиваем через context.request — обходит CORS на *.zdn.vn и сохраняет cookies сессии
    if (/^https?:\/\//i.test(url) && this.context?.request) {
      try {
        const res = await this.context.request.get(url, { timeout: timeoutMs });
        if (res.ok()) {
          const buf = await res.body();
          if (buf && buf.length > 0) {
            if (buf.length > maxBytes) {
              console.warn(
                `[Zalo] Файл слишком большой для Telegram (${Math.round(buf.length / 1024 / 1024)} МБ > 48 МБ), пропускаю: ${url.slice(0, 80)}`
              );
              return null;
            }
            return buf;
          }
        } else {
          console.warn(`[Zalo] Медиа HTTP ${res.status()}: ${url.slice(0, 80)}`);
        }
      } catch (err) {
        console.warn(`[Zalo] Ошибка загрузки медиа через context.request: ${err?.message || err}`);
      }
    }

    // 2. Fallback для blob:/data: (или при сбое request) с жёстким таймаутом
    // Для blob: URL не передаём credentials: 'include' — Chromium мгновенно читает их из памяти вкладки.
    try {
      const b64 = await this.page.evaluate(
        async ({ imgUrl, tMs, limitBytes }) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), tMs);
          try {
            const isLocalUrl = imgUrl.startsWith('blob:') || imgUrl.startsWith('data:');
            const res = await fetch(
              imgUrl,
              isLocalUrl
                ? { signal: controller.signal }
                : { credentials: 'include', signal: controller.signal }
            );
            if (!res.ok) return { error: `HTTP ${res.status}` };
            const blob = await res.blob();
            if (blob.size > limitBytes) {
              return { error: `too_large:${Math.round(blob.size / 1024 / 1024)}MB` };
            }
            return await new Promise((resolve) => {
              const reader = new FileReader();
              reader.onloadend = () => {
                const result = String(reader.result || '');
                const idx = result.indexOf(',');
                resolve({ data: idx >= 0 ? result.slice(idx + 1) : null });
              };
              reader.onerror = () => resolve({ error: 'read_error' });
              reader.readAsDataURL(blob);
            });
          } finally {
            clearTimeout(timer);
          }
        },
        { imgUrl: url, tMs: timeoutMs, limitBytes: maxBytes }
      );
      if (b64?.data) return Buffer.from(b64.data, 'base64');
      console.warn(
        `[Zalo] Не удалось скачать медиа (${b64?.error || 'пустой ответ'}): ${url.slice(0, 80)}`
      );
      return null;
    } catch (err) {
      console.warn(`[Zalo] Не удалось скачать медиа: ${err?.message || err}`);
      return null;
    }
  }

  async dismissBlockingPopups() {
    try {
      const clicked = await this.page.evaluate(() => {
        const isVisible = (el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width < 12 || rect.height < 12) return false;
          const style = window.getComputedStyle(el);
          return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
        };

        const modalSelectors = '[role="dialog"], .zl-modal, .modal-dialog, [class*="modal"]';
        const modalTopicRe = /đồng\s*bộ|sync|thông\s*báo|notification|zalo\s*pc/i;
        const dismissTextRe =
          /để\s*sau|bỏ\s*qua|không\s*đồng\s*bộ|hủy|đóng|skip|later|not\s*now|cancel|close/i;

        for (const modal of document.querySelectorAll(modalSelectors)) {
          if (!isVisible(modal)) continue;
          const mText = (modal.innerText || '').trim();
          if (!mText || !modalTopicRe.test(mText)) continue;

          // 1. Сначала ищем явную кнопку «Позже / Пропустить / Отмена»
          const buttons = modal.querySelectorAll('button, a, [role="button"], div, span');
          for (const btn of buttons) {
            if (!isVisible(btn)) continue;
            const txt = (btn.textContent || '').trim();
            if (txt.length > 0 && txt.length <= 32 && dismissTextRe.test(txt)) {
              btn.click();
              return true;
            }
          }

          // 2. Fallback — кнопка крестика закрытия внутри модалки
          const closeBtn = modal.querySelector('[class*="close"], button[aria-label*="close" i]');
          if (closeBtn && isVisible(closeBtn)) {
            closeBtn.click();
            return true;
          }
        }
        return false;
      });

      if (clicked) {
        console.log('[Zalo] Закрыл всплывающее окно Zalo (синхронизация/уведомления).');
        await this.page.waitForTimeout(500);
      }
      return clicked;
    } catch {
      return false;
    }
  }

  async pollOnce() {
    if (!this.running || !this.page || this.page.isClosed() || this.isPolling) return;
    this.isPolling = true;
    try {
      await this.pollOnceInternal();
    } finally {
      this.isPolling = false;
    }
  }

  async pollOnceInternal() {
    if (!this.running || !this.page || this.page.isClosed()) return;

    const waitingQr = await this.checkAndSendQrIfVisible();
    if (waitingQr) return;

    if (this.wasWaitingQr) {
      this.wasWaitingQr = false;
      this.lastQrHash = null;
      this.lastQrSentAt = 0;
      if (typeof this.onLoginSuccess === 'function') {
        try {
          await this.onLoginSuccess();
        } catch (err) {
          console.warn('[Zalo] Ошибка обработчика onLoginSuccess:', err?.message || err);
        }
      }
    }

    if (this.config.autoDismissPopups) {
      await this.dismissBlockingPopups();
    }

    this.state = 'running';

    const marked = await this.listMarkedConversations();
    this.markedChatsCount = marked.length;

    for (const conv of marked) {
      // Сразу создаём тему в Telegram-форуме при обнаружении чата с меткой
      if (!this.announcedChatIds.has(conv.chatId) && typeof this.onChatDiscovered === 'function') {
        try {
          await this.onChatDiscovered(conv);
          this.announcedChatIds.add(conv.chatId);
        } catch (err) {
          console.error(
            `[Zalo] Не удалось создать тему для "${conv.title}":`,
            err?.message || err
          );
        }
      }

      const signature = `${conv.snippet}|${conv.unreadText}`;
      const prevSig = this.lastChatSignatures.get(conv.chatId);
      const isFirstTimeForChat = !this.db.hasProcessedMessagesForChat(conv.chatId);

      // Если сигнатура чата не поменялась и нет непрочитанных (и чат уже инициализирован) — пропускаем
      if (!isFirstTimeForChat && prevSig === signature && !conv.unreadText) {
        continue;
      }

      const isHistoryImport = isFirstTimeForChat && this.config.importHistoryOnFirstSeen;
      const { clicked, totalBubbles, messages: rawMsgs, skippedEmptyIncoming } =
        await this.openConversationAndExtractMessages(conv, { loadHistory: isHistoryImport });

      if (!clicked) {
        console.warn(`[Zalo] Не удалось кликнуть чат "${conv.title}" в списке, повторю позже.`);
        continue;
      }

      const totalImgUrls = rawMsgs.reduce((sum, m) => sum + (m.imageUrls?.length || 0), 0);
      const totalVideoUrls = rawMsgs.reduce((sum, m) => sum + (m.videoUrls?.length || 0), 0);
      console.log(
        `[Zalo] Открыл чат "${conv.title}": всего пузырей=${totalBubbles}, входящих=${rawMsgs.length}, фото-ссылок=${totalImgUrls}, видео-ссылок=${totalVideoUrls}.`
      );
      if (skippedEmptyIncoming.length > 0) {
        console.log(
          `[Zalo] Пропущено пустых входящих пузырей (${skippedEmptyIncoming.length}): ${JSON.stringify(
            skippedEmptyIncoming.slice(0, 3)
          )}`
        );
      }
      this.lastChatSignatures.set(conv.chatId, signature);

      if (isFirstTimeForChat && !this.config.importHistoryOnFirstSeen) {
        if (totalBubbles === 0) {
          continue;
        }
        for (const m of rawMsgs) {
          const zaloMsgId =
            m.msgId || makeFallbackMsgId(conv.chatId, m.senderName, m.text, m.imageUrls);
          this.db.markMessageProcessed(zaloMsgId, conv.chatId, null);
        }
        this.db.markMessageProcessed(`__baseline__${conv.chatId}`, conv.chatId, null);
        console.log(
          `[Zalo] Чат "${conv.title}" подключён (режим «только новые»): пропущено ${rawMsgs.length} старых сообщений.`
        );
        continue;
      }

      if (isFirstTimeForChat && this.config.importHistoryOnFirstSeen && totalBubbles > 0) {
        this.db.markMessageProcessed(`__baseline__${conv.chatId}`, conv.chatId, null);
      }

      let queuedCount = 0;
      let queuedPhotos = 0;
      let queuedVideos = 0;
      let skippedAlreadyProcessed = 0;
      let skippedInFlight = 0;
      let deferredYoungAlbum = 0;
      let prevTs = null;
      const historyGapMs = Math.max((this.config.batchMaxSec || 180) * 1000, 180000);

      for (const m of rawMsgs) {
        const rawMsgId =
          m.msgId || makeFallbackMsgId(conv.chatId, m.senderName, m.text, [...(m.imageUrls || []), ...(m.videoUrls || [])]);
        const msgTs = m.ts ?? parseBubbleTimestamp(rawMsgId);
        const isGroupPhotoBubble = /^bb_msg_id_(\d+)_(\d+)_(\d+)$/.test(rawMsgId);
        if (!isHistoryImport && isGroupPhotoBubble && msgTs != null && Date.now() - msgTs < 12000) {
          deferredYoungAlbum++;
          continue;
        }
        const zaloMsgId = normalizeZaloMsgId(rawMsgId);
        if (this.db.isMessageProcessed(zaloMsgId)) {
          skippedAlreadyProcessed++;
          continue;
        }
        if (this.inFlightMsgIds.has(zaloMsgId)) {
          skippedInFlight++;
          continue;
        }

        // При импорте истории разделяем старые квартиры по паузе между сообщениями,
        // но склеиваем фотоальбом + видео + описание, отправленные с интервалом < 3 мин.
        if (
          isHistoryImport &&
          prevTs != null &&
          msgTs != null &&
          Math.abs(msgTs - prevTs) > historyGapMs &&
          typeof this.onFlushRequested === 'function'
        ) {
          await this.onFlushRequested();
        }
        if (msgTs != null) prevTs = msgTs;

        const photos = [];
        for (const imgUrl of m.imageUrls || []) {
          const buffer = await this.downloadImageInsideBrowser(imgUrl, { timeoutMs: 15000 });
          if (buffer && buffer.length > 0) {
            photos.push({ buffer, sourceUrl: imgUrl });
          }
        }

        const videos = [];
        for (const vidUrl of m.videoUrls || []) {
          const buffer = await this.downloadImageInsideBrowser(vidUrl, {
            timeoutMs: 30000,
            maxBytes: 48 * 1024 * 1024,
          });
          if (buffer && buffer.length > 0) {
            videos.push({ buffer, sourceUrl: vidUrl });
          }
        }

        // Не пишем в processed_messages до реальной отправки в Telegram — держим в inFlight,
        // чтобы при ошибке форума сообщение не потерялось и повторилось на следующем цикле.
        this.inFlightMsgIds.add(zaloMsgId);

        if (typeof this.onMessage === 'function') {
          try {
            await this.onMessage({
              chatId: conv.chatId,
              chatName: conv.title,
              isGroup: conv.isGroup,
              senderId: m.senderName || conv.chatId,
              senderName: m.senderName || conv.title,
              zaloMsgId,
              replyToMsgId: m.replyToMsgId,
              text: m.text,
              photos,
              videos,
              timestamp: msgTs || Date.now(),
            });
            queuedCount++;
            queuedPhotos += photos.length;
            queuedVideos += videos.length;
          } catch (err) {
            this.inFlightMsgIds.delete(zaloMsgId);
            console.error('[Zalo] Ошибка передачи сообщения в обработчик:', err?.message || err);
          }
        }
      }
      if (deferredYoungAlbum > 0) {
        this.lastChatSignatures.delete(conv.chatId);
      }
      if (queuedCount > 0) {
        console.log(
          `[Zalo] Поставлено в очередь "${conv.title}": ${queuedCount} сообщ., фото: ${queuedPhotos}, видео: ${queuedVideos}.`
        );
        if (isHistoryImport) {
          console.log('[Zalo] Первичный импорт истории — отправляю финальную пачку в Telegram сразу...');
          if (typeof this.onFlushRequested === 'function') {
            await this.onFlushRequested();
          }
        }
      } else if (rawMsgs.length > 0) {
        console.log(
          `[Zalo] Чат "${conv.title}": все ${rawMsgs.length} входящих уже обработаны (в базе=${skippedAlreadyProcessed}, в очереди=${skippedInFlight}).`
        );
      }
    }
  }

  async stop() {
    this.running = false;
    this.state = 'stopped';
    if (this.loopTimer) clearTimeout(this.loopTimer);
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    if (this.context) {
      try {
        await this.context.close();
      } catch {
        // Игнорируем
      }
      this.context = null;
      this.page = null;
    }
  }
}
