import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanClientSourceText,
  cleanClientTranslatedText,
  expandShorthandForFallback,
} from '../src/translator.js';

test('cleanClientSourceText strips agency header, unit code, commission lines, and contacts', () => {
  const input = [
    'Hcc',
    'Cho thuê căn hộ 1 phòng ngủ Hà Quang 2',
    '- Khu vực: Phía Nam Nha Trang',
    '- Mã căn: KKL-202',
    '- Diện tích: 40m2 full nội thất',
    '- Giá: 12tr/tháng, HH 1 tháng',
    'Phí MG chia 50/50 cho ACE có khách kết hợp',
    'HH 50% cọc 1',
    'LH Zalo: 0912345678',
  ].join('\n');

  const cleaned = cleanClientSourceText(input);
  assert.doesNotMatch(cleaned, /^Hcc$/m);
  assert.doesNotMatch(cleaned, /KKL-202/);
  assert.doesNotMatch(cleaned, /Phí MG/i);
  assert.doesNotMatch(cleaned, /0912345678/);
  assert.doesNotMatch(cleaned, /\bHH\b/i);
  assert.match(cleaned, /^- Giá: 12tr\/tháng$/m);
  assert.match(cleaned, /Cho thuê căn hộ 1 phòng ngủ Hà Quang 2/);
  assert.match(cleaned, /- Khu vực: Phía Nam Nha Trang/);
  assert.match(cleaned, /- Diện tích: 40m2 full nội thất/);
});

test('cleanClientTranslatedText removes leftover Russian commission clauses while keeping price and bullets', () => {
  const input = [
    'Аренда квартиры с 1 спальней в Ха Куанг 2',
    '- Код квартиры: KKL-202',
    '- Площадь: 40м2',
    '- Цена: 12 млн/мес, комиссия 50%',
    'Брокерские 50/50 коллегам',
    '- Контракт: 3-6 месяцев',
  ].join('\n');

  const cleaned = cleanClientTranslatedText(input);
  assert.doesNotMatch(cleaned, /KKL-202/);
  assert.doesNotMatch(cleaned, /комисси/i);
  assert.doesNotMatch(cleaned, /Брокерские/i);
  assert.match(cleaned, /^- Цена: 12 млн\/мес$/m);
  assert.match(cleaned, /- Контракт: 3-6 месяцев/);
});

test('cleanClientSourceText strips parenthesized Msp unit codes', () => {
  const input = [
    'Đang trống!',
    'Giá thuê: 11.000.000 VND/tháng',
    '(Msp: BHA-022)',
    'Cho thuê căn hộ 1 phòng ngủ',
  ].join('\n');

  const cleaned = cleanClientSourceText(input);
  assert.doesNotMatch(cleaned, /BHA-022/);
  assert.doesNotMatch(cleaned, /Msp:/i);
  assert.match(cleaned, /Giá thuê: 11\.000\.000 VND\/tháng/);
});

test('cleanClientSourceText strips standalone apartment codes, bare Liên hệ headers, and emoji+lvcc prefix', () => {
  const input = [
    '🍁 lvcc ( Có Sẵn )',
    'Cho thuê căn hộ Studio Cồn Tân Lập Nha Trang',
    '➖CHTCTL02',
    '➖CHKMTPNTG02',
    'CH-NPL',
    '☎️Liên hệ',
    'Giá thuê: 10 triệu / tháng',
  ].join('\n');

  const cleaned = cleanClientSourceText(input);
  assert.doesNotMatch(cleaned, /lvcc/i);
  assert.match(cleaned, /^🍁 \( Có Sẵn \)$/m);
  assert.doesNotMatch(cleaned, /CHTCTL02/);
  assert.doesNotMatch(cleaned, /CHKMTPNTG02/);
  assert.doesNotMatch(cleaned, /^CH-NPL$/m);
  assert.doesNotMatch(cleaned, /Liên hệ/i);
  assert.match(cleaned, /Giá thuê: 10 triệu \/ tháng/);
});

test('expandShorthandForFallback expands abbreviations into pure Vietnamese without Cyrillic', () => {
  const input = [
    '2PN 1wc full NT giá 12tr bao phí',
    'cọc 1 thanh toán 1',
    'Cọc 1 – Thanh toán 1',
    '• HĐ: 3–6 tháng',
    'Trống sẵn - 27/12',
    'Đang trống!',
  ].join('\n');

  const expanded = expandShorthandForFallback(input);
  assert.doesNotMatch(expanded, /[А-Яа-яЁё]/);
  assert.match(expanded, /2 phòng ngủ/);
  assert.match(expanded, /1 nhà vệ sinh/);
  assert.match(expanded, /full nội thất/);
  assert.match(expanded, /12 triệu/);
  assert.match(expanded, /bao gồm phí quản lý/);
  assert.match(expanded, /đặt cọc 1 tháng, thanh toán 1 tháng/);
  assert.match(expanded, /• Hợp đồng: 3–6 tháng/);
  assert.match(expanded, /căn hộ đang trống sẵn/i);
  assert.match(expanded, /căn hộ đang trống!/i);
});
