# Night Watch v3

Night Watch is a rules-driven banking API for the RUET CSE Fest Byte City challenge. A Node.js service receives banking events, processes each session in sequence, applies the active rules, and commits the result to SQLite before replying. Gemini translates English rules into structured conditions. The transaction engine evaluates those conditions in JavaScript.

## Requirements

- Node.js 24 or newer, with npm. [Download Node.js](https://nodejs.org/en/download)
- A Gemini API key for live compilation. The default Gemini 3.1 Flash-Lite model has a free tier where eligible. The bundled practice fixture also runs offline with the local compiler. [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.1-flash-lite)
- A writable directory for the SQLite database. SQLite is built into Node.js and the project has no external npm dependencies.

## Run on Windows

Save the ZIP in Downloads. Open **PowerShell** and run the following commands. If you already extracted the ZIP, start with the command that changes directories.

~~~powershell
Expand-Archive -Path "$HOME\Downloads\Night-Watch-v3.zip" -DestinationPath "$HOME\Downloads"
Set-Location "$HOME\Downloads\night-watch-v3"
node --version
Copy-Item .env.example .env
npm.cmd ci
npm.cmd start
~~~

Keep the server open. In a second PowerShell window, run:

~~~powershell
Set-Location "$HOME\Downloads\night-watch-v3"
Invoke-RestMethod http://localhost:3000/health
npm.cmd run replay
npm.cmd test
npm.cmd run preview
~~~

The commands use npm.cmd so PowerShell can run them even when its script policy blocks npm.ps1. To edit the settings file, run **notepad .env** from the project folder.

## Run on macOS

Save the ZIP in Downloads and open **Terminal**. If you already extracted the ZIP, start with the command that changes directories.

~~~bash
unzip ~/Downloads/Night-Watch-v3.zip -d ~/Downloads
cd ~/Downloads/night-watch-v3
node --version
cp .env.example .env
npm ci
npm start
~~~

Keep the server open. In a second Terminal, run:

~~~bash
cd ~/Downloads/night-watch-v3
curl http://localhost:3000/health
npm run replay
npm test
npm run preview
~~~

To edit the settings file, run **nano .env** from the project folder.

## Set up Gemini

1. Create an API key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Set these values in .env in the project folder. Keep your key in .env and use your host's environment settings for deployment.

~~~dotenv
RULE_COMPILER=hybrid
GEMINI_API_KEY=your_real_key
GEMINI_MODEL=gemini-3.1-flash-lite
GEMINI_TIMEOUT_MS=4000
~~~

3. Run **npm run check:gemini** on macOS or **npm.cmd run check:gemini** on Windows. The check requires a live Gemini response, allows up to 30 seconds per ruleset and prints the elapsed time, then checks the resulting decisions and facts against the fixture.
4. Restart the server after editing .env, then run the HTTP replay again. Set RULE_COMPILER=gemini for a replay that requires Gemini and exposes compilation errors instead of falling back. Keep the server terminal visible so you can see if it fell back to the local parser.

| Setting | Behavior |
| --- | --- |
| RULE_COMPILER=hybrid | Compile supported wording locally first. Send only unresolved rule texts to Gemini. This mode skips Gemini for Night 0. |
| RULE_COMPILER=auto | Send enabled rules to Gemini when a key is configured. If the request fails or produces invalid output, try the local parser. If both compilers understand a rule and disagree, use the local translation and log the rule ID. With a blank key, run locally. |
| RULE_COMPILER=gemini | Require live Gemini compilation for enabled rules. If compilation fails or a supported local rule disagrees with the model, the event returns the contest's 422 response. |
| RULE_COMPILER=local | Use the offline parser. It supports Night 0 and common rule phrasings. |
| GEMINI_TIMEOUT_MS | Defaults to 4,000 ms and is capped at 5,000 ms. A retry after HTTP 502, 503, or 504 shares this deadline. |
| GEMINI_MODEL | Defaults to gemini-3.1-flash-lite. |

The adapter asks Gemini's generateContent endpoint for a flat sequence of comparisons and logical groups. JavaScript checks their nesting, builds the rule tree, and compares it with the local parser where that parser understands the English. If a rule uses wording the local parser cannot interpret, only structural validation applies. It sends only the enabled English rule texts and the official keyword reference. Account balances, customer events, and transaction memos stay in the decision service. Compiled rules are checked for documented facts, valid operators, types, outcomes, and structure before activation. [Gemini API reference](https://ai.google.dev/api/generate-content) · [Structured output](https://ai.google.dev/gemini-api/docs/structured-output)

## System design

~~~mermaid
flowchart TD
    HTTP["HTTP API"] --> Queue["Per-session event queue"]
    Queue --> Core["Ledger and rule evaluator"]
    Queue --> Compiler["Rule compiler"]
    Compiler --> Provider["Gemini API"]
    Compiler --> Core
    Core --> Journal["SQLite event journal"]
    Journal --> Recovery["Restore session after restart"]
~~~

- **HTTP API.** GET /health returns the readiness response. POST /decide takes one event and returns a decision or a contest error.
- **One queue per session.** The queue buffers out-of-order arrivals and serializes all balance changes within a night. Sessions can compile and process independently. A duplicate that is still queued waits for the same result as the first request. The delivery timestamp received_at can change on a retry; the rest of the payload must match.
- **Rule compilation and evaluation.** SESSION_START and RULES_UPDATE can compile asynchronously while awaiting their sequence. A ruleset becomes active only when its event commits. Transactions evaluate the compiled conditions and calculate the requested facts from the event history.
- **Durable event journal.** SQLite writes the original event, response, any newly active compiled rules, and session cursor in one transaction. The service sends the HTTP response after the commit. It stores the sequence frontier when an expired gap is skipped.
- **Recovery.** Reopening the same database rebuilds ledger state and historical features from committed events and their recorded decisions. The service restores open holds, frozen accounts, known fraud payees, and active rules without re-calling Gemini. A retry of a committed event gets its saved response.
- **Failure handling.** Uncommitted requests can be retried after a restart. A storage failure discards the affected in-memory session so a retry starts from committed data. Requests that expire before evaluation do not debit the ledger.

### Project contents

| Path | Purpose |
| --- | --- |
| src/server.js | HTTP API, database path, and shutdown |
| src/sessions.js | Sequence ordering, deadlines, and session recovery |
| src/journal.js | SQLite commit, cursor tracking, and original responses |
| src/ledger.js | Balances, hold capacity, verdicts, freezes, and internal transfers |
| src/features.js | Published facts and history queries |
| src/compiler.js and src/gemini.js | Gemini integration, validated rule trees, and translation cache |
| src/local-compiler.js and src/rules.js | Local English parser and deterministic evaluator |
| scripts/replay.js | HTTP replay with per-event comparisons |
| scripts/check-gemini.js | Live Gemini fixture check |
| scripts/preview.js | Rule Change Preview for the demo |
| test/night-watch.test.js | API, concurrency, recovery, compiler, and ledger tests |

## Verify and demonstrate

| Check | Expected result |
| --- | --- |
| GET /health | HTTP 200 with status ok |
| npm run replay | All seven Night 0 responses match. Event 4 arrives before 3 and event 6 is held with 65,000 Taka available. |
| npm test | Covers out-of-order arrivals, duplicate and stale requests, concurrent withdrawals, bank mechanics, SQLite recovery, and mocked Gemini responses. |
| npm run check:gemini | A live run confirms Gemini's translated rules reproduce the fixture's decisions, matched rules, balances, and facts. |
| npm run preview | Shows APPROVE, HOLD, then APPROVE when the failed-login threshold changes from two to three. The original ledger remains at 80,000 Taka. |

For the explanation video, start with **npm run preview**. Show that approval and hold both leave 65,000 Taka available while the payment is sent in one case and reserved in the other. Then show the threshold change. Pass a different threshold with **npm run preview -- 4**.

## Deploy and replay

1. Push the extracted project to your GitHub repository. Choose a Node.js host supporting a long-running process and a persistent writable volume.
2. Use Node.js 24 or newer. Set the build command to **npm ci** and the start command to **npm start**. Run one service instance per database. The process binds to 0.0.0.0 and uses the host-provided PORT.
3. Set NIGHT_WATCH_DB_PATH to a file on the persistent volume, for example **/data/night-watch.sqlite**. Configure the Gemini environment variables on the host. The default local database path is **data/night-watch.sqlite**.
4. Run the replay against the public HTTPS base URL from either platform. Use npm.cmd on Windows PowerShell.

~~~bash
npm run replay -- fixtures/Night_Watch_Night_0.json https://your-api.example
~~~

5. Check that all seven responses match. The contest asks for the base URL, GitHub repository, and explanation video.

The database is local to the process's persistent disk. Journal entries are kept for the contest's replay and duplicate checks. If you restart with a different database path or the host removes the volume, earlier sessions will be unavailable.

## Troubleshooting and contest assumptions

| Symptom | What to check |
| --- | --- |
| Port 3000 is already in use | Set PORT=3001 in .env, restart, and pass http://localhost:3001 to the replay command in place of the public URL. |
| Gemini check reports HTTP 400 or 403 | Check the key and project in Google AI Studio and verify that the configured model is available to that project. Restart after changing .env. |
| Gemini check reports HTTP 503 | Gemini is temporarily unavailable for the request. Run the strict check again after a short wait. Auto mode can use the built-in compiler if the retry fails. |
| Gemini check reports HTTP 429 | Check the project's model quota and try again when quota is available. |
| Gemini check reports a timeout | Run npm run check:gemini -- --probe (npm.cmd on Windows). This sends one short message to the same provider and model. If the probe passes and the full check times out, the ruleset request is taking longer. Use hybrid mode to compile supported rules locally without waiting for Gemini. |
| Rule update returns 422 | Both the selected compiler and its available fallback failed, or strict Gemini mode could not install the rule. The previous ruleset remains active after a failed update. |
| Health works, but replay fails | Make sure the URL points to this version and read the first failing sequence and field reported by replay. |
| Windows opens the wrong npm command | Use npm.cmd as shown in the PowerShell steps. |

The organizer's clarifications set the winning decision to DECLINE, then HOLD, then APPROVE. The reasons come only from matched rules that made the winning decision, in evaluation order, with duplicates removed. The matched_rules list still contains every rule that matched. Hold-capacity and other system reasons follow the existing decision pipeline.

When opening a database created by an earlier build, Night Watch updates the saved duplicate fingerprints in one transaction. Committed responses, ledger effects, and active rules keep their recorded values.
