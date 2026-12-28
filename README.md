# LinkedIn Harvester

A Manifest V3 browser extension for Chrome and Firefox. It reads LinkedIn Sales Navigator search results in your logged-in browser, uses AI to check each person against your description of who you want, and gives you the profile URLs of those who qualify. It works for any profession.

> **Before you use it:** LinkedIn's User Agreement prohibits automated scraping, and using this extension can get your account restricted or banned. It also handles personal data, so you are responsible for complying with privacy law such as GDPR and CCPA. This project is not affiliated with LinkedIn.

## How it works

1. **Capture.** Walks the pages of a Sales Navigator search and reads the result cards.
2. **Enrich.** Opens each person's lead page and reads the full profile.
3. **Qualify.** Asks Gemini or Claude whether the profile meets every line of your checklist.
4. **Deliver.** Sends the links of qualified leads to your Telegram chat, and keeps them for download.

A run stops after three consecutive failures, for example when LinkedIn asks you to sign in again. It also sleeps overnight, New York time.

## Install

You need a LinkedIn account with Sales Navigator and a Gemini or Anthropic API key. There is no build step.

```sh
git clone https://github.com/kaizen7ai/sales-scraping-extension.git
```

**Chrome:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the cloned folder.

**Firefox (140 or later):** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and select `manifest.json`. Temporary add-ons are removed when Firefox restarts. If the popup asks for site access, click **Allow access**.

## Use

1. Sign in to LinkedIn and open a Sales Navigator people search.
2. Open the extension popup. Under **AI**, choose a provider, paste your API key, and click **Check keys and load models**.
3. Under **Who to find**, describe the person you want, click **Make checklist**, and edit any line that is wrong.
4. To get links in Telegram, open **Telegram**, enter your bot token and chat ID, and click **Send test message**.
5. Set **Pause after** to the number of new leads you want, or `0` for no limit. This is required.
6. Click **Start**.
7. Click **Download links** for the leads found since your last download.

| Button | Contents |
| --- | --- |
| Download links | Profile URLs, one per line |
| History | Every lead that ever qualified, across all runs |

**Clear results** discards the current run but keeps the history.

## Who to find

Write a short description, for example *Financial analyst with a CFA, 10+ years of experience in investment banking*. The AI turns it into a checklist of up to 8 lines that you can edit. A person qualifies only when they meet every line.

- **Saved search** switches between searches. Software, Finance and Medical are included to start from; edit them or save your own.
- **Recent decisions** shows the last 20 people checked and which lines they didn't meet, so you can correct the checklist. It is cleared when the browser closes.
- Licences and certifications are read from their own section of the profile, and from letters after the name such as *CFA*.
- The checklist is fixed when a run starts. Changes apply from the next Start.
- Criteria about protected traits, such as ethnicity, gender or age, are left out of the checklist. You are responsible for lines you add yourself.
- If a person's location can't be read, a line about location is not held against them. Use Sales Navigator's Geography filter to limit the area.
- The AI judges only what people wrote on their profile. It can make mistakes, and it can't verify a licence or qualification.

## AI

The extension calls Gemini or Anthropic directly with your own keys. Enter one key per line; they are tried in order. If none of them answers, the run pauses and tells you why.

## Telegram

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
- Each profile's titles, employers, dates, descriptions, skills, education, licences and certifications, volunteering, languages, location and credentials written after the name are sent to the AI provider you choose. The name and profile URL are not sent as fields, though either could appear in text the person wrote.
- Telegram receives lead links only when you set up a bot. Run updates and command replies can also include names and your search URL.

## Versions

See [`CHANGELOG.md`](CHANGELOG.md). The popup shows the version you are running.

## Project layout

| File | Purpose |
| --- | --- |
| `background.js` | Runs the capture and enrich stages |
| `capture.js`, `lead.js` | Read search results and lead pages |
| `ai.js` | Makes the checklist and judges profiles with Gemini or Claude |
| `telegram.js` | Lead links, run updates and commands |
| `results.js`, `history.js` | Run results, exports and lead history |
| `config.js`, `leadlimit.js` | Pacing settings and lead limit |
| `popup.html`, `popup.js` | Popup interface |
