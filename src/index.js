/**
 * Feedwire: RSS to Telegram alerts, on a free Cloudflare Worker.
 *
 * Every 15 minutes the Worker reads your RSS feeds (The Hacker News by
 * default) and sends each new article to your Telegram chat.
 *
 * Setup is in the README. In short:
 *   1. Make a bot with @BotFather and copy its token.
 *   2. Deploy this Worker and give it the token (secret TELEGRAM_BOT_TOKEN).
 *   3. Open the Worker URL once in a browser. It connects the bot.
 *   4. Send /start to your bot. That chat now gets the alerts.
 *
 * Feeds come from two places, and the Worker uses both:
 *   - Feeds in the chat list: The Hacker News at first. Change it with
 *     /add <url> and /remove <number>.
 *   - An optional FEEDS variable in Cloudflare (Settings > Variables and
 *     Secrets), with addresses separated by commas.
 */

const STATE_OWNER = 'owner'; // chat ID that gets the alerts
const STATE_FEEDS = 'feeds'; // JSON list of feeds added with /add
const STATE_SEEN = 'seen'; // JSON map: feed URL -> newest article sent
const STATE_BOT = 'bot'; // the bot's username, for "/command@bot" in groups
const STATE_PAUSED = 'paused'; // set while the alerts are off
const STATE_MOVE = 'move'; // one-time code from /move, to move the alerts
const MOVE_CODE_MINUTES = 10;

// The chat list starts with this until the user changes it.
const DEFAULT_FEEDS = ['https://feeds.feedburner.com/TheHackersNews'];
const MAX_FEEDS = 20;
// Cloudflare's free plan allows 50 outbound calls per run. Feeds use up to 20,
// so the rest is room for messages.
const SUBREQUEST_LIMIT = 50;
const MAX_ITEMS_PARSED = 10;
const MAX_ARTICLES_PER_FEED = 5;
const MAX_MESSAGES_PER_RUN = 10;
const MAX_SUMMARY_CHARS = 600;

const HELP = [
  'Commands:',
  '/list - show your feeds',
  '/add <url> - add an RSS feed',
  '/remove <number> - remove a feed (see /list for numbers)',
  '/stop - pause the alerts (/start turns them on again)',
  '/move - move the alerts to another chat or group',
  '/help - show this message',
].join('\n');

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/telegram') return handleWebhook(request, env);
    if (request.method === 'GET' && url.pathname === '/') return setupPage(url.origin, env);
    return new Response('Not found', { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(checkFeeds(env));
  },
};

// --- Setup page: connects the bot to this Worker ---

async function setupPage(origin, env) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return page(
      'Almost there',
      'Add the secret <b>TELEGRAM_BOT_TOKEN</b> in Cloudflare (your Worker &gt; Settings &gt; Variables and Secrets), then reload this page.',
    );
  }
  const me = await telegram('getMe', {}, env);
  if (!me.ok) {
    return page('Bot token not accepted', 'Telegram rejected the token. Copy it again from @BotFather and update the TELEGRAM_BOT_TOKEN secret.');
  }
  const hook = await telegram(
    'setWebhook',
    {
      url: `${origin}/telegram`,
      secret_token: await webhookSecret(env),
      allowed_updates: ['message'],
      // One update at a time: commands read and rewrite the same stored lists.
      max_connections: 1,
    },
    env,
  );
  if (!hook.ok) {
    return page('Could not connect the bot', escapeHtml(hook.description ?? 'Unknown error from Telegram.'));
  }
  await telegram('setMyCommands', { commands: COMMANDS }, env);
  if ((await env.STATE.get(STATE_BOT)) !== me.result.username) await env.STATE.put(STATE_BOT, me.result.username);
  const bot = escapeHtml(me.result.username);
  const owner = await env.STATE.get(STATE_OWNER);
  const next = owner
    ? 'A chat already gets the alerts. To move them to another chat, send /move in that chat.'
    : `Open <a href="https://t.me/${bot}">t.me/${bot}</a> and press <b>Start</b>. That chat gets the alerts.`;
  return page('Bot connected', `@${bot} is connected to this Worker.<br><br>${next}`);
}

const COMMANDS = [
  { command: 'list', description: 'Show your feeds' },
  { command: 'add', description: 'Add an RSS feed: /add <url>' },
  { command: 'remove', description: 'Remove a feed: /remove <number>' },
  { command: 'stop', description: 'Pause the alerts' },
  { command: 'move', description: 'Move the alerts to another chat' },
  { command: 'help', description: 'Show the commands' },
];

function page(title, body) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font:17px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#222}h1{font-size:1.4rem}</style>
</head><body><h1>${title}</h1><p>${body}</p></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// The webhook secret comes from the bot token, so there is no second secret
// to set up. Telegram allows [A-Za-z0-9_-], 1-256 chars.
async function webhookSecret(env) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`webhook:${env.TELEGRAM_BOT_TOKEN}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// --- Bot commands ---

async function handleWebhook(request, env) {
  const given = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (!env.TELEGRAM_BOT_TOKEN || !safeEqual(given, await webhookSecret(env))) {
    return new Response('Forbidden', { status: 403 });
  }
  const update = await request.json().catch(() => null);
  const message = update?.message;
  // A group that becomes a supergroup gets a new chat ID: keep the alerts there.
  if (message?.chat?.id && message.migrate_to_chat_id) {
    await moveOwner(String(message.chat.id), String(message.migrate_to_chat_id), env);
  } else if (message?.chat?.id && message.migrate_from_chat_id) {
    await moveOwner(String(message.migrate_from_chat_id), String(message.chat.id), env);
  }
  if (message?.chat?.id && typeof message.text === 'string') {
    await handleCommand(String(message.chat.id), message.text.trim(), env);
  }
  // Always answer 200 to Telegram: it retries anything else.
  return new Response('ok');
}

async function moveOwner(from, to, env) {
  if ((await env.STATE.get(STATE_OWNER)) === from) await env.STATE.put(STATE_OWNER, to);
}

function safeEqual(a, b) {
  // Constant time, so response timing does not leak the secret.
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function handleCommand(chatId, text, env) {
  // "/add@MyBot url" in groups -> command "/add", argument "url".
  const match = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return;
  // "/stop@OtherBot" is for another bot in the group: ignore it.
  if (match[2]) {
    const bot = await env.STATE.get(STATE_BOT);
    if (bot && match[2].toLowerCase() !== bot.toLowerCase()) return;
  }
  const command = match[1].toLowerCase();
  const arg = (match[3] ?? '').trim();
  const owner = await env.STATE.get(STATE_OWNER);

  if (command === 'start') {
    if (owner && owner !== chatId) {
      // Only a code from /move in the current chat can take the alerts.
      if (!arg || !(await useMoveCode(arg, env))) return say(chatId, 'This bot is private. It already sends alerts to another chat.', env);
    }
    // The first chat to send /start owns the bot, until it moves it with /move.
    if (owner !== chatId) await env.STATE.put(STATE_OWNER, chatId);
    await env.STATE.delete(STATE_PAUSED);
    const feeds = await allFeeds(env);
    return say(chatId, `Alerts are on. New articles arrive here within 15 minutes of being published.\n\n${feedList(feeds)}\n\n${HELP}`, env);
  }
  if (owner !== chatId) return say(chatId, 'This bot is private. Send /start if no other chat uses it yet.', env);

  if (command === 'stop') {
    // The chat keeps the bot while paused, so no one else can take it.
    await env.STATE.put(STATE_PAUSED, '1');
    return say(chatId, 'Alerts are paused. Send /start to turn them on again.', env);
  }
  if (command === 'move') {
    const code = randomCode();
    await env.STATE.put(STATE_MOVE, JSON.stringify({ code, expires: Date.now() + MOVE_CODE_MINUTES * 60 * 1000 }));
    return say(chatId, `To move the alerts, send this in the other chat or group within ${MOVE_CODE_MINUTES} minutes:\n\n/start ${code}`, env);
  }
  if (command === 'list') return say(chatId, feedList(await allFeeds(env)), env);
  if (command === 'add') return addFeed(chatId, arg, env);
  if (command === 'remove') return removeFeed(chatId, arg, env);
  return say(chatId, HELP, env);
}

// True if code is the current /move code. A code works once.
async function useMoveCode(code, env) {
  const move = await readJson(env, STATE_MOVE, null);
  if (!move || Date.now() > move.expires || !safeEqual(code, move.code)) return false;
  await env.STATE.delete(STATE_MOVE);
  return true;
}

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function addFeed(chatId, url, env) {
  if (!/^https?:\/\/\S+$/.test(url)) return say(chatId, 'Send the feed address after /add, for example:\n/add https://krebsonsecurity.com/feed/', env);
  const feeds = await allFeeds(env);
  if (feeds.some((f) => f.url === url)) return say(chatId, 'That feed is already on your list.', env);
  if (feeds.length >= MAX_FEEDS) return say(chatId, `You can have ${MAX_FEEDS} feeds at most. Remove one first.`, env);

  const feed = await fetchFeed(url);
  if (!feed || feed.items.length === 0) {
    return say(chatId, 'That address does not give an RSS or Atom feed. Check the link and try again.', env);
  }
  const added = await readJson(env, STATE_FEEDS, DEFAULT_FEEDS);
  added.push(url);
  await env.STATE.put(STATE_FEEDS, JSON.stringify(added));
  // Start from the newest article, so adding a feed does not send its backlog.
  const seen = await readJson(env, STATE_SEEN, {});
  seen[url] = feed.items[0].key;
  await env.STATE.put(STATE_SEEN, JSON.stringify(seen));
  return say(chatId, `Added: ${feed.title || url}\nNew articles from it arrive here from now on.`, env);
}

async function removeFeed(chatId, arg, env) {
  const feeds = await allFeeds(env);
  const index = Number(arg) - 1;
  const feed = feeds[index] ?? feeds.find((f) => f.url === arg);
  if (!feed) return say(chatId, `Send the feed number after /remove, for example /remove 2.\n\n${feedList(feeds)}`, env);
  if (feed.source === 'cloudflare') {
    return say(chatId, 'That feed comes from the FEEDS variable in Cloudflare. Remove it there (your Worker > Settings > Variables and Secrets).', env);
  }
  const added = (await readJson(env, STATE_FEEDS, DEFAULT_FEEDS)).filter((u) => u !== feed.url);
  await env.STATE.put(STATE_FEEDS, JSON.stringify(added));
  return say(chatId, `Removed: ${feed.url}`, env);
}

function feedList(feeds) {
  if (feeds.length === 0) return 'You have no feeds. Add one with /add <url>.';
  return ['Your feeds:', ...feeds.map((f, i) => `${i + 1}. ${f.url}${f.source === 'cloudflare' ? ' (set in Cloudflare)' : ''}`)].join('\n');
}

// Feeds from the FEEDS variable first, then feeds added in the chat.
async function allFeeds(env) {
  const fromVar = String(env.FEEDS ?? '')
    .split(/[\s,]+/)
    .filter((u) => /^https?:\/\//.test(u));
  const fromChat = await readJson(env, STATE_FEEDS, DEFAULT_FEEDS);
  const out = [];
  for (const url of fromVar) if (!out.some((f) => f.url === url)) out.push({ url, source: 'cloudflare' });
  for (const url of fromChat) if (!out.some((f) => f.url === url)) out.push({ url, source: 'chat' });
  return out;
}

async function readJson(env, key, fallback) {
  return (await env.STATE.get(key, 'json')) ?? fallback;
}

// --- Every 15 minutes: send new articles ---

async function checkFeeds(env) {
  let chatId = await env.STATE.get(STATE_OWNER);
  if (!chatId || !env.TELEGRAM_BOT_TOKEN || (await env.STATE.get(STATE_PAUSED))) return;

  const feeds = (await allFeeds(env)).slice(0, MAX_FEEDS);
  const seen = await readJson(env, STATE_SEEN, {});
  let budget = SUBREQUEST_LIMIT - feeds.length;
  // Only the feeds this run moved forward. They are merged into a fresh copy
  // at the end, so a feed added with /add meanwhile is not lost.
  const updates = {};
  const remember = (url, key) => {
    seen[url] = key;
    updates[url] = key;
  };

  const fetched = await Promise.all(feeds.map(({ url }) => fetchFeed(url).then((feed) => ({ url, feed }))));
  const articles = [];
  for (const { url, feed } of fetched) {
    if (!feed || feed.items.length === 0) continue;
    if (seen[url] === undefined) {
      // First time this feed is seen: remember the newest article, send nothing.
      remember(url, feed.items[0].key);
      continue;
    }
    const fresh = newItemsSince(feed.items, seen[url]);
    // Oldest first, so the chat reads in order.
    for (const item of fresh.reverse()) articles.push({ url, feedTitle: feed.title, item });
  }

  const shown = articles.slice(0, MAX_MESSAGES_PER_RUN);
  let sentAll = true;
  for (const article of shown) {
    if (budget-- <= 0) {
      sentAll = false;
      break;
    }
    let res = await sendArticle(chatId, article, env);
    // The group became a supergroup: move the alerts to its new ID and resend.
    const movedTo = res.parameters?.migrate_to_chat_id;
    if (movedTo) {
      chatId = String(movedTo);
      await env.STATE.put(STATE_OWNER, chatId);
      if (budget-- <= 0) {
        sentAll = false;
        break;
      }
      res = await sendArticle(chatId, article, env);
    }
    const status = res.status;
    // 403: the bot was blocked or removed from the chat. Pause, and keep the
    // owner, so a stranger cannot take the bot. /start in that chat resumes.
    if (status === 403) {
      await env.STATE.put(STATE_PAUSED, '1');
      sentAll = false;
      break;
    }
    // Other failures retry on the next run. 400 means Telegram will never
    // accept this article, so skip it.
    if (status !== 200 && status !== 400) {
      sentAll = false;
      break;
    }
    remember(article.url, article.item.key);
  }
  const more = articles.length - shown.length;
  // Too many at once (for example after a long pause): skip the rest.
  if (more > 0 && sentAll && budget > 0) {
    await say(chatId, `+${more} more new articles were skipped.`, env);
    for (const { url, feed } of fetched) if (feed?.items.length) remember(url, feed.items[0].key);
  }
  if (Object.keys(updates).length > 0) {
    const latest = await readJson(env, STATE_SEEN, {});
    await env.STATE.put(STATE_SEEN, JSON.stringify({ ...latest, ...updates }));
  }
}

// Articles newer than the last one sent, newest first. If that article is gone
// from the feed, only the newest one counts.
function newItemsSince(items, lastKey) {
  const index = items.findIndex((item) => item.key === lastKey);
  return index === -1 ? items.slice(0, 1) : items.slice(0, Math.min(index, MAX_ARTICLES_PER_FEED));
}

// --- Telegram ---

async function telegram(method, payload, env) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, ...body };
  } catch (err) {
    return { status: 0, ok: false, description: String(err) };
  }
}

async function say(chatId, text, env) {
  return (await telegram('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true } }, env)).status;
}

// Feed name and date, headline, image, summary, then a "Read article" button.
async function sendArticle(chatId, { feedTitle, item }, env) {
  const text = formatArticle(feedTitle, item);
  const reply_markup = item.url ? { inline_keyboard: [[{ text: 'Read article', url: item.url }]] } : undefined;
  if (item.image) {
    const res = await telegram('sendPhoto', { chat_id: chatId, photo: item.image, caption: text, parse_mode: 'HTML', reply_markup }, env);
    // 400: Telegram could not use the image; send the text instead.
    if (res.status !== 400 || res.parameters?.migrate_to_chat_id) return res;
  }
  const link_preview_options = item.url ? { url: item.url, prefer_large_media: true, show_above_text: true } : { is_disabled: true };
  return telegram('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup, link_preview_options }, env);
}

function formatArticle(feedTitle, item) {
  const meta = [feedTitle, formatDate(item.date)].filter(Boolean).join(' · ');
  // A photo caption allows 1024 characters.
  return [meta && `<i>${escapeHtml(meta)}</i>`, item.title && `<b>${escapeHtml(item.title)}</b>`, item.summary && escapeHtml(item.summary)]
    .filter(Boolean)
    .join('\n\n');
}

function formatDate(raw) {
  const date = new Date(raw);
  if (!raw || isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- RSS and Atom parsing (Workers have no DOMParser) ---

async function fetchFeed(url) {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; feedwire)',
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      },
    });
    if (!res.ok) {
      console.log(`Feed failed: ${url} HTTP ${res.status}`);
      return null;
    }
    // Read at most 2 MB, so a huge or endless response cannot use up the
    // Worker's memory.
    return parseFeed(await readCapped(res, 2 * 1024 * 1024));
  } catch (err) {
    console.log(`Feed failed: ${url} ${err}`);
    return null;
  }
}

async function readCapped(res, maxBytes) {
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const bytes = new Uint8Array(Math.min(size, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - offset);
    bytes.set(part, offset);
    offset += part.length;
  }
  return new TextDecoder().decode(bytes);
}

export function parseFeed(xml) {
  const items = [];
  for (const match of xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)) {
    const item = parseItem(match[0]);
    if (item) items.push(item);
    if (items.length >= MAX_ITEMS_PARSED) break;
  }
  const start = xml.search(/<(item|entry)[\s>]/i);
  const head = start === -1 ? xml : xml.slice(0, start);
  return { title: truncate(cleanText(tagText(head, 'title')), 100), items };
}

function parseItem(block) {
  // RSS <link>...</link>, else Atom <link href="...">.
  const raw = /<link>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? /<link[^>]*href=["']([^"']+)["']/i.exec(block)?.[1];
  if (!raw?.trim()) return null;
  // Prefer Atom's rel="alternate" link: the first link can be rel="replies".
  const alternate = /<link\b[^>]*\brel=["']alternate["'][^>]*>/i.exec(block)?.[0];
  const url = cleanText((alternate && attr(alternate, 'href')) || raw);
  const summary = tagText(block, 'description') || tagText(block, 'summary') || tagText(block, 'content:encoded');
  return {
    key: raw.trim(),
    url: /^https?:\/\//.test(url) ? url : '',
    title: truncate(cleanText(tagText(block, 'title')), 200),
    date: cleanText(tagText(block, 'pubDate') || tagText(block, 'published') || tagText(block, 'updated') || tagText(block, 'dc:date')),
    summary: truncate(cleanText(summary), MAX_SUMMARY_CHARS),
    image: extractImage(block),
  };
}

function tagText(xml, tag) {
  return new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)?.[1] ?? '';
}

function extractImage(block) {
  const enclosure = /<enclosure\b[^>]*>/i.exec(block)?.[0] ?? '';
  const enclosureType = /\btype=["']([^"']+)["']/i.exec(enclosure)?.[1] ?? '';
  const candidates = [
    enclosureType && !enclosureType.startsWith('image/') ? undefined : attr(enclosure, 'url'),
    attr(/<media:content\b[^>]*>/i.exec(block)?.[0] ?? '', 'url'),
    attr(/<media:thumbnail\b[^>]*>/i.exec(block)?.[0] ?? '', 'url'),
    /<img[^>]+src=["']([^"']+)["']/i.exec(decodeEntities(block))?.[1],
  ];
  const found = candidates.find((c) => c && /^https?:\/\//.test(decodeEntities(c)));
  return found ? decodeEntities(found) : '';
}

function attr(tag, name) {
  return new RegExp(`\\b${name}=["']([^"']+)["']`, 'i').exec(tag)?.[1];
}

// Summaries are often entity-encoded HTML: decode, strip tags, decode again.
function cleanText(raw) {
  const noCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  const html = decodeEntities(noCdata.replace(/<[^>]+>/g, ' '));
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(Number(dec)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function safeCodePoint(code) {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
