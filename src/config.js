import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseIntEnv(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseBoolEnv(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'да'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off', 'нет'].includes(normalized)) return false;
  return fallback;
}

export function loadConfig(envPath = path.join(PROJECT_ROOT, '.env')) {
  dotenv.config({ path: envPath, override: false });

  const dataDirRaw = (process.env.DATA_DIR || './data').trim();
  const dataDir = path.isAbsolute(dataDirRaw)
    ? dataDirRaw
    : path.resolve(PROJECT_ROOT, dataDirRaw);

  const allowedUsers = (process.env.TELEGRAM_ALLOWED_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n));

  return {
    projectRoot: PROJECT_ROOT,
    dataDir,
    dbPath: path.join(dataDir, 'realtor.db'),
    browserProfileDir: path.join(dataDir, 'zalo-profile'),
    browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(PROJECT_ROOT, 'browsers'),

    telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
    telegramForumChatId: (process.env.TELEGRAM_FORUM_CHAT_ID || '').trim(),
    telegramAllowedUserIds: allowedUsers,

    markerEmoji: (process.env.MARKER_EMOJI || '🦭').trim() || '🦭',
    defaultCity: (process.env.DEFAULT_CITY || 'Da Nang').trim() || 'Da Nang',

    batchIdleSec: parseIntEnv(process.env.BATCH_IDLE_SEC, 45),
    batchMaxSec: parseIntEnv(process.env.BATCH_MAX_SEC, 180),
    dhashThreshold: parseIntEnv(process.env.DHASH_THRESHOLD, 6),

    translatorMode: (process.env.TRANSLATOR_MODE || 'auto').trim().toLowerCase(),
    ollamaUrl: (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').trim().replace(/\/+$/, ''),
    ollamaModel: (process.env.OLLAMA_MODEL || 'qwen2.5:3b').trim(),
    ollamaKeepAlive: (process.env.OLLAMA_KEEP_ALIVE || '2m').trim(),

    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    geminiModel: (process.env.GEMINI_MODEL || 'gemini-2.0-flash').trim(),

    imgbbApiKey: (process.env.IMGBB_API_KEY || '').trim(),

    browserHeadless: parseBoolEnv(process.env.BROWSER_HEADLESS, false),
    pollIntervalSec: Math.max(3, parseIntEnv(process.env.POLL_INTERVAL_SEC, 8)),
    zaloUrl: (process.env.ZALO_URL || 'https://chat.zalo.me').trim(),
    importHistoryOnFirstSeen: parseBoolEnv(process.env.IMPORT_HISTORY_ON_FIRST_SEEN, false),
    historyLimit: Math.max(1, parseIntEnv(process.env.HISTORY_LIMIT, 25)),
    autoDismissPopups: parseBoolEnv(process.env.AUTO_DISMISS_POPUPS, true),
  };
}

export function validateConfig(config) {
  const errors = [];

  if (!config.telegramBotToken || config.telegramBotToken.includes('YOUR_TOKEN')) {
    errors.push('Не заполнен TELEGRAM_BOT_TOKEN в файле .env (получите токен у @BotFather).');
  }

  if (!config.telegramForumChatId) {
    errors.push('Не заполнен TELEGRAM_FORUM_CHAT_ID в файле .env (ID супергруппы-форума, начинается с -100).');
  } else if (!/^-100\d+$/.test(config.telegramForumChatId)) {
    errors.push(
      `TELEGRAM_FORUM_CHAT_ID ("${config.telegramForumChatId}") должен быть ID супергруппы и начинаться с -100.`
    );
  }

  if (!['auto', 'ollama', 'gemini', 'google_gtx'].includes(config.translatorMode)) {
    errors.push(
      `Неизвестный TRANSLATOR_MODE ("${config.translatorMode}"). Допустимо: auto, ollama, gemini, google_gtx.`
    );
  }

  return errors;
}
