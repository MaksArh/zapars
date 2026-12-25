import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractLocationCandidate,
  buildGoogleMapsSearchUrl,
  buildSafeLocation,
  isWithinVietnam,
  geocodeVietnamLocation,
} from '../src/geocoder.js';

test('extractLocationCandidate finds Vietnamese address line and appends default city', () => {
  const txt = `
    Căn hộ 2PN view biển siêu đẹp
    📍 Đường An Thượng 29, Mỹ An
    Giá: 14tr/tháng
  `;
  const candidate = extractLocationCandidate(txt, 'Da Nang');
  assert.match(candidate, /An Thượng 29/i);
  assert.match(candidate, /Da Nang/i);
});

test('extractLocationCandidate falls back to default city when no location present', () => {
  assert.equal(extractLocationCandidate('2PN full NT giá 10tr bao phí', 'Nha Trang'), 'Nha Trang');
});

test('extractLocationCandidate prefers known complex and strips leading "- Khu vực:"', () => {
  const nhaTrangListing = `
    Hcc
    Cho thuê căn hộ 1 phòng ngủ Hà Quang 2
    - Khu vực: Phía Nam Nha Trang
    - Giá: 12.000.0000/tháng
  `;
  assert.equal(extractLocationCandidate(nhaTrangListing, 'Nha Trang'), 'Hà Quang 2, Nha Trang');

  const areaOnly = `
    Cho thuê căn hộ 1 phòng ngủ
    - Khu vực: Phía Nam Nha Trang
  `;
  assert.equal(extractLocationCandidate(areaOnly, 'Nha Trang'), 'Phía Nam Nha Trang');
});

test('isWithinVietnam rejects coordinates outside Vietnam', () => {
  assert.equal(isWithinVietnam(16.0544, 108.2022), true); // Da Nang
  assert.equal(isWithinVietnam(55.7558, 37.6173), false); // Moscow
});

test('geocodeVietnamLocation rejects far-away pin and returns safe search URL', async () => {
  const fakeFetch = async () => ({
    ok: true,
    json: async () => [
      // HCMC coords returned for a Da Nang query -> must be rejected by 60km sanity check!
      { lat: '10.8231', lon: '106.6297', display_name: 'Wrong city HCMC' },
    ],
  });

  const result = await geocodeVietnamLocation('An Thuong, Da Nang', 'Da Nang', {
    fetchFn: fakeFetch,
    skipDelay: true,
    maxCityDistanceKm: 60,
  });

  assert.equal(result.lat, null);
  assert.equal(result.lon, null);
  assert.equal(result.confidence, 'search_only');
  assert.equal(result.mapsUrl, buildGoogleMapsSearchUrl('An Thuong, Da Nang, Vietnam'));
});

test('geocodeVietnamLocation accepts valid pin within city radius', async () => {
  const fakeFetch = async () => ({
    ok: true,
    json: async () => [
      { lat: '16.0471', lon: '108.2468', display_name: 'My An, Da Nang, Vietnam' },
    ],
  });

  const result = await geocodeVietnamLocation('My An, Da Nang', 'Da Nang', {
    fetchFn: fakeFetch,
    skipDelay: true,
    maxCityDistanceKm: 60,
  });

  assert.equal(result.confidence, 'exact');
  assert.equal(result.lat, 16.0471);
  assert.equal(result.lon, 108.2468);
  assert.match(result.mapsUrl, /16\.0471,108\.2468/);
});

test('extractLocationCandidate cleans Khu vực and compass phrase in #LNT-001 and ignores marketing lines', () => {
  const lnt001 = `
    Đang trống!
    Giá thuê: 11.000.000 VND/tháng
    (Msp: BHA-022)
    CHO THUÊ CĂN HỘ 1 PHÒNG NGỦ+
    📍Khu vực: Phước Long, phía Nam Nha Trang
    • Vị trí gần trung tâm thành phố, biển, chợ, bệnh viện và đầy đủ tiện ích sinh hoạt
  `;
  assert.equal(extractLocationCandidate(lnt001, 'Nha Trang'), 'Phước Long, Nha Trang');

  const marketingOnly = `
    Cho thuê căn hộ 1 phòng ngủ
    - Ưu điểm: Cửa sổ lớn đón gió cả ngày, vị trí đầy đủ tiện ích xung quanh
    - Giá: 10.000.000/tháng
  `;
  assert.equal(extractLocationCandidate(marketingOnly, 'Nha Trang'), 'Nha Trang');
});

test('buildSafeLocation builds clean Google Maps search URL without Nominatim lookup', () => {
  const loc = buildSafeLocation('Phước Long, Nha Trang', 'Nha Trang');
  assert.equal(
    loc.mapsUrl,
    'https://www.google.com/maps/search/?api=1&query=Ph%C6%B0%E1%BB%9Bc%20Long%2C%20Nha%20Trang%2C%20Vietnam'
  );
  assert.equal(loc.lat, null);
  assert.equal(loc.lon, null);
  assert.equal(loc.confidence, 'search_only');
});

test('extractLocationCandidate strips proximity hints from street lines including abbreviated Đ.', () => {
  assert.equal(
    extractLocationCandidate('📍 Đường Đặng Huy Trứ (gần biển)', 'Nha Trang'),
    'Đường Đặng Huy Trứ, Nha Trang'
  );
  assert.equal(
    extractLocationCandidate('📍 Đ. Đặng Huy Trứ, gần chợ', 'Nha Trang'),
    'Đ. Đặng Huy Trứ, Nha Trang'
  );
});

test('buildSafeLocation prepends "1 " for street-only Vietnamese queries while keeping display label clean', () => {
  const namedStreet = buildSafeLocation('Đường Đặng Huy Trứ, Nha Trang', 'Nha Trang');
  assert.equal(namedStreet.query, 'Đường Đặng Huy Trứ, Nha Trang');
  assert.equal(
    namedStreet.mapsUrl,
    buildGoogleMapsSearchUrl('1 Đặng Huy Trứ, Nha Trang, Vietnam')
  );

  const abbrStreet = buildSafeLocation('Đ. Đặng Huy Trứ, Nha Trang', 'Nha Trang');
  assert.equal(abbrStreet.query, 'Đ. Đặng Huy Trứ, Nha Trang');
  assert.equal(
    abbrStreet.mapsUrl,
    buildGoogleMapsSearchUrl('1 Đặng Huy Trứ, Nha Trang, Vietnam')
  );

  const numberedStreet = buildSafeLocation('Đường số 4, Nha Trang', 'Nha Trang');
  assert.equal(
    numberedStreet.mapsUrl,
    buildGoogleMapsSearchUrl('1 Đường số 4, Nha Trang, Vietnam')
  );

  const withHouseNumber = buildSafeLocation('25 Trần Phú, Nha Trang', 'Nha Trang');
  assert.equal(
    withHouseNumber.mapsUrl,
    buildGoogleMapsSearchUrl('25 Trần Phú, Nha Trang, Vietnam')
  );

  const complex = buildSafeLocation('Hà Quang 2, Nha Trang', 'Nha Trang');
  assert.equal(complex.mapsUrl, buildGoogleMapsSearchUrl('Hà Quang 2, Nha Trang, Vietnam'));

  const ward = buildSafeLocation('Phước Long, Nha Trang', 'Nha Trang');
  assert.equal(ward.mapsUrl, buildGoogleMapsSearchUrl('Phước Long, Nha Trang, Vietnam'));
});
