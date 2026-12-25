import { extractLocationCandidate } from './geocoder.js';

function buildPrompt({ rawText, notes, defaultCity }) {
  const combined = notes ? `${rawText}\n\nПримечания:\n${notes}` : rawText;
  return [
    'Ты — помощник русскоязычного риэлтора во Вьетнаме.',
    'Переведи объявление о недвижимости с вьетнамского/английского на естественный русский язык.',
    'СТРОГО сохраняй исходное форматирование 1-в-1: все переносы строк, списки с дефисами (- ), структуру абзацев.',
    'Не склеивай список в один абзац.',
    'Правильно расшифровывай риэлторские сокращения:',
    '- 1PN/2PN/3PN = 1/2/3 спальни',
    '- WC = санузел',
    '- full NT / full nội thất = полностью меблирована',
    '- tr / triệu = млн VND',
    '- cọc = депозит, thanh toán = оплата',
    '- bao phí = комиссия/управление включены',
    '- HH / hoa hồng = комиссия риэлтора',
    '- HĐ / hợp đồng = контракт',
    'Верни СТРОГО валидный JSON с тремя полями:',
    '{',
    '  "internal_ru": "Полный точный перевод для риэлтора (сохраняй комиссию, условия, телефоны, контакты)",',
    '  "client_ru": "Аккуратный красивый пост для клиента-арендатора на русском (БЕЗ телефонов вьетнамцев, БЕЗ упоминаний комиссии/HH, без ссылок на Zalo)",',
    `  "location_query": "Короткий адрес/ЖК/район для Google Maps, обязательно с городом (если не указан — добавь ${defaultCity}) или пустая строка"`,
    '}',
    '',
    'Исходный текст:',
    combined,
  ].join('\n');
}

function safeParseJsonResult(raw, fallbackCity, originalText) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && (parsed.internal_ru || parsed.client_ru)) {
      return {
        internalText: String(parsed.internal_ru || parsed.client_ru).trim(),
        clientText: String(parsed.client_ru || parsed.internal_ru).trim(),
        locationQuery:
          String(parsed.location_query || '').trim() ||
          extractLocationCandidate(originalText, fallbackCity),
      };
    }
  } catch {
    // Ниже fallback
  }
  return null;
}

const PRICE_INFO_RE =
  /(?:^|[^\p{L}\p{N}_])(?:gi[áa]|th[áa]ng|c[ọo]c|tr|tri[ệe]u|vnd|m2|m²|ph[òo]ng|pn|usd|цена|месяц|мес|депозит)(?:$|[^\p{L}\p{N}_])|\$/iu;
const COMMISSION_WORD_RE =
  /\b(?:hh|hoa\s*h[ồo]ng|ph[íi]\s*mg|m[ôo]i\s*gi[ớo]i|ctv|c[ộo]ng\s*t[áa]c\s*vi[êe]n|saler|broker|commission|comm)\b/i;
const INLINE_COMMISSION_RE =
  /[,;\-–—(\s]*(?:hh|hoa\s*h[ồo]ng|ph[íi]\s*mg|m[ôo]i\s*gi[ớo]i|chia\s*50\s*[\/-]\s*50|share\s*50%?|c[ắa]t\s*50%?|comm(?:ission)?)\b[^)\n]*\)?/gi;
const AGENT_COLLAB_RE =
  /\b(?:ace|ae|anh\s*ch[ịi]\s*em)\b.*\b(?:kh[áa]ch|k[ếe]t\s*h[ợo]p|g[ửu]i|ch[ốo]t|b[áa]n|thu[êe])\b|\b(?:chia\s*50\s*[\/-]\s*50|share\s*50|k[ếe]t\s*h[ợo]p\s*50)\b/i;
const INTERNAL_CODE_LINE_RE =
  /^[\s\-–—•*([\u2022]*(?:m[ãa]\s*c[ăa]n|m[ãa]\s*sp|msp|m[ãa]\s*s[ảa]n\s*ph[ẩa]m|code|id\s*c[ăa]n|код\s*квартиры|код\s*объекта)\s*[:\-]/i;
const STANDALONE_CODE_LINE_RE =
  /^[\s\-–—➖•*·]*[A-Z]{2,6}(?:-[A-Z0-9]{2,12}|[A-Z0-9]*\d[A-Z0-9]*)$/;
const BARE_CONTACT_HEADER_RE =
  /^[\s☎️📞📱\uFE0F\-–—•*·]*(?:li[êe]n\s*h[ệe]|lh|contact|hotline)[:\s]*$/iu;
const AGENCY_TAG_PREFIX_RE =
  /^([\s\p{Extended_Pictographic}\uFE0F\-–—•*·]*)(?:lvcc|hcc|bds|ctv)(?=$|[^\p{L}\p{N}_])\s*/iu;
const CONTACT_LINE_RE =
  /(?:zalo|lh|li[êe]n\s*h[ệe]|contact|call|hotline|s[đd]t|ib|inbox)[:\s]*\+?\d[\d\s.-]{7,}/i;
const PHONE_ONLY_RE = /^[\s\-–—•*+]*(?:\+?84|0)[\d\s.-]{8,12}$/;
const RU_COMMISSION_LINE_RE =
  /(?:^|[^\p{L}\p{N}_])(?:комисси[яиюей]|агентск\p{L}*|брокерск\p{L}*|ри[эе]лторск\p{L}*|код\s*квартиры)/iu;
const RU_INLINE_COMMISSION_RE =
  /[,;\-–—(\s]*(?:комисси[яиюей]|агентск\p{L}*|брокерск\p{L}*)[^)\n]*\)?/giu;

/**
 * Очистка ИСХОДНОГО вьетнамского/английского текста ДО перевода для клиентского поста:
 * - удаляет строки с комиссией/агентскими/коллегами (HH, hoa hồng, phí MG, CTV, ACE, chia 50/50);
 * - удаляет внутренние коды квартир (Mã căn: ..., короткий тег в шапке вроде "Hcc");
 * - удаляет телефоны и контакты вьетнамцев;
 * - если комиссия в ОДНОЙ строке с ценой — вырезает только хвост про комиссию, цену сохраняет!
 */
export function cleanClientSourceText(text) {
  const rawLines = String(text || '').split(/\r?\n/);
  const result = [];

  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      result.push('');
      continue;
    }

    // Короткий агентский тег на самой первой непустой строке (например "Hcc", "Bds", "Ctv" или "🍁 lvcc ( Có Sẵn )")
    if (result.every((l) => !l.trim()) && rawLines.length > 1) {
      if (/^[A-Za-z]{2,5}$/.test(trimmed)) {
        continue;
      }
      if (AGENCY_TAG_PREFIX_RE.test(line)) {
        line = line.replace(AGENCY_TAG_PREFIX_RE, '$1').replace(/[ \t]{2,}/g, ' ').trim();
        if (!line) continue;
      }
    }

    if (INTERNAL_CODE_LINE_RE.test(trimmed)) continue;
    if (STANDALONE_CODE_LINE_RE.test(trimmed)) continue;
    if (BARE_CONTACT_HEADER_RE.test(trimmed)) continue;
    if (CONTACT_LINE_RE.test(trimmed) || PHONE_ONLY_RE.test(trimmed)) continue;

    const hasPriceInfo = PRICE_INFO_RE.test(trimmed);
    const hasComm = COMMISSION_WORD_RE.test(trimmed) || AGENT_COLLAB_RE.test(trimmed);

    if (hasComm) {
      if (!hasPriceInfo) {
        continue;
      }
      // На одной строке с ценой — вырезаем только часть про комиссию
      line = line
        .replace(INLINE_COMMISSION_RE, '')
        .replace(/[,;\-–—\s]+$/g, '')
        .trim();
      if (!line || line === '-') continue;
    }

    line = line.replace(/\b(?:\+?84|0)\d{8,10}\b/g, '').replace(/[ \t]{2,}/g, ' ').trimEnd();
    if (!line.trim()) continue;
    result.push(line);
  }

  return result.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Контрольная очистка ПЕРЕВЕДЁННОГО русского текста для клиентского поста.
 */
export function cleanClientTranslatedText(text) {
  const rawLines = String(text || '').split(/\r?\n/);
  const result = [];

  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      result.push('');
      continue;
    }
    if (INTERNAL_CODE_LINE_RE.test(trimmed)) continue;
    if (CONTACT_LINE_RE.test(trimmed) || PHONE_ONLY_RE.test(trimmed)) continue;

    if (RU_COMMISSION_LINE_RE.test(trimmed) || COMMISSION_WORD_RE.test(trimmed)) {
      if (!PRICE_INFO_RE.test(trimmed)) {
        continue;
      }
      line = line
        .replace(RU_INLINE_COMMISSION_RE, '')
        .replace(INLINE_COMMISSION_RE, '')
        .replace(/[,;\-–—\s]+$/g, '')
        .trim();
      if (!line || line === '-') continue;
    }

    line = line.replace(/\b(?:\+?84|0)\d{8,10}\b/g, '').replace(/[ \t]{2,}/g, ' ').trimEnd();
    if (!line.trim()) continue;
    result.push(line);
  }

  return result.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripContactsForClient(text) {
  return cleanClientTranslatedText(cleanClientSourceText(text));
}

export function expandShorthandForFallback(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/(^|[^\p{L}\p{N}_])(\d+)\s*PN(?=$|[^\p{L}\p{N}_])/giu, '$1$2 phòng ngủ')
        .replace(/(^|[^\p{L}\p{N}_])(\d+)\s*WC(?=$|[^\p{L}\p{N}_])/giu, '$1$2 nhà vệ sinh')
        .replace(/(^|[^\p{L}\p{N}_])full\s*NT(?=$|[^\p{L}\p{N}_])/giu, '$1full nội thất')
        .replace(
          /cọc\s*(\d+)\s*(?:[-–—,]\s*)?thanh\s*toán\s*(\d+)/giu,
          'đặt cọc $1 tháng, thanh toán $2 tháng'
        )
        .replace(/(^|[^\p{L}\p{N}_])HĐ(?=$|[^\p{L}\p{N}_])/gu, '$1Hợp đồng')
        .replace(/(^|[^\p{L}\p{N}_])(\d+(?:[.,]\d+)?)\s*tr(?=$|[^\p{L}\p{N}_])/giu, '$1$2 triệu')
        .replace(/(^|[^\p{L}\p{N}_])bao\s*phí(?=$|[^\p{L}\p{N}_])/giu, '$1bao gồm phí quản lý')
        .replace(/(^|[^\p{L}\p{N}_])(?<!đang\s)trống\s+sẵn(?=$|[^\p{L}\p{N}_])/giu, '$1căn hộ đang trống sẵn')
        .replace(/(^|[^\p{L}\p{N}_])(?<!căn\s+hộ\s)đang\s+trống(?=$|[^\p{L}\p{N}_])/giu, '$1căn hộ đang trống')
    )
    .join('\n');
}

let ollamaAvailabilityCache = { ok: null, checkedAt: 0 };

async function isOllamaReachableCached(config) {
  const now = Date.now();
  if (ollamaAvailabilityCache.ok !== null && now - ollamaAvailabilityCache.checkedAt < 60000) {
    return ollamaAvailabilityCache.ok;
  }
  const health = await checkOllamaHealth(config);
  ollamaAvailabilityCache = { ok: health.ok && health.hasModel, checkedAt: now };
  return ollamaAvailabilityCache.ok;
}

async function translateWithOllama({ rawText, notes, defaultCity, config }) {
  const combined = notes ? `${rawText}\n\nПримечания:\n${notes}` : rawText;
  const srcLines = combined.split(/\r?\n/);
  const numbered = srcLines
    .map((line, i) => (line.trim() ? `[${i + 1}] ${line}` : `[${i + 1}]`))
    .join('\n');

  const prompt = [
    'Переведи КАЖДУЮ строку с вьетнамского/английского на русский язык.',
    'СТРОГО сохраняй номера [1], [2], ... — ровно по одной строке на каждый номер, ничего не объединяй и не добавляй.',
    'Словарь недвижимости Вьетнама:',
    '- máy giặt riêng = отдельная стиральная машина (НЕ посудомоечная!)',
    '- rác = вывоз мусора (НЕ туалет!)',
    '- phòng ngủ / PN = спальня',
    '- WC = санузел',
    '- full nội thất / full NT = полностью меблирована',
    '- cọc = депозит, thanh toán = оплата',
    '- bao phí = включены коммунальные/управление',
    '- tr / triệu = млн VND',
    '- Nha Trang = Нячанг, Hà Quang 2 = Ха Куанг 2, Đà Nẵng = Дананг',
    'НЕ меняй цифры и цены (12.000.000 остаётся 12.000.000).',
    '',
    numbered,
  ].join('\n');

  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.ollamaModel,
      stream: false,
      keep_alive: config.ollamaKeepAlive || '2m',
      messages: [{ role: 'user', content: prompt }],
      options: { temperature: 0.1 },
    }),
    signal: AbortSignal.timeout(45000),
  });

  if (!res.ok) {
    throw new Error(`Ollama HTTP ${res.status}`);
  }
  const data = await res.json();
  const content = String(data?.message?.content || '').trim();
  if (!content) {
    throw new Error('Ollama returned empty response');
  }

  const lineMap = new Map();
  for (const outLine of content.split(/\r?\n/)) {
    const match = outLine.match(/^\s*\[(\d+)\]\s*(.*)$/);
    if (match) {
      lineMap.set(Number.parseInt(match[1], 10), match[2]);
    }
  }

  const reconstructed =
    lineMap.size >= Math.ceil(srcLines.filter((l) => l.trim()).length * 0.6)
      ? srcLines
          .map((orig, i) => {
            if (!orig.trim()) return '';
            const tr = lineMap.get(i + 1);
            return tr !== undefined ? tr : orig;
          })
          .join('\n')
          .trim()
      : content;

  return {
    internalText: reconstructed,
    clientText: stripContactsForClient(reconstructed),
    locationQuery: extractLocationCandidate(combined, defaultCity),
    engine: `ollama (${config.ollamaModel})`,
  };
}

async function translateWithGemini({ rawText, notes, defaultCity, config }) {
  if (!config.geminiApiKey) {
    throw new Error('GEMINI_API_KEY not configured');
  }
  const prompt = buildPrompt({ rawText, notes, defaultCity });
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    throw new Error(`Gemini HTTP ${res.status}`);
  }
  const data = await res.json();
  const content = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = safeParseJsonResult(content, defaultCity, rawText);
  if (!parsed) {
    throw new Error('Gemini returned non-JSON response');
  }
  return { ...parsed, engine: `gemini (${config.geminiModel})` };
}

async function translateWithGoogleGtx({ rawText, notes, defaultCity }) {
  const combined = notes ? `${rawText}\n\nПримечания:\n${notes}` : rawText;
  // Сначала очищаем исходник от комиссии, контактов, Hcc и Mã căn — чтобы в клиентский пост не просочилось лишнее
  const clientSource = cleanClientSourceText(combined) || combined;
  const prepared = expandShorthandForFallback(clientSource);
  const url = new URL('https://translate.googleapis.com/translate_a/single');
  url.searchParams.set('client', 'gtx');
  url.searchParams.set('sl', 'auto');
  url.searchParams.set('tl', 'ru');
  url.searchParams.set('dt', 't');
  url.searchParams.set('q', prepared);

  const res = await fetch(url.toString(), { signal: AbortSignal.timeout(12000) });
  if (!res.ok) {
    throw new Error(`Google GTX HTTP ${res.status}`);
  }
  const data = await res.json();
  const translated = Array.isArray(data?.[0])
    ? data[0].map((chunk) => chunk?.[0] || '').join('').trim()
    : '';
  if (!translated) {
    throw new Error('Google GTX returned empty translation');
  }
  const cleanClient = cleanClientTranslatedText(translated);
  return {
    internalText: translated,
    clientText: cleanClient,
    locationQuery: extractLocationCandidate(combined, defaultCity),
    engine: 'google_gtx',
  };
}

export async function translateListing({ rawText, notes = '', defaultCity = 'Da Nang', config }) {
  const text = String(rawText || '').trim();
  if (!text && !notes) {
    return {
      internalText: '(Нет текста для перевода)',
      clientText: '',
      locationQuery: defaultCity,
      engine: 'none',
    };
  }

  const mode = config.translatorMode || 'auto';
  const attempts = [];

  if (mode === 'ollama') {
    attempts.push(() => translateWithOllama({ rawText: text, notes, defaultCity, config }));
  } else if (mode === 'gemini') {
    attempts.push(() => translateWithGemini({ rawText: text, notes, defaultCity, config }));
  } else if (mode === 'google_gtx') {
    attempts.push(() => translateWithGoogleGtx({ rawText: text, notes, defaultCity }));
  } else {
    // В auto режиме google_gtx стоит первым: он точно сохраняет все переносы строк и списки "- " 1-в-1,
    // не искажает цифры и не нагружает ноутбук (в отличие от локальной 3B-модели).
    attempts.push(() => translateWithGoogleGtx({ rawText: text, notes, defaultCity }));
    if (config.geminiApiKey) {
      attempts.push(() => translateWithGemini({ rawText: text, notes, defaultCity, config }));
    }
    if (await isOllamaReachableCached(config)) {
      attempts.push(() => translateWithOllama({ rawText: text, notes, defaultCity, config }));
    }
  }

  let lastErr = null;
  for (const fn of attempts) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(`Не удалось перевести объявление: ${lastErr?.message || 'неизвестная ошибка'}`);
}

export async function checkOllamaHealth(config) {
  try {
    const res = await fetch(`${config.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { ok: false, models: [] };
    const data = await res.json();
    const models = Array.isArray(data?.models) ? data.models.map((m) => m.name) : [];
    const hasModel = models.some((m) => m.startsWith(config.ollamaModel.split(':')[0]));
    return { ok: true, models, hasModel };
  } catch {
    return { ok: false, models: [], hasModel: false };
  }
}
