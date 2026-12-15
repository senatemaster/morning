import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { parseFeed } from '../src/index.js';

const FEED_A = 'https://example.com/a.xml';
const FEED_B = 'https://example.com/b.xml';

function rss(title, items) {
  const body = items
    .map((n) => `<item><title>Story ${n} &amp; more</title><link>https://example.com/${n}</link><pubDate>Mon, 14 Dec 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>Summary ${n}</p>]]></description><enclosure url="https://example.com/${n}.jpg" type="image/jpeg"/></item>`)
    .join('');
  return `<?xml version="1.0"?><rss><channel><title>${title}</title>${body}</channel></rss>`;
}

// Starts with an empty chat list, so only the test's own feeds are used.
function setup(feeds) {
  const kv = new Map([['feeds', '[]']]);
  const sent = [];
  const env = {
    TELEGRAM_BOT_TOKEN: 'TOKEN',
    FEEDS: FEED_A,
    STATE: {
      get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
      put: async (k, v) => void kv.set(k, v),
      delete: async (k) => void kv.delete(k),
    },
  };
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.startsWith('https://api.telegram.org/')) {
      const method = url.split('/').pop();
      sent.push({ method, ...JSON.parse(init.body) });
      const result = method === 'getMe' ? { username: 'my_bot' } : true;
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    if (feeds[url]) return new Response(feeds[url]());
    return new Response('nope', { status: 404 });
  };
  return { env, kv, sent };
}


async function message(env, secret, chatId, text) {
  const req = new Request('https://w.example.dev/telegram', {
    method: 'POST',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { chat: { id: chatId, type: 'private' }, text } }),
  });
  return worker.fetch(req, env);
}

async function cron(env) {
  let job;
  await worker.scheduled({}, env, { waitUntil: (p) => (job = p) });
  await job;
}

test('parses RSS items', () => {
  const feed = parseFeed(rss('Feed A', [2, 1]));
  assert.equal(feed.title, 'Feed A');
  assert.equal(feed.items.length, 2);
  assert.deepEqual(feed.items[0], {
    key: 'https://example.com/2',
    url: 'https://example.com/2',
    title: 'Story 2 & more',
    date: 'Mon, 14 Dec 2026 10:00:00 GMT',
    summary: 'Summary 2',
    image: 'https://example.com/2.jpg',
  });
});

test('setup, start, add, alerts, remove, stop', async () => {
  let itemsA = [1];
  const feeds = { [FEED_A]: () => rss('Feed A', itemsA), [FEED_B]: () => rss('Feed B', [9]) };
  const { env, kv, sent } = setup(feeds);

  // Setup page connects the webhook.
  const page = await worker.fetch(new Request('https://w.example.dev/'), env);
  assert.match(await page.text(), /Bot connected/);
  const hook = sent.find((s) => s.method === 'setWebhook');
  assert.equal(hook.url, 'https://w.example.dev/telegram');
  const secret = hook.secret_token;

  // Wrong secret is refused.
  assert.equal((await message(env, 'bad', 1, '/start')).status, 403);

  // First /start claims the bot; another chat is refused.
  await message(env, secret, 111, '/start');
  assert.equal(kv.get('owner'), '111');
  sent.length = 0;
  await message(env, secret, 222, '/start@my_bot');
  assert.match(sent[0].text, /private/);
  assert.equal(kv.get('owner'), '111');

  // First cron only remembers the newest article.
  sent.length = 0;
  await cron(env);
  assert.equal(sent.length, 0);

  // New articles arrive oldest first, with a photo and a button.
  itemsA = [3, 2, 1];
  await cron(env);
  assert.deepEqual(sent.map((s) => s.method), ['sendPhoto', 'sendPhoto']);
  assert.match(sent[0].caption, /Story 2/);
  assert.match(sent[1].caption, /Story 3/);
  assert.equal(sent[1].reply_markup.inline_keyboard[0][0].url, 'https://example.com/3');

  // No repeat on the next run.
  sent.length = 0;
  await cron(env);
  assert.equal(sent.length, 0);

  // /add checks the feed and does not send its backlog.
  await message(env, secret, 111, '/add https://example.com/missing.xml');
  assert.match(sent.at(-1).text, /does not give an RSS/);
  await message(env, secret, 111, '/add ' + FEED_B);
  assert.match(sent.at(-1).text, /Added: Feed B/);
  sent.length = 0;
  await cron(env);
  assert.equal(sent.length, 0);

  // /list numbers the feeds; Cloudflare feeds cannot be removed in the chat.
  await message(env, secret, 111, '/list');
  assert.match(sent.at(-1).text, /1\. https:\/\/example.com\/a.xml \(set in Cloudflare\)\n2\. https:\/\/example.com\/b.xml/);
  await message(env, secret, 111, '/remove 1');
  assert.match(sent.at(-1).text, /FEEDS variable/);
  await message(env, secret, 111, '/remove 2');
  assert.match(sent.at(-1).text, /Removed/);
  assert.equal(kv.get('feeds'), '[]');

  // /stop pauses the alerts, and the chat keeps the bot.
  await message(env, secret, 111, '/stop');
  assert.equal(kv.get('owner'), '111');
  itemsA = [4, 3, 2, 1];
  sent.length = 0;
  await cron(env);
  assert.equal(sent.length, 0);
  await message(env, secret, 222, '/start');
  assert.match(sent.at(-1).text, /private/);
  assert.equal(kv.get('owner'), '111');

  // /move gives a one-time code; a wrong code is refused.
  await message(env, secret, 111, '/move');
  const code = /\/start (\w+)/.exec(sent.at(-1).text)[1];
  await message(env, secret, 222, '/start wrongcode');
  assert.equal(kv.get('owner'), '111');
  await message(env, secret, 222, `/start@my_bot ${code}`);
  assert.equal(kv.get('owner'), '222');
  assert.equal(kv.get('paused'), undefined);
  await message(env, secret, 333, `/start ${code}`);
  assert.equal(kv.get('owner'), '222');

  // Commands for another bot are ignored.
  sent.length = 0;
  await message(env, secret, 222, '/stop@other_bot');
  assert.equal(sent.length, 0);
  assert.equal(kv.get('paused'), undefined);
});

test('a burst is capped at 10 messages plus a note', async () => {
  let items = [1];
  const { env, sent } = setup({ [FEED_A]: () => rss('Feed A', items) });
  await worker.fetch(new Request('https://w.example.dev/'), env);
  const secret = sent.find((s) => s.method === 'setWebhook').secret_token;
  await message(env, secret, 5, '/start');
  env.FEEDS = Array.from({ length: 3 }, (_, i) => `https://example.com/f${i}.xml`).join(', ');
  const many = {};
  for (let i = 0; i < 3; i++) many[`https://example.com/f${i}.xml`] = () => rss(`F${i}`, items.map((n) => `${i}-${n}`));
  globalThis.fetch = ((orig) => async (url, init) => (many[url] ? new Response(many[url]()) : orig(url, init)))(globalThis.fetch);
  await cron(env);
  items = [5, 4, 3, 2, 1];
  sent.length = 0;
  await cron(env);
  // 3 feeds x 4 new articles = 12: 10 sent, then a note.
  assert.equal(sent.filter((s) => s.method === 'sendPhoto').length, 10);
  assert.match(sent.at(-1).text, /\+2 more/);
  sent.length = 0;
  await cron(env);
  assert.equal(sent.length, 0);
});

test('The Hacker News is the default feed, and it can be removed', async () => {
  const { env, kv, sent } = setup({});
  delete env.FEEDS;
  kv.delete('feeds');
  await worker.fetch(new Request('https://w.example.dev/'), env);
  const secret = sent.find((s) => s.method === 'setWebhook').secret_token;
  await message(env, secret, 7, '/start');
  await message(env, secret, 7, '/list');
  assert.match(sent.at(-1).text, /1\. https:\/\/feeds\.feedburner\.com\/TheHackersNews$/);
  await message(env, secret, 7, '/remove 1');
  assert.match(sent.at(-1).text, /Removed/);
  await message(env, secret, 7, '/list');
  assert.match(sent.at(-1).text, /no feeds/);
});
