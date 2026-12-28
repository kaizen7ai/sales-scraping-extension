# LinkedIn Harvester

A Manifest V3 browser extension for Chrome and Firefox. It reads LinkedIn Sales Navigator search results in your logged-in browser, checks each person against filters you choose, and gives you the profile URLs of those who qualify.

> **Before you use it:** LinkedIn's User Agreement prohibits automated scraping, and using this extension can get your account restricted or banned. It also handles personal data, so you are responsible for complying with privacy law such as GDPR and CCPA. This project is not affiliated with LinkedIn.

## How it works

1. **Capture.** Walks the pages of a Sales Navigator search and reads the result cards.
2. **Card checks.** Rejects cards before opening a profile: first by job title, then by the name screen (see below).
3. **Enrich.** Opens each remaining lead page and reads the full profile.
4. **Qualify.** Applies the keyword rules and your filters. An optional AI check can judge the role, tech stack and background.
5. **Deliver.** Saves qualified leads for download, and can send them to a relay server or Telegram.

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
2. Open the extension popup and review **Filters**, especially **Name screen**, which is on by default.
3. In the **Telegram** section, set **Pause after** to the number of new leads you want, or `0` for no limit. This is required even if you don't use Telegram.
4. Click **Start**.
5. Click **Download .txt** for the leads found since your last download.

| File | Contents |
| --- | --- |
| Download .txt | Profile URLs, one per line |
| log.txt | The last 50 profiles seen, what was read, and why each was a YES or NO |
| history.txt | Every lead that ever qualified, across all runs |

**Clear results** discards the current run but keeps the history.

## Filters

| Filter | Options | Default |
| --- | --- | --- |
| Min. experience | Years | 10 |
| Tech stack | AI, Full-stack, Data | None |
| Background | Speaking, Big company, Big university | None |
| Degree | BS, MS, PhD, MBA | None |
| Card checks | Card title check, Name screen | Both on |
| Grouping | 1, 2, 3 (2 and 3 have no effect yet) | 1 |

Within a group, matching any ticked box is enough unless **All** is ticked. Every group with a ticked box must pass. With the AI check off, profiles must also have a software-related role. Profiles that mention cybersecurity are always rejected.

The keyword lists are in [`rules.js`](rules.js).

### Name screen

With **Name screen** and **Grouping 1** on, the extension rejects people whose names don't match the lists in [`group.md`](group.md), which contain common US and European names. The match uses names only, not qualifications.

Names correlate with ethnicity and national origin. Using this screen to choose people for jobs or other opportunities can be unlawful discrimination. To turn it off, untick **Name screen** under **Filters → Card checks**.

## Optional integrations

### AI check

Uses your own Gemini or Anthropic API keys to judge profiles that pass the initial keyword checks. Enter one key per line; they are tried in order. If no key works, the keyword rules decide.

### Relay server

Sends each qualified lead's first name and profile URL to a server as it is found. Click **Register**, wait for the server's operator to approve you and assign a channel, then click **Send to server**.

The server is not part of this repository. To use your own, change `RELAY_BASE` in [`relay.js`](relay.js) and the matching entry in `host_permissions` in [`manifest.json`](manifest.json).

### Telegram

Sends run events and batches of lead URLs to a chat through your own bot. Each copy of the extension needs its own bot to accept commands:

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
- The relay server and Telegram receive lead data only when you set them up and turn them on.

## Project layout

| File | Purpose |
| --- | --- |
| `background.js` | Runs the capture and enrich stages |
| `capture.js`, `lead.js` | Read search results and lead pages |
| `qualify.js`, `rules.js` | Qualification logic and keyword lists |
| `prefilter.js`, `group.md` | Name screen and its lists |
| `ai.js` | Gemini and Anthropic calls |
| `relay.js`, `telegram.js` | Relay server and Telegram |
| `results.js`, `history.js` | Run results, exports and lead history |
| `config.js`, `leadlimit.js` | Pacing settings and lead limit |
| `popup.html`, `popup.js` | Popup interface |
