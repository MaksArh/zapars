const TELEGRAPH_API = 'https://api.telegra.ph';

export async function ensureTelegraphToken(db) {
  const existing = db.getSetting('telegraph_access_token');
  if (existing) return existing;

  const res = await fetch(`${TELEGRAPH_API}/createAccount`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      short_name: 'RealtorHelper',
      author_name: 'Каталог недвижимости',
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    throw new Error(`Telegraph createAccount HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.ok || !data?.result?.access_token) {
    throw new Error(`Telegraph createAccount error: ${data?.error || 'unknown'}`);
  }
  db.setSetting('telegraph_access_token', data.result.access_token);
  return data.result.access_token;
}

/**
 * Загружает фото в ImgBB (Telegram отключил telegra.ph/upload).
 */
export async function uploadPhotoToImgBB(buffer, apiKey) {
  if (!apiKey || !buffer) return null;
  const form = new URLSearchParams();
  form.set('image', buffer.toString('base64'));

  const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data?.data?.url || null;
}

/**
 * Создаёт Telegraph-страницу (Instant View) с чистым текстом, геометкой и (если задан IMGBB_API_KEY) фото.
 */
export async function createTelegraphListingPage({ db, listing, photoBuffers = [], config }) {
  const accessToken = await ensureTelegraphToken(db);

  const clientText = (listing.translated_client || listing.translated_internal || listing.raw_text || '').trim();
  const titleBase = listing.location_query ? `Объект ${listing.location_query}` : 'Объект недвижимости';
  const title = `${titleBase} (${listing.id})`.slice(0, 120);

  const content = [];

  if (clientText) {
    const paragraphs = clientText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    for (const para of paragraphs) {
      const children = [];
      const lines = para.split(/\r?\n/);
      lines.forEach((line, idx) => {
        children.push(line);
        if (idx < lines.length - 1) children.push({ tag: 'br' });
      });
      content.push({ tag: 'p', children });
    }
  }

  if (listing.location_maps_url) {
    content.push({
      tag: 'p',
      children: [
        '📍 ',
        {
          tag: 'a',
          attrs: { href: listing.location_maps_url },
          children: [
            listing.location_query
              ? `Открыть на Google Maps (${listing.location_query})`
              : 'Открыть на Google Maps',
          ],
        },
      ],
    });
  }

  let uploadedCount = 0;
  if (config.imgbbApiKey && photoBuffers.length > 0) {
    for (const buf of photoBuffers) {
      try {
        const url = await uploadPhotoToImgBB(buf, config.imgbbApiKey);
        if (url) {
          content.push({
            tag: 'figure',
            children: [{ tag: 'img', attrs: { src: url } }],
          });
          uploadedCount++;
        }
      } catch {
        // Пропускаем отдельное проблемное фото
      }
    }
  }

  content.push({
    tag: 'p',
    children: [{ tag: 'em', children: [`Код объекта: #${listing.id}`] }],
  });

  const res = await fetch(`${TELEGRAPH_API}/createPage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      access_token: accessToken,
      title,
      author_name: 'Каталог недвижимости',
      content,
      return_content: false,
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Telegraph createPage HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.ok || !data?.result?.url) {
    throw new Error(`Telegraph createPage error: ${data?.error || 'unknown'}`);
  }

  return {
    url: data.result.url,
    hasPhotos: uploadedCount > 0,
    uploadedCount,
  };
}
