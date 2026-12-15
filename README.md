# Feedwire

Get new articles from [The Hacker News](https://thehackernews.com) in Telegram, as they are published. Add any other RSS feed from the chat.

It runs on a free Cloudflare Worker. You need no server and no command line.

Each article arrives as one message: the source and date, the headline, the picture, a short summary, and a **Read article** button.

## What you need

- A Telegram account.
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
- A free [GitHub account](https://github.com/signup).

## Step 1: Make your Telegram bot (2 minutes)

1. In Telegram, open [@BotFather](https://t.me/BotFather) and send `/newbot`.
2. Give the bot a name, then a username that ends in `bot` (for example `my_news_alerts_bot`).
3. BotFather sends you a **token**. It looks like `123456789:AAH...`. Copy it.

Keep the token private. Anyone with it controls your bot.

## Step 2: Put the bot on Cloudflare (3 minutes)

Click this button:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tshego3/feedwire)

1. Sign in to Cloudflare, and connect your GitHub account when it asks.
2. In **TELEGRAM_BOT_TOKEN**, paste the token from step 1.
3. Keep everything else as it is, and click **Create and deploy**.
4. Wait until it says the deploy is done. Copy your Worker's address. It looks like `https://feedwire.<your-name>.workers.dev`.

Cloudflare copies this project into your GitHub account and sets up the storage and the 15-minute timer for you.

## Step 3: Connect and start (1 minute)

1. Open your Worker's address in the browser. The page says **Bot connected**.
2. Click the bot link on that page, then press **Start** in Telegram.

Done. That chat now gets the alerts. The first articles arrive when The Hacker News publishes something new (the Worker checks every 15 minutes).

## Add or remove feeds

**In Telegram**, send these to your bot:

| Command | What it does |
|---|---|
| `/list` | Shows your feeds, with numbers |
| `/add https://krebsonsecurity.com/feed/` | Adds a feed |
| `/remove 2` | Removes feed number 2 |
| `/stop` | Pauses the alerts (send `/start` to turn them on again) |
| `/move` | Moves the alerts to another chat or group |

The Hacker News is on the list at first. Remove it with `/remove` if you do not want it.

**In Cloudflare** (optional), open your Worker, then **Settings → Variables and Secrets**. Click **Add**, choose **Text**, and name it `FEEDS`. Put one or more feed addresses in it, separated by commas. Click **Deploy** to save. Feeds set here show "(set in Cloudflare)" in `/list`, and you remove them in Cloudflare.

Feeds from both places are used. You can have 20 feeds in total.

To find a site's feed, try its address with `/feed`, `/rss` or `/feed.xml` at the end. Or search the web for the site name and "RSS".

## Questions

**Do I need my Telegram chat ID?** No. You only enter the bot token. When you press **Start**, Telegram sends your chat ID to the Worker with the `/start` message, and the Worker saves it. From then on, the alerts go to that chat.

**The page says "Almost there".** The token is missing. In Cloudflare, open your Worker, then **Settings → Variables and Secrets**. Add a **Secret** named `TELEGRAM_BOT_TOKEN` with your token. Then reload the page.

**The bot does not answer.** Open your Worker's address again. It reconnects the bot.

**Can other people use my bot?** No. The first chat that sends `/start` owns the bot. Other chats get "This bot is private." The chat keeps the bot even when the alerts are paused.

**Can I get the alerts in a group, or in another chat?** Yes. Add the bot to the group. In the chat that gets the alerts now, send `/move`. The bot replies with a message like `/start 3f9a...`. Send that message in the group within 10 minutes.

**Does it cost anything?** No. It fits in Cloudflare's free plan.

**Many articles at once?** The Worker sends at most 10 messages every 15 minutes. If more are new, it sends a "+N more" note and skips the rest.

## Other ways to set it up

### Without the button

1. On GitHub, click **Fork** at the top of this page.
2. In the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Workers & Pages → Create → Import a repository**. Pick your fork and click **Deploy**.
3. When it is done, open the Worker, then **Settings → Variables and Secrets**. Add a **Secret** named `TELEGRAM_BOT_TOKEN` with your token.
4. Do step 3 above.

### With the command line

You need [Node.js](https://nodejs.org) 20 or later.

```sh
git clone https://github.com/tshego3/feedwire.git
cd feedwire
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put TELEGRAM_BOT_TOKEN
```

Then do step 3 above, with the address that `wrangler deploy` shows.

## Publish this project on GitHub (maintainer only)

Do this once, so the **Deploy to Cloudflare** button works for everyone. The button only works on a public repo. Users do not need this section.

### In the browser

1. On [github.com](https://github.com), click **+ → New repository**.
2. Name it `feedwire` and choose **Public**. Do not add a README, .gitignore or license. Click **Create repository**.
3. On the empty repo page, click **uploading an existing file**.
4. In Finder, open the project folder and press **Cmd+Shift+.** to show hidden files. On Windows, turn on **View → Hidden items** in File Explorer.
5. Drag in everything except `node_modules` and `.wrangler`: `src`, `test`, `.dev.vars.example`, `.gitignore`, `LICENSE`, `README.md`, `package.json`, `package-lock.json` and `wrangler.jsonc`.
6. Click **Commit changes**.
7. Check that `.dev.vars.example` is in the repo. Without it, the Deploy button does not ask for the bot token.

### With the command line

```sh
cd feedwire
git init -b main
git add .
git commit -m "feat: send new RSS articles to Telegram from a Cloudflare Worker"
git remote add origin https://github.com/tshego3/feedwire.git
git push -u origin main
```

### Updates

Push to `main` once, or edit the files on github.com. No second branch and no GitHub Pages are needed. Each user's Worker runs from their own copy of the repo, so your changes do not reach existing users on their own.

## How it works

- `src/index.js` is the whole Worker.
- Every 15 minutes, it reads each feed and sends the articles that are newer than the last one sent.
- Opening the Worker's address tells Telegram where to send your messages to the bot (a webhook). A secret made from your bot token protects it.
- Cloudflare KV storage keeps your chat ID, the bot's username, the feeds you added in Telegram, the last article sent from each feed, the pause setting, and a `/move` code while one is open. Nothing else is stored.

Run the tests with `npm test`.

## License

MIT
