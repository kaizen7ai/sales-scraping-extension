# LinkedIn Harvester

A Manifest V3 browser extension for Chrome and Firefox. It reads LinkedIn Sales Navigator search results in your logged-in browser, checks each person against filters you choose, and gives you the profile URLs of those who qualify.

> **Before you use it:** LinkedIn's User Agreement prohibits automated scraping, and using this extension can get your account restricted or banned. It also handles personal data, so you are responsible for complying with privacy law such as GDPR and CCPA. This project is not affiliated with LinkedIn.

## How it works

1. **Capture.** Walks the pages of a Sales Navigator search and reads the result cards.
2. **Enrich.** Opens each person's lead page and reads the full profile.
3. **Qualify.** Applies the keyword rules and your filters. An optional AI check can judge the role, tech stack and background.
4. **Deliver.** Sends the links of qualified leads to your Telegram chat, and keeps them for download.

A run stops after three consecutive failures, for example when LinkedIn asks you to sign in again. It also sleeps overnight, New York time.

## Install

You need a LinkedIn account with Sales Navigator. There is no build step.

```sh
git clone https://github.com/kaizen7ai/sales-scraping-extension.git
```

**Chrome:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the cloned folder.

**Firefox (140 or later):** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and select `manifest.json`. Temporary add-ons are removed when Firefox restarts. If the popup asks for site access, click **Allow access**.

## Use

1. Sign in to LinkedIn and open a Sales Navigator people search.
2. Open the extension popup and review **Filters**.
3. To get links in Telegram, open **Telegram**, enter your bot token and chat ID, and click **Send test message**.
4. Set **Pause after** to the number of new leads you want, or `0` for no limit. This is required.
5. Click **Start**.
6. Click **Download links** for the leads found since your last download.

| Button | Contents |
| --- | --- |
| Download links | Profile URLs, one per line |
| History | Every lead that ever qualified, across all runs |

**Clear results** discards the current run but keeps the history.

## Filters

| Filter | Options | Default |
| --- | --- | --- |
| Min. experience | Years | 10 |
| Tech stack | AI, Full-stack, Data | None |
| Background | Speaking, Big company, Big university | None |
| Degree | BS, MS, PhD, MBA | None |

Within a group, matching any ticked box is enough unless **Match all** is ticked. Every group with a ticked box must pass. With the AI check off, profiles must also have a software-related role. Profiles that mention cybersecurity are always rejected.

The keyword lists are in [`rules.js`](rules.js).

## Optional integrations

### AI check

Uses your own Gemini or Anthropic API keys to judge profiles that pass the initial keyword checks. Enter one key per line; they are tried in order. If no key works, the keyword rules decide.

### Telegram

Sends lead links and run updates to a chat through your own bot. **Send links every** sets how many leads go in one message; any left over are sent when the run pauses or ends. Each copy of the extension needs its own bot to accept commands:

| Command | Action |
| --- | --- |
| `/status` | Show what this copy is doing |
| `/start [search URL]` | Capture a search, or carry on with the queue or last search |
| `/pause`, `/resume` | Hold the run or carry on |
| `/limit [n]` | Show or set the lead limit (`0` for no limit) |
| `/wake` | Skip the rest of tonight's sleep |
| `/stop` | End the run |

## Data and privacy

- Settings, API keys, the bot token, results and history are stored unencrypted in the browser's extension storage.
- The AI check sends titles, employers, dates, descriptions, skills and education to the provider you choose. It does not send the name or profile URL as fields, though either could appear in text the person wrote.
- Telegram receives lead links only when you set up a bot. Run updates and command replies can also include names and your search URL.

## Project layout

| File | Purpose |
| --- | --- |
| `background.js` | Runs the capture and enrich stages |
| `capture.js`, `lead.js` | Read search results and lead pages |
| `qualify.js`, `rules.js` | Qualification logic and keyword lists |
| `ai.js` | Gemini and Anthropic calls |
| `telegram.js` | Lead links, run updates and commands |
| `results.js`, `history.js` | Run results, exports and lead history |
| `config.js`, `leadlimit.js` | Pacing settings and lead limit |
| `popup.html`, `popup.js` | Popup interface |
