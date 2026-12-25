import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateChatCode } from './classifier.js';
import { hammingDistance } from './dhash.js';

export function normalizeChatTitle(text) {
  return String(text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class RealtorDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  initSchema() {
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chats (
        zalo_chat_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_group INTEGER NOT NULL DEFAULT 0,
        short_code TEXT NOT NULL UNIQUE,
        next_seq INTEGER NOT NULL DEFAULT 1,
        tg_topic_id INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS listings (
        id TEXT PRIMARY KEY,
        zalo_chat_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        raw_text TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        tg_topic_id INTEGER,
        tg_card_msg_id INTEGER,
        tg_album_msg_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        translated_internal TEXT,
        translated_client TEXT,
        location_query TEXT,
        location_lat REAL,
        location_lon REAL,
        location_maps_url TEXT,
        telegraph_url TEXT,
        FOREIGN KEY (zalo_chat_id) REFERENCES chats(zalo_chat_id)
      );

      CREATE TABLE IF NOT EXISTS listing_photos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        listing_id TEXT NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'photo',
        tg_file_id TEXT,
        tg_msg_id INTEGER,
        dhash TEXT NOT NULL DEFAULT '',
        sha256 TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (listing_id) REFERENCES listings(id)
      );

      CREATE TABLE IF NOT EXISTS processed_messages (
        zalo_msg_id TEXT PRIMARY KEY,
        zalo_chat_id TEXT NOT NULL,
        listing_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tracked_chats (
        pattern TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_listings_chat ON listings(zalo_chat_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_listings_card_msg ON listings(tg_card_msg_id);
      CREATE INDEX IF NOT EXISTS idx_photos_listing ON listing_photos(listing_id);
      CREATE INDEX IF NOT EXISTS idx_photos_dhash ON listing_photos(dhash);
      CREATE INDEX IF NOT EXISTS idx_processed_listing ON processed_messages(listing_id);
    `);

    // Миграция для уже существующих баз данных без колонки media_type
    const cols = this.db.prepare('PRAGMA table_info(listing_photos)').all();
    if (!cols.some((c) => c.name === 'media_type')) {
      this.db.exec("ALTER TABLE listing_photos ADD COLUMN media_type TEXT NOT NULL DEFAULT 'photo'");
    }
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, String(value));
  }

  getChat(zaloChatId) {
    return this.db.prepare('SELECT * FROM chats WHERE zalo_chat_id = ?').get(zaloChatId) || null;
  }

  getOrCreateChat({ zaloChatId, name, isGroup = false }) {
    const existing = this.getChat(zaloChatId);
    const now = Date.now();
    if (existing) {
      if (name && name !== existing.name) {
        this.db
          .prepare('UPDATE chats SET name = ?, is_group = ?, updated_at = ? WHERE zalo_chat_id = ?')
          .run(name, isGroup ? 1 : 0, now, zaloChatId);
        return this.getChat(zaloChatId);
      }
      return existing;
    }

    const codeRows = this.db.prepare('SELECT short_code FROM chats').all();
    const existingCodes = new Set(codeRows.map((r) => r.short_code));
    const shortCode = generateChatCode(name || zaloChatId, existingCodes);

    this.db
      .prepare(
        `INSERT INTO chats (zalo_chat_id, name, is_group, short_code, next_seq, tg_topic_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, NULL, ?, ?)`
      )
      .run(zaloChatId, name || zaloChatId, isGroup ? 1 : 0, shortCode, now, now);

    return this.getChat(zaloChatId);
  }

  setChatTopicId(zaloChatId, tgTopicId) {
    this.db
      .prepare('UPDATE chats SET tg_topic_id = ?, updated_at = ? WHERE zalo_chat_id = ?')
      .run(tgTopicId, Date.now(), zaloChatId);
  }

  allocateListingId(zaloChatId) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const chat = this.db
        .prepare('SELECT short_code, next_seq FROM chats WHERE zalo_chat_id = ?')
        .get(zaloChatId);
      if (!chat) {
        throw new Error(`Chat not found for ID allocation: ${zaloChatId}`);
      }
      const seq = chat.next_seq;
      this.db
        .prepare('UPDATE chats SET next_seq = ?, updated_at = ? WHERE zalo_chat_id = ?')
        .run(seq + 1, Date.now(), zaloChatId);
      this.db.exec('COMMIT;');
      const padded = String(seq).padStart(3, '0');
      return `${chat.short_code}-${padded}`;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  saveListing({
    id,
    zaloChatId,
    senderName,
    senderId,
    rawText = '',
    notes = '',
    tgTopicId = null,
    tgCardMsgId = null,
    tgAlbumMsgIds = [],
    createdAt = Date.now(),
  }) {
    this.db
      .prepare(
        `INSERT INTO listings (
           id, zalo_chat_id, sender_name, sender_id, raw_text, notes,
           tg_topic_id, tg_card_msg_id, tg_album_msg_ids, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        zaloChatId,
        senderName,
        senderId,
        rawText,
        notes,
        tgTopicId,
        tgCardMsgId,
        JSON.stringify(tgAlbumMsgIds),
        createdAt
      );
    return this.getListingById(id);
  }

  updateListingTelegramIds(id, { tgTopicId, tgCardMsgId, tgAlbumMsgIds }) {
    this.db
      .prepare(
        `UPDATE listings
         SET tg_topic_id = ?, tg_card_msg_id = ?, tg_album_msg_ids = ?
         WHERE id = ?`
      )
      .run(tgTopicId ?? null, tgCardMsgId ?? null, JSON.stringify(tgAlbumMsgIds ?? []), id);
  }

  appendNoteToListing(id, noteText) {
    const listing = this.getListingById(id);
    if (!listing) return null;
    const trimmed = String(noteText || '').trim();
    if (!trimmed) return listing;
    const updatedNotes = listing.notes ? `${listing.notes}\n• ${trimmed}` : `• ${trimmed}`;
    this.db.prepare('UPDATE listings SET notes = ? WHERE id = ?').run(updatedNotes, id);
    return this.getListingById(id);
  }

  addPhotoHash({
    listingId,
    mediaType = 'photo',
    tgFileId = null,
    tgMsgId = null,
    dhash = '',
    sha256 = null,
    createdAt = Date.now(),
  }) {
    this.db
      .prepare(
        `INSERT INTO listing_photos (listing_id, media_type, tg_file_id, tg_msg_id, dhash, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(listingId, mediaType, tgFileId, tgMsgId, dhash, sha256, createdAt);
  }

  getListingPhotos(listingId) {
    return this.db
      .prepare('SELECT * FROM listing_photos WHERE listing_id = ? ORDER BY id ASC')
      .all(listingId);
  }

  findDuplicatePhotos(dhashHex, excludeListingId = null, maxDistance = 6) {
    const rows = excludeListingId
      ? this.db
          .prepare(
            `SELECT p.listing_id, p.dhash, p.sha256, p.created_at,
                    l.sender_name, l.tg_topic_id, l.tg_card_msg_id, l.zalo_chat_id,
                    c.name AS chat_name
             FROM listing_photos p
             JOIN listings l ON l.id = p.listing_id
             JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
             WHERE p.media_type = 'photo' AND p.dhash != '' AND p.listing_id != ?`
          )
          .all(excludeListingId)
      : this.db
          .prepare(
            `SELECT p.listing_id, p.dhash, p.sha256, p.created_at,
                    l.sender_name, l.tg_topic_id, l.tg_card_msg_id, l.zalo_chat_id,
                    c.name AS chat_name
             FROM listing_photos p
             JOIN listings l ON l.id = p.listing_id
             JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
             WHERE p.media_type = 'photo' AND p.dhash != ''`
          )
          .all();

    const matches = [];
    for (const row of rows) {
      const dist = hammingDistance(dhashHex, row.dhash);
      if (dist <= maxDistance) {
        matches.push({
          listingId: row.listing_id,
          distance: dist,
          senderName: row.sender_name,
          chatName: row.chat_name,
          zaloChatId: row.zalo_chat_id,
          tgTopicId: row.tg_topic_id,
          tgCardMsgId: row.tg_card_msg_id,
          createdAt: row.created_at,
        });
      }
    }
    return matches;
  }

  normalizeListingRow(row) {
    if (!row) return null;
    let albumIds = [];
    try {
      albumIds = JSON.parse(row.tg_album_msg_ids || '[]');
    } catch {
      albumIds = [];
    }
    return {
      ...row,
      tg_album_msg_ids: albumIds,
    };
  }

  getListingById(id) {
    const cleanId = String(id || '').replace(/^#/, '').trim().toUpperCase();
    const row = this.db
      .prepare(
        `SELECT l.*, c.name AS chat_name, c.short_code AS chat_code, c.is_group AS chat_is_group
         FROM listings l
         JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
         WHERE UPPER(l.id) = ?`
      )
      .get(cleanId);
    return this.normalizeListingRow(row);
  }

  findListingByTgMsgId(tgMsgId) {
    const direct = this.db
      .prepare(
        `SELECT l.*, c.name AS chat_name, c.short_code AS chat_code, c.is_group AS chat_is_group
         FROM listings l
         JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
         WHERE l.tg_card_msg_id = ?`
      )
      .get(tgMsgId);
    if (direct) return this.normalizeListingRow(direct);

    const byPhoto = this.db
      .prepare(
        `SELECT l.*, c.name AS chat_name, c.short_code AS chat_code, c.is_group AS chat_is_group
         FROM listing_photos p
         JOIN listings l ON l.id = p.listing_id
         JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
         WHERE p.tg_msg_id = ?
         LIMIT 1`
      )
      .get(tgMsgId);
    return this.normalizeListingRow(byPhoto);
  }

  getLatestListingInChat(zaloChatId) {
    const row = this.db
      .prepare(
        `SELECT l.*, c.name AS chat_name, c.short_code AS chat_code, c.is_group AS chat_is_group
         FROM listings l
         JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
         WHERE l.zalo_chat_id = ?
         ORDER BY l.created_at DESC
         LIMIT 1`
      )
      .get(zaloChatId);
    return this.normalizeListingRow(row);
  }

  findNeighborListingByTopic(tgTopicId, refTgMsgId, direction = 'up') {
    if (!tgTopicId || !refTgMsgId) return null;
    const isUp = direction !== 'dn';
    const sql = isUp
      ? `SELECT l.*, c.name AS chat_name, c.short_code AS chat_code, c.is_group AS chat_is_group
         FROM listings l
         JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
         WHERE l.tg_topic_id = ? AND l.tg_card_msg_id IS NOT NULL AND l.tg_card_msg_id < ?
         ORDER BY l.tg_card_msg_id DESC
         LIMIT 1`
      : `SELECT l.*, c.name AS chat_name, c.short_code AS chat_code, c.is_group AS chat_is_group
         FROM listings l
         JOIN chats c ON c.zalo_chat_id = l.zalo_chat_id
         WHERE l.tg_topic_id = ? AND l.tg_card_msg_id IS NOT NULL AND l.tg_card_msg_id > ?
         ORDER BY l.tg_card_msg_id ASC
         LIMIT 1`;
    const row = this.db.prepare(sql).get(tgTopicId, refTgMsgId);
    return this.normalizeListingRow(row);
  }

  findListingIdByZaloMsgId(zaloMsgId) {
    if (!zaloMsgId) return null;
    const row = this.db
      .prepare('SELECT listing_id FROM processed_messages WHERE zalo_msg_id = ?')
      .get(zaloMsgId);
    return row ? row.listing_id : null;
  }

  saveTranslation(id, { internalText, clientText, locationQuery = null }) {
    const listing = this.getListingById(id);
    if (!listing) return null;
    // Не перезаписываем уже найденное геокодером точное вьетнамское название (например "Hà Quang 2, Nha Trang")
    const nextLoc = listing.location_query || locationQuery || null;
    this.db
      .prepare(
        `UPDATE listings
         SET translated_internal = ?, translated_client = ?, location_query = ?
         WHERE id = ?`
      )
      .run(internalText ?? null, clientText ?? null, nextLoc, listing.id);
    return this.getListingById(listing.id);
  }

  saveLocation(id, { query, lat = null, lon = null, mapsUrl = null }) {
    this.db
      .prepare(
        `UPDATE listings
         SET location_query = ?, location_lat = ?, location_lon = ?, location_maps_url = ?
         WHERE id = ?`
      )
      .run(query ?? null, lat, lon, mapsUrl, id);
    return this.getListingById(id);
  }

  saveTelegraphUrl(id, url) {
    this.db.prepare('UPDATE listings SET telegraph_url = ? WHERE id = ?').run(url, id);
    return this.getListingById(id);
  }

  isMessageProcessed(zaloMsgId) {
    if (!zaloMsgId) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM processed_messages WHERE zalo_msg_id = ?')
      .get(zaloMsgId);
    return Boolean(row);
  }

  hasProcessedMessagesForChat(zaloChatId) {
    if (!zaloChatId) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM processed_messages WHERE zalo_chat_id = ? LIMIT 1')
      .get(zaloChatId);
    return Boolean(row);
  }

  markMessageProcessed(zaloMsgId, zaloChatId, listingId = null) {
    if (!zaloMsgId) return;
    this.db
      .prepare(
        `INSERT INTO processed_messages (zalo_msg_id, zalo_chat_id, listing_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(zalo_msg_id) DO UPDATE SET listing_id = COALESCE(excluded.listing_id, processed_messages.listing_id)`
      )
      .run(zaloMsgId, zaloChatId, listingId, Date.now());
  }

  listTrackedChats() {
    return this.db
      .prepare('SELECT pattern FROM tracked_chats ORDER BY created_at ASC')
      .all()
      .map((r) => r.pattern);
  }

  addTrackedChat(rawPattern) {
    const norm = normalizeChatTitle(rawPattern);
    if (!norm) {
      return { added: false, pattern: '' };
    }
    const existing = this.listTrackedChats().find((p) => p.toLowerCase() === norm.toLowerCase());
    if (existing) {
      return { added: false, pattern: existing };
    }
    this.db
      .prepare('INSERT INTO tracked_chats (pattern, created_at) VALUES (?, ?)')
      .run(norm, Date.now());
    return { added: true, pattern: norm };
  }

  removeTrackedChat(rawPattern) {
    const norm = normalizeChatTitle(rawPattern);
    if (!norm) {
      return { removed: false, pattern: '' };
    }
    const all = this.listTrackedChats();
    const normLower = norm.toLowerCase();
    let target = all.find((p) => p.toLowerCase() === normLower) || null;
    if (!target) {
      const partial = all.filter((p) => p.toLowerCase().includes(normLower));
      if (partial.length === 1) {
        target = partial[0];
      }
    }
    if (!target) {
      return { removed: false, pattern: norm };
    }
    this.db.prepare('DELETE FROM tracked_chats WHERE pattern = ?').run(target);
    return { removed: true, pattern: target };
  }

  isTitleTracked(title) {
    const normLower = normalizeChatTitle(title).toLowerCase();
    if (!normLower) return false;
    return this.listTrackedChats().some((p) => normLower.includes(normalizeChatTitle(p).toLowerCase()));
  }

  getStats() {
    const chats = this.db.prepare('SELECT COUNT(*) AS count FROM chats').get().count;
    const listings = this.db.prepare('SELECT COUNT(*) AS count FROM listings').get().count;
    const photos = this.db.prepare('SELECT COUNT(*) AS count FROM listing_photos').get().count;
    const messages = this.db.prepare('SELECT COUNT(*) AS count FROM processed_messages').get().count;
    return { chats, listings, photos, messages };
  }

  close() {
    this.db.close();
  }
}
