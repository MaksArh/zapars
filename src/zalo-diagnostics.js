import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadConfig } from './config.js';

async function main() {
  const config = loadConfig();
  fs.mkdirSync(config.browserProfileDir, { recursive: true });
  process.env.PLAYWRIGHT_BROWSERS_PATH = config.browsersPath;

  console.log('=== Расширенная диагностика фото, скролла и ярлыков Zalo Web ===');
  const context = await chromium.launchPersistentContext(config.browserProfileDir, {
    headless: false,
    viewport: { width: 1280, height: 820 },
  });

  const page = context.pages()[0] || (await context.newPage());
  await page.goto(config.zaloUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

  await page.waitForSelector('.conv-item', { timeout: 20000 });
  await page.waitForTimeout(1500);

  // Автоматически открываем первый чат с меткой (если найден)
  const openedTitle = await page.evaluate((marker) => {
    const titleSels = ['.conv-item-title__name', '.conv-name', '[class*="conv-item-title"]'];
    for (const el of document.querySelectorAll('.conv-item')) {
      let title = '';
      for (const s of titleSels) {
        const node = el.querySelector(s);
        if (node && node.textContent?.trim()) {
          title = node.textContent.trim();
          break;
        }
      }
      if (title && title.includes(marker)) {
        el.click();
        return title;
      }
    }
    return null;
  }, config.markerEmoji);

  console.log('Открытый чат:', openedTitle || '(чат с меткой не найден — выберите вручную)');
  await page.waitForTimeout(2500);

  const report = await page.evaluate(async (markerEmoji) => {
    const clip = (str, len = 140) => {
      const s = String(str || '');
      return s.length > len ? `${s.slice(0, len)}…(len=${s.length})` : s;
    };

    const findScrollContainer = () => {
      const firstBubble = document.querySelector('[id^="bb_msg_id_"], .chat-message');
      let node = firstBubble ? firstBubble.parentElement : null;
      while (node && node !== document.body) {
        const style = window.getComputedStyle(node);
        const overflowY = style.overflowY || '';
        if (
          node.scrollHeight > node.clientHeight + 20 &&
          /(auto|scroll|overlay)/i.test(overflowY)
        ) {
          return node;
        }
        node = node.parentElement;
      }
      // Fallback: любой предок с scrollHeight > clientHeight
      node = firstBubble ? firstBubble.parentElement : null;
      while (node && node !== document.body) {
        if (node.scrollHeight > node.clientHeight + 20) return node;
        node = node.parentElement;
      }
      return document.querySelector('#messageViewScroll, #messageViewContainer, [id*="messageView"]');
    };

    const snapshotChatView = () => {
      const scroller = findScrollContainer();
      const scrollInfo = scroller
        ? {
            tag: scroller.tagName,
            id: scroller.id || null,
            className: clip(scroller.className, 120),
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            scrollTop: Math.round(scroller.scrollTop),
          }
        : null;

      const bubbles = [...document.querySelectorAll('[id^="bb_msg_id_"], .chat-message')].slice(-25);
      const allBubbles = bubbles.map((b) => {
        const cls = String(b.className || '');
        const childDataIds = [
          ...new Set(
            [...b.querySelectorAll('[data-id]')].map((el) => el.getAttribute('data-id')).filter(Boolean)
          ),
        ].slice(0, 20);

        const imgs = [...b.querySelectorAll('img')].map((img) => {
          const r = img.getBoundingClientRect();
          return {
            src: clip(img.currentSrc || img.src || '', 140),
            dataSrc: clip(img.getAttribute('data-src') || '', 100),
            rectW: Math.round(r.width),
            rectH: Math.round(r.height),
            naturalW: img.naturalWidth || 0,
            naturalH: img.naturalHeight || 0,
            className: clip(img.className, 80),
            closestAvatar: Boolean(img.closest('[class*="avatar"], .zavatar, .avatar')),
            parentClass: clip(img.parentElement?.className || '', 80),
          };
        });

        const bgs = [];
        for (const el of b.querySelectorAll('div, span, a, figure')) {
          const bg = el.style?.backgroundImage || window.getComputedStyle(el).backgroundImage || '';
          if (!bg || bg === 'none' || !bg.includes('url(')) continue;
          const r = el.getBoundingClientRect();
          bgs.push({
            bgPreview: clip(bg, 140),
            rectW: Math.round(r.width),
            rectH: Math.round(r.height),
            className: clip(el.className, 80),
            dataId: el.getAttribute('data-id') || null,
          });
        }

        const canvases = [...b.querySelectorAll('canvas')].map((c) => {
          const r = c.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), className: clip(c.className, 60) };
        });

        const videos = [...b.querySelectorAll('video')].map((v) => ({
          src: clip(v.currentSrc || v.src || '', 100),
          poster: clip(v.getAttribute('poster') || '', 100),
        }));

        return {
          id: b.id || null,
          dataId: b.getAttribute('data-id') || null,
          className: clip(cls, 120),
          isMe: /\bme\b/i.test(cls),
          textPreview: clip((b.innerText || '').replace(/\s+/g, ' ').trim(), 80),
          childDataIds,
          imgs,
          bgs: bgs.slice(0, 10),
          canvases,
          videos,
        };
      });

      const msgViewRoot =
        scroller ||
        document.querySelector('#messageViewContainer, #messageViewScroll, [id*="messageView"], [class*="message-view"]') ||
        document.body;
      const allMessageViewImgs = [...msgViewRoot.querySelectorAll('img')]
        .map((img) => {
          const r = img.getBoundingClientRect();
          const w = Math.max(r.width || 0, img.naturalWidth || 0);
          const h = Math.max(r.height || 0, img.naturalHeight || 0);
          return {
            src: clip(img.currentSrc || img.src || '', 140),
            rectW: Math.round(r.width),
            rectH: Math.round(r.height),
            naturalW: img.naturalWidth || 0,
            naturalH: img.naturalHeight || 0,
            w: Math.round(w),
            h: Math.round(h),
            className: clip(img.className, 80),
            insideBubbleId: img.closest('[id^="bb_msg_id_"]')?.id || null,
            parentDataId: img.closest('[data-id]')?.getAttribute('data-id') || null,
            parentClass: clip(img.parentElement?.className || '', 80),
          };
        })
        .filter((i) => i.w >= 40 || i.h >= 40)
        .slice(0, 40);

      return {
        scrollInfo,
        bubbleCount: allBubbles.length,
        allBubbles,
        allMessageViewImgs,
      };
    };

    const headerEl = document.querySelector('.header-title, [class*="header-title"], .threadChat__title');
    const beforeScroll = snapshotChatView();

    // Прокручиваем вверх ~1200px, чтобы виртуализированные фото и ранние сообщения подгрузились в DOM
    const scroller = findScrollContainer();
    if (scroller) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 1200);
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -1200, bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 2000));
    const afterScrollUp = snapshotChatView();

    // Смотрим, как отображаются ярлыки (Phân loại) в сайдбаре
    const sidebarTagSamples = [...document.querySelectorAll('.conv-item')].slice(0, 5).map((item) => {
      const titleEl = item.querySelector('.conv-item-title__name, .conv-name, [class*="conv-item-title"]');
      const tagNodes = [...item.querySelectorAll('[class*="tag"], [class*="label"], [class*="cate"], [class*="color"], svg')]
        .slice(0, 8)
        .map((n) => ({
          tag: n.tagName,
          className: clip(n.getAttribute('class') || '', 80),
          title: n.getAttribute('title') || null,
          ariaLabel: n.getAttribute('aria-label') || null,
          styleColor: n.style?.color || n.style?.backgroundColor || null,
          text: clip((n.textContent || '').trim(), 30),
        }));
      return {
        title: titleEl ? clip(titleEl.textContent?.trim(), 60) : null,
        tagNodes,
      };
    });

    return {
      url: location.href,
      title: document.title,
      markerEmoji,
      chatHeader: headerEl ? clip(headerEl.textContent?.trim(), 80) : null,
      beforeScroll,
      afterScrollUp,
      sidebarTagSamples,
    };
  }, config.markerEmoji);

  const outPath = path.join(config.dataDir, 'zalo-diagnostics.json');
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');

  console.log('\nГотово! Отчёт сохранён в:', outPath);
  console.log('Чат в шапке:', report.chatHeader);
  console.log('До скролла: пузырей =', report.beforeScroll.bubbleCount, '| картинок =', report.beforeScroll.allMessageViewImgs.length);
  console.log('После скролла вверх: пузырей =', report.afterScrollUp.bubbleCount, '| картинок =', report.afterScrollUp.allMessageViewImgs.length);
  if (report.beforeScroll.scrollInfo) {
    console.log('Контейнер скролла:', report.beforeScroll.scrollInfo.id || report.beforeScroll.scrollInfo.className);
  }

  await context.close();
}

main().catch((err) => {
  console.error('Ошибка диагностики:', err);
  process.exit(1);
});
