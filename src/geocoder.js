// Приблизительные центры основных городов Вьетнама для проверки адекватности геокодинга
export const VIETNAM_BOUNDS = {
  minLat: 8.1,
  maxLat: 23.5,
  minLon: 102.1,
  maxLon: 109.6,
};

export const VIETNAM_CITY_CENTERS = {
  'da nang': { lat: 16.0544, lon: 108.2022, name: 'Da Nang' },
  'đà nẵng': { lat: 16.0544, lon: 108.2022, name: 'Da Nang' },
  'дананг': { lat: 16.0544, lon: 108.2022, name: 'Da Nang' },
  'nha trang': { lat: 12.2388, lon: 109.1967, name: 'Nha Trang' },
  'нячанг': { lat: 12.2388, lon: 109.1967, name: 'Nha Trang' },
  'ho chi minh': { lat: 10.8231, lon: 106.6297, name: 'Ho Chi Minh City' },
  'hcmc': { lat: 10.8231, lon: 106.6297, name: 'Ho Chi Minh City' },
  'sai gon': { lat: 10.8231, lon: 106.6297, name: 'Ho Chi Minh City' },
  'хошимин': { lat: 10.8231, lon: 106.6297, name: 'Ho Chi Minh City' },
  'hanoi': { lat: 21.0285, lon: 105.8542, name: 'Hanoi' },
  'ha noi': { lat: 21.0285, lon: 105.8542, name: 'Hanoi' },
  'hà nội': { lat: 21.0285, lon: 105.8542, name: 'Hanoi' },
  'ханой': { lat: 21.0285, lon: 105.8542, name: 'Hanoi' },
  'phu quoc': { lat: 10.2899, lon: 103.984, name: 'Phu Quoc' },
  'фукуок': { lat: 10.2899, lon: 103.984, name: 'Phu Quoc' },
  'hoi an': { lat: 15.8801, lon: 108.338, name: 'Hoi An' },
  'хойан': { lat: 15.8801, lon: 108.338, name: 'Hoi An' },
  'vung tau': { lat: 10.346, lon: 107.0843, name: 'Vung Tau' },
  'dalat': { lat: 11.9404, lon: 108.4583, name: 'Da Lat' },
  'da lat': { lat: 11.9404, lon: 108.4583, name: 'Da Lat' },
  'hai phong': { lat: 20.8449, lon: 106.6881, name: 'Hai Phong' },
};

let lastNominatimRequestAt = 0;

export function isWithinVietnam(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= VIETNAM_BOUNDS.minLat &&
    lat <= VIETNAM_BOUNDS.maxLat &&
    lon >= VIETNAM_BOUNDS.minLon &&
    lon <= VIETNAM_BOUNDS.maxLon
  );
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function getCityCenter(cityName) {
  if (!cityName) return null;
  const key = String(cityName).trim().toLowerCase();
  for (const [k, v] of Object.entries(VIETNAM_CITY_CENTERS)) {
    if (key.includes(k)) return v;
  }
  return null;
}

export function buildGoogleMapsSearchUrl(query) {
  const encoded = encodeURIComponent(String(query || '').trim());
  return `https://www.google.com/maps/search/?api=1&query=${encoded}`;
}

function cleanCandidateLine(line) {
  let cleaned = String(line || '')
    .replace(/^[\s\-–—•*·📍🏠🗺\uFE0F📌🔹▪️]+/u, '')
    .replace(
      /^(?:địa\s*chỉ|dia\s*chi|vị\s*trí|vi\s*tri|khu\s*vực|khu\s*vuc|location|address|d\/c|đ\/c)\s*[:\-–—•*]*/i,
      ''
    )
    .replace(/^[:\s\-–—•*]+/, '')
    .replace(/\s*\([^)]*(?:gần|gan|cách|cach|biển|bien|chợ|cho|trung\s*tâm|view)[^)]*\)/giu, '')
    .replace(/\s+/g, ' ')
    .replace(/,\s*ph[íi]a\s*(?:nam|b[ắa]c|[đd][ôo]ng|t[âa]y)(?:\s*,\s*|\s+)/gi, ', ')
    .replace(/,\s*ph[íi]a\s*(?:nam|b[ắa]c|[đd][ôo]ng|t[âa]y)\s*$/gi, '')
    .replace(/,\s*,+/g, ',')
    .replace(/[,\s]+$/, '')
    .trim();

  const withoutTrailingProximity = cleaned
    .replace(/,?\s*(?:gần|cách)(?=$|[^\p{L}\p{N}_]).*$/iu, '')
    .replace(/[,\s]+$/, '')
    .trim();
  if (withoutTrailingProximity) {
    cleaned = withoutTrailingProximity;
  }

  return cleaned;
}

const KNOWN_COMPLEXES_RE =
  /(?:hà\s*quang\s*\d*|ha\s*quang\s*\d*|mỹ\s*gia|my\s*gia|vĩnh\s*điềm\s*trung|vinh\s*diem\s*trung|vcn\s*phước\s*(?:hải|long)|vcn\s*phuoc\s*(?:hai|long)|an\s*viên|an\s*vien|gold\s*coast|oceanus|mường\s*thanh|muong\s*thanh|panorama|scenia\s*bay|napoleon|virgo|maple|hud\s*building|vinhomes(?:\s+[\p{L}\d]+){1,2}|masteri(?:\s+[\p{L}\d]+){1,2}|monarchy|hiyori|altara|azura|an\s*thượng\s*\d*|an\s*thuong\s*\d*|mỹ\s*an|my\s*an|thảo\s*điền|thao\s*dien|phú\s*mỹ\s*hưng|phu\s*my\s*hung)/iu;

const EXPLICIT_LOCATION_LINE_RE =
  /^[\s\-–—•*·🔹▪️]*(?:📍|🗺\uFE0F?|📌|(?:địa\s*chỉ|dia\s*chi|vị\s*trí|vi\s*tri|khu\s*vực|khu\s*vuc|location|address|d\/c|đ\/c)\s*[:\-–—]|(?:đường|duong|đ\.)\s+)/iu;

const STREET_OR_HOUSE_RE =
  /(?:(?:^|[^\p{L}\p{N}_])(?:đường|duong|street)(?:$|[^\p{L}\p{N}_])|(?:^|[^\p{L}\p{N}_])đ\.\s+\p{L}|^\d+[A-Za-z]?(?:\/\d+)?\s+\p{L})/iu;

const MARKETING_NOISE_RE =
  /(?:^gần(?:$|[^\p{L}\p{N}_])|gần\s+trung\s+tâm|tiện\s+ích|đắc\s+địa|thoáng\s+mát|an\s+ninh)/iu;

/**
 * Извлекает адрес/ЖК/район из вьетнамского объявления и гарантированно добавляет город.
 */
export function extractLocationCandidate(text, defaultCity = 'Nha Trang') {
  const raw = String(text || '');
  if (!raw.trim()) return defaultCity;

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const explicitLines = lines
    .filter((l) => EXPLICIT_LOCATION_LINE_RE.test(l))
    .map((l) => cleanCandidateLine(l))
    .filter(Boolean);
  let candidate = '';

  // 1. Сначала ищем явную строку с улицей или номером дома
  const streetLine = explicitLines.find((cleaned) => STREET_OR_HOUSE_RE.test(cleaned));
  if (streetLine) {
    candidate = streetLine;
  }

  // 2. Затем ищем конкретный ЖК / известный микрорайон (например "Hà Quang 2" точнее, чем "Phía Nam Nha Trang")
  if (!candidate) {
    const complexMatch = raw.match(KNOWN_COMPLEXES_RE);
    if (complexMatch) {
      candidate = complexMatch[0].replace(/\s+/g, ' ').trim();
    }
  }

  // 3. Если ЖК не найден — берём явную строку локации, исключая маркетинговые фразы
  if (!candidate) {
    const explicit = explicitLines.find((cleaned) => !MARKETING_NOISE_RE.test(cleaned));
    if (explicit) {
      candidate = explicit;
    }
  }

  // 4. Fallback — административный район / квартал (включая районы Нячанга)
  if (!candidate) {
    const districtMatch = raw.match(
      /(?:^|[^\p{L}\p{N}_])(phường|phuong|quận|quan|district|ward|sơn\s*trà|son\s*tra|ngũ\s*hành\s*sơn|ngu\s*hanh\s*son|hải\s*châu|hai\s*chau|bình\s*thạnh|binh\s*thanh|tây\s*hồ|tay\s*ho|phước\s*long|phuoc\s*long|phước\s*hải|phuoc\s*hai|phước\s*hòa|phuoc\s*hoa|vĩnh\s*hải|vinh\s*hai|vĩnh\s*hòa|vinh\s*hoa|vĩnh\s*ngọc|vinh\s*ngoc|vĩnh\s*thạnh|vinh\s*thanh|vĩnh\s*thái|vinh\s*thai|vĩnh\s*nguyên|vinh\s*nguyen|lộc\s*thọ|loc\s*tho|tân\s*lập|tan\s*lap|xương\s*huân|xuong\s*huan|vạn\s*thắng|van\s*thang|bãi\s*cháy|tân\s*mỹ)(?=$|[^\p{L}\p{N}_])/iu
    );
    if (districtMatch) {
      candidate = districtMatch[1].replace(/\s+/g, ' ').trim();
    }
  }

  if (!candidate) {
    return defaultCity;
  }

  // Убираем лишние хвосты про цену/телефоны
  candidate = candidate.split(/[;|•]/)[0].replace(/[,\s]+$/, '').trim();
  if (candidate.length > 90) {
    candidate = candidate.slice(0, 90).replace(/[,\s]+$/, '').trim();
  }

  const cityLower = defaultCity.toLowerCase();
  const hasCity = Object.keys(VIETNAM_CITY_CENTERS).some((c) => candidate.toLowerCase().includes(c));
  if (!hasCity && !candidate.toLowerCase().includes(cityLower)) {
    candidate = `${candidate}, ${defaultCity}`;
  }
  return candidate;
}

/**
 * Готовит строку запроса для Google Maps Search:
 * для вьетнамских улиц без номера дома автоматически подставляет "1 ",
 * чтобы поиск Google Maps находил улицу вместо пустого результата.
 */
export function formatMapsSearchQuery(rawQuery) {
  let q = String(rawQuery || '').replace(/\s+/g, ' ').trim();
  if (!q) return '';

  const hasHouseNumber = /^(?:số\s*)?\d+[A-Za-z]?(?:\/\d+)*\s+/iu.test(q);
  if (!hasHouseNumber) {
    const streetMatch = q.match(/^(?:đường|duong|đ\.|d\.|street|st\.)\s+(.+)$/iu);
    if (streetMatch) {
      const rest = streetMatch[1].trim();
      if (/^(?:số|so)(?:$|[^\p{L}\p{N}_])|^\d/iu.test(rest)) {
        q = `1 Đường ${rest}`;
      } else {
        q = `1 ${rest}`;
      }
    }
  }

  if (!q.toLowerCase().includes('vietnam')) {
    q = `${q}, Vietnam`;
  }
  return q;
}

/**
 * Быстрое синхронное формирование безопасной ссылки Google Maps без сетевых запросов к Nominatim.
 */
export function buildSafeLocation(rawQuery, defaultCity = 'Nha Trang') {
  const query = String(rawQuery || '').trim() || defaultCity;
  return {
    query,
    mapsUrl: buildGoogleMapsSearchUrl(formatMapsSearchQuery(query)),
    lat: null,
    lon: null,
    displayName: null,
    confidence: 'search_only',
  };
}

/**
 * Безопасный геокодинг для Вьетнама с проверкой bounding box и радиуса от города (<= 60 км).
 * Никогда не бросает исключение — всегда возвращает хотя бы валидную ссылку поиска Google Maps.
 */
export async function geocodeVietnamLocation(rawQuery, defaultCity = 'Da Nang', options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const maxCityDistanceKm = options.maxCityDistanceKm ?? 60;
  const query = String(rawQuery || '').trim() || defaultCity;

  const fullQuery = query.toLowerCase().includes('vietnam') ? query : `${query}, Vietnam`;
  const mapsUrl = buildGoogleMapsSearchUrl(fullQuery);
  const cityCenter = getCityCenter(defaultCity);

  const tryNominatim = async (q) => {
    // Соблюдаем политику Nominatim: не чаще 1 запроса/сек (skipDelay для unit-тестов)
    if (!options.skipDelay) {
      const waitMs = Math.max(0, 1100 - (Date.now() - lastNominatimRequestAt));
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      lastNominatimRequestAt = Date.now();
    }

    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('q', q);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '3');
    url.searchParams.set('countrycodes', 'vn');

    const res = await fetchFn(url.toString(), {
      headers: {
        'User-Agent': 'ZaloTgRealtorHelper/1.0 (local personal assistant)',
        'Accept-Language': 'vi,en,ru',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const items = await res.json();
    if (!Array.isArray(items) || items.length === 0) return null;

    for (const item of items) {
      const lat = Number.parseFloat(item.lat);
      const lon = Number.parseFloat(item.lon);
      if (!isWithinVietnam(lat, lon)) continue;
      if (cityCenter && haversineKm(lat, lon, cityCenter.lat, cityCenter.lon) > maxCityDistanceKm) {
        continue;
      }
      return {
        lat,
        lon,
        displayName: item.display_name || q,
      };
    }
    return null;
  };

  try {
    const exact = await tryNominatim(fullQuery);
    if (exact) {
      return {
        query,
        mapsUrl: `https://www.google.com/maps/search/?api=1&query=${exact.lat},${exact.lon}`,
        lat: exact.lat,
        lon: exact.lon,
        displayName: exact.displayName,
        confidence: 'exact',
      };
    }

    // Fallback: пробуем по району (часть после запятой или город по умолчанию)
    const parts = query.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const districtFallback = `${parts.slice(1).join(', ')}, Vietnam`;
      const districtMatch = await tryNominatim(districtFallback);
      if (districtMatch) {
        return {
          query,
          mapsUrl: buildGoogleMapsSearchUrl(fullQuery),
          lat: districtMatch.lat,
          lon: districtMatch.lon,
          displayName: districtMatch.displayName,
          confidence: 'area',
        };
      }
    }
  } catch {
    // Тихо откатываемся к ссылке поиска Google Maps
  }

  return {
    query,
    mapsUrl,
    lat: null,
    lon: null,
    displayName: null,
    confidence: 'search_only',
  };
}
