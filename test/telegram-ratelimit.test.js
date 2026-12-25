import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramRateLimitTransformer } from '../src/telegram-bot.js';

test('createTelegramRateLimitTransformer retries on 429 with retry_after + 1s cooldown', async () => {
  let fakeNow = 1000;
  const sleeps = [];
  const logs = [];
  let calls = 0;

  const transformer = createTelegramRateLimitTransformer({
    minGapMs: 1100,
    mediaGroupExtraMs: 2500,
    maxRetries: 6,
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
    log: (msg) => logs.push(msg),
  });

  const prev = async (method) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests: retry after 12',
        parameters: { retry_after: 12 },
      };
    }
    return { ok: true, result: { method, message_id: 42 } };
  };

  const res = await transformer(prev, 'sendMessage', { chat_id: -1001, text: 'hi' });
  assert.equal(res.ok, true);
  assert.equal(res.result.message_id, 42);
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [13000]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /429/);
  assert.match(logs[0], /13 сек/);
});

test('createTelegramRateLimitTransformer bypasses non-write methods immediately', async () => {
  let fakeNow = 0;
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishWrite;
  const writeGate = new Promise((resolve) => {
    finishWrite = resolve;
  });

  const order = [];
  const transformer = createTelegramRateLimitTransformer({
    minGapMs: 1100,
    now: () => fakeNow,
    sleep: async (ms) => {
      fakeNow += ms;
    },
    log: () => {},
  });

  const prev = async (method) => {
    order.push(`start:${method}`);
    if (method === 'sendMessage') {
      releaseFirst();
      await writeGate;
    }
    order.push(`end:${method}`);
    return { ok: true, result: method };
  };

  const writePromise = transformer(prev, 'sendMessage', { text: 'slow' });
  await firstStarted;

  const updatesRes = await transformer(prev, 'getUpdates', {});
  const ackRes = await transformer(prev, 'answerCallbackQuery', {});
  assert.equal(updatesRes.ok, true);
  assert.equal(ackRes.ok, true);

  finishWrite();
  await writePromise;

  assert.deepEqual(order, [
    'start:sendMessage',
    'start:getUpdates',
    'end:getUpdates',
    'start:answerCallbackQuery',
    'end:answerCallbackQuery',
    'end:sendMessage',
  ]);
});

test('createTelegramRateLimitTransformer serializes concurrent sends and applies 429 cooldown to queued calls', async () => {
  let fakeNow = 5000;
  const sleeps = [];
  const events = [];
  let mediaAttempts = 0;

  const transformer = createTelegramRateLimitTransformer({
    minGapMs: 1100,
    mediaGroupExtraMs: 2500,
    maxRetries: 6,
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
    log: () => {},
  });

  const prev = async (method, payload) => {
    events.push({ method, at: fakeNow });
    if (method === 'sendMediaGroup') {
      mediaAttempts += 1;
      if (mediaAttempts === 1) {
        return {
          ok: false,
          error_code: 429,
          parameters: { retry_after: 18 },
        };
      }
      return { ok: true, result: payload.media.map((_, i) => ({ message_id: i + 1 })) };
    }
    return { ok: true, result: { message_id: 99 } };
  };

  const mediaPayload = { media: new Array(10).fill({ type: 'photo' }) };
  const p1 = transformer(prev, 'sendMediaGroup', mediaPayload);
  const p2 = transformer(prev, 'sendMessage', { text: 'after album' });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(events.length, 3);
  assert.equal(events[0].method, 'sendMediaGroup');
  assert.equal(events[1].method, 'sendMediaGroup');
  assert.equal(events[1].at - events[0].at, 19000);
  assert.equal(events[2].method, 'sendMessage');
  // After 10-photo sendMediaGroup: minGapMs (1100) + capped extra (2500) = 3600ms
  assert.equal(events[2].at - events[1].at, 3600);
  assert.deepEqual(sleeps, [19000, 3600]);
});
