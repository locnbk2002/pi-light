# pi-light

A personal workflow package for the [Pi](https://github.com/earendil-works/pi) coding agent: Opus-controlled Pi workflow with controller model fallback, herdr subagents (headless fallback), browser bridge and setup. Stage routing and the stage skills come from the optional private `pi-light-kit` package; without it pi-light runs with no routing policy.

The package root is the workflow core. Each feature is its own extension under `extensions/`, and every one loads by default:

| Extension | Provides |
|---|---|
| `extensions/workflow` | Controller model fallback, Claude account rotation, the subagent effort judge and its `solutionSpace` prompt guidance (its own `pi_light_effort` section), the model facts (controller and reviewer model, `pi-light:models:query`) and the input preflight signals (`pi-light:input:*`) the kit's routing follows over `pi.events` |
| `extensions/subagents` | The `subagent` tools: herdr panes inside herdr, background `pi -p` processes outside it |
| `extensions/browser-bridge` | The `browser` tool, the shared local browser relay, `/browser-connect`, `/browser-status` and the Chromium add-on |
| `extensions/herdr-layout` | herdr subagent pane layout and `/git-graph` (the [herdr-git](https://github.com/JeHwanYoo/herdr-git) plugin in its own tab) |
| `extensions/herdr-permission-bridge` | herdr `blocked` status while a permission prompt waits |
| `extensions/setup` | `/pi-light setup` |
| `extensions/subscription-usage` | `/usage` (5h / 7d subscription windows for every Claude and ChatGPT/Codex login on the machine; Claude rotation accounts show their last recorded usage, since `setup-token` tokens cannot read the usage endpoint) and a footer status for the active model's account |

- **Stage routing (in `pi-light-kit`).** Opus is the controller by default; `/model` picks another for one session. With the kit installed, each request is routed as advice, brainstorm, plan or implement and mapped to a stage skill; the agent only edits files when you ask for an implementation. The `route_task` tool, the request binding and the `locbt_workflow` prompt section moved from pi-light to the kit.
- **Advisors.** Advice comes from subagents: spawn `counsel` for autonomous counsel and `advisor` for an interactive interview (herdr only). A cross-family review is a `subagent` call on the other-family model. Both agent definitions ship in `pi-light-kit` (`agents/counsel.md`, `agents/advisor.md`) and use `claude-mythos-5-2`. Without the kit, or with one that is older than this change, starting them is refused with a message that says to update it.
- **Effort judge.** A small model picks the reasoning effort (low to xhigh) for each subagent spawn, judging how open-ended the task is. The controller's own effort uses Pi's built-in thinking level (`/thinking`, `Shift+Tab`, `--thinking`); pi-light needs no effort extension. See Effort judge below.
- **Session titles.** A small model names each unnamed session from its first user message and keeps the title current as the work moves on, so `/resume` shows a readable title instead of a raw prompt or a subagent's role and handoff boilerplate. Subagents are named `{Parent title} > {Child title}`, and inside herdr the tab follows the session name. See Session titles below.
- **Model fallback.** When a provider limit is hit, the controller falls back from Opus to Sol.
- **Cross-family review.** Reviews of the controller's own work run on a model from another vendor family: an Opus-written change is reviewed by Sol (and by Opus if Sol wrote it). pi-light names that model to the kit's routing policy, which tells the controller to pass it explicitly when it delegates a review subagent.
- **Browser bridge.** A Chromium add-on (Brave, Chromium, Chrome, Edge) lets every running Pi session open and drive its own tabs in your signed-in browser at the same time, and use a tab you bind with the toolbar button. You pair each browser profile once; there is no per-session token. Opening a tab runs without asking. On the tab you bound, clicks, typing, key presses, navigation, scripts and console reads ask each time; on tabs Pi opened, later actions run without asking (see Browser tool below).
- **herdr subagent layout.** A tab holds at most 2 panes. The first subagent splits beside your pane; once your tab has 2 panes, the next subagent opens in a new tab, and the one after it splits into that tab. Only tabs pi-light opened are reused, never your own. `PI_HERDR_LAYOUT=tab` instead moves every subagent to its own tab.
- **Git graph tab.** `/git-graph` opens the [herdr-git](https://github.com/JeHwanYoo/herdr-git) plugin for the current directory in a herdr tab labelled `git graph`, so it never takes space from the tab where subagents split; running it again focuses that tab. First it adds the git repositories under the current directory (3 folders deep, nested repositories included; hidden, `node_modules`, `vendor`, `target`, `dist` and `build` folders skipped; never your home folder) to herdr-git's Projects, so its Workspaces panel switches between them. herdr-git reads Projects only at startup and rewrites them from memory, so new repositories are written only while no herdr-git runs: the graph pane is closed and reopened when it is alone in its tab, and if the tab holds other panes or another git graph is open anywhere, nothing is added and the command says what to close. Install the plugin first with `herdr plugin install JeHwanYoo/herdr-git`.

## Install

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/locnbk2002/pi-light/main/bootstrap.sh)
```

You need `pi`, `git` and `node`. For the full setup, also install herdr. The bootstrap installs this package (or updates a pre-0.5 checkout) and then runs `extensions/setup/setup.mjs`. Setup shows its plan and asks before it changes anything. It installs:

- the latest `pi-claude-bridge`;
- the private `pi-light-kit` (stage skills) when your git login can reach it; otherwise setup notes "pi-light-kit not installed (no access or offline); stage skills unavailable" and continues;
- herdr's Pi integration and a link to the bundled subagents plugin (`extensions/subagents/herdr-plugin`);
- a loadable browser add-on folder in `~/.pi/agent/pi-light/browser/chromium/`;
- the latest `@gotgenes/pi-permission-system` and, if none exists yet, its rule file (see Permissions below);
- the latest [`pi-compact-tools`](https://www.npmjs.com/package/pi-compact-tools), which renders each tool call as one compact row (`/compact-tools` switches style or turns it off, `Ctrl+O` expands output; display only).

Setup is safe to rerun, either as `/pi-light setup` inside Pi or as `node extensions/setup/setup.mjs --dry-run`. It reports deliberate differences instead of reverting them. It never touches credentials or your default model.

Load the browser add-on by hand: open `brave://extensions` (or `chrome://extensions`, `edge://extensions`), turn on Developer mode, choose **Load unpacked**, and pick `~/.pi/agent/pi-light/browser/chromium/`. After an update, rerun setup and click the add-on's reload button there. Firefox is not supported.

Pair the add-on once per browser profile: run `/browser-connect` in Pi and paste the pairing secret it shows into the add-on's options page. There is no per-session token. Each Pi session joins a shared local relay on `127.0.0.1:19339` when it starts; the first session launches it and it exits about a minute after the last session leaves. The add-on connects to the relay on its own and reconnects whenever Pi runs again, so any number of Pi sessions can use the browser profile at once. The add-on's options page can disable it.

The pairing secret lives in `~/.pi/agent/pi-light/browser-pairing.secret` (readable only by you) and in the add-on's storage. Pi sessions, the relay and the add-on run a challenge-response with it and each checks the relay's proof, so the secret never crosses the socket, and another account's program holding port 19339, or another extension, can neither pose as the relay nor as the add-on. Programs running as your own user can read the file and are not kept out. To re-pair, quit every Pi session, wait a minute for the relay to exit, delete the file, then run `/browser-connect` and paste the new secret. After updating from an add-on version that asked for a token, reload the add-on once (it needs the new `alarms` permission) and pair it.

### Load only some extensions

Narrow what loads with the object form of the package entry in `~/.pi/agent/settings.json` (or toggle them in `pi config`). Drop the browser bridge:

```json
{ "source": "git:github.com/locnbk2002/pi-light", "extensions": ["!extensions/browser-bridge/**"] }
```

Or load only the browser bridge, without the workflow skill:

```json
{ "source": "git:github.com/locnbk2002/pi-light", "extensions": ["extensions/browser-bridge/index.ts"], "skills": [] }
```

Extensions never import each other; shared state goes over `pi.events`. The model chains are machine-local: see Models below.

## Subagents

Inside herdr, `subagent` opens a pane; outside it, the child runs as a background `pi -p` process. A child never gets more than its parent: it inherits the parent's active tools as `--tools`, and an untrusted parent (`--no-approve`) starts it with `--no-approve`. A herdr pane child gets the `browser` tool when its parent has it: it joins the shared browser relay as its own session, with its own Pi-opened tabs (closed when the pane exits unless `keep`), and its bound-tab actions ask in that pane. A background `pi -p` child gets no browser.

A background child runs in its own systemd user scope (`pi-subagent-<run id>.scope`) when `systemd-run --user --scope` works. When the child exits or is stopped, the whole scope is killed, so processes it started in the background do not outlive it. Without systemd user scopes, pi-light tracks the child's processes itself, which is best effort; the tool result shows `containment: "best-effort"`. A tool that itself calls `systemd-run --user` leaves the scope. If cleanup cannot confirm that a child's processes are gone, pi-light reports the unit (or pid) and retries at the next release or shutdown.

Children are supervised through a heartbeat file. An autonomous child is stopped when it runs longer than 2 hours, or when it stays idle for 5 minutes, meaning no agent run, compaction, blocking prompt or nested subagent is in progress. Long turns, tool calls, compaction and waits for its own subagents do not count as idle, and the child publishes each change at once rather than on its next 15-second heartbeat. A child whose run ends on a provider error, after Pi's retries and the controller-model fallback are used up, exits at once and reports `failed (provider error on <model>: <message>)` instead of waiting at its prompt. Interactive children are exempt from both limits. Resume a stopped child with `subagent_resume`.

Each spawn writes `<session>.launch.json` next to the child's session. `subagent_resume` reapplies the agent, denied tools and tool list recorded there and ignores values passed by the model. Sessions spawned before this record existed have none, so they cannot be resumed: resume refuses them by design (fail closed). Spawn a new subagent instead.

## Browser tool

The `browser` tool takes named actions; there is no raw DevTools endpoint.

| Action | What it does | Asks first on your bound tab |
|---|---|---|
| `tabs` | List the tabs Pi controls | no |
| `open {url, name?, keep?}` | Open a background tab Pi owns (default name `main`, grouped as "pi") | no |
| `close {tab}` | Close a tab Pi opened | (Pi-owned only) |
| `snapshot {mode: text\|ax}` | Visible text and controls, or the accessibility tree (roles and labels); never text typed into fields | no |
| `screenshot {fullPage?}` | JPEG image, at most 1600 px wide and 8000 px tall | no |
| `click`, `hover {selector}` | Real mouse input on one visible, uncovered element | click only |
| `fill {selector, text}` | Real typing into a text field (never password, file or hidden fields) | yes |
| `press {key}`, `scroll {dy}` | Real key press; mouse wheel | press only |
| `waitFor {selector \| text, timeoutMs}` | Wait up to 8 s | no |
| `console` | Last 200 console entries. URLs lose their query strings, but page-logged text can still hold private data | yes |
| `network` | Last 200 requests after Pi attached (a tab's first document request is usually missed): method, origin and path, status and type, never headers or query strings | no |
| `evaluate {code}` | Run JavaScript in the page and return its JSON value | yes |
| `navigate {url}` | Go to a URL. A bound tab must stay on its origin; Pi's own tabs may go anywhere over HTTP(S) | yes |

Approval: opening a tab runs without a prompt, and on a tab Pi opened every other action does too, so Pi can open, browse, type, run scripts and read console output there, signed in as you, without asking. On the tab you bound, the actions marked above ask each time.

Without `tab`, actions use the bound tab, then `main`, then the only controlled tab.

Scheduled jobs (for example a launchd or systemd timer running `pi -p`) can opt in to unattended control with `PI_LIGHT_BROWSER_UNATTENDED_ORIGINS`, a comma-separated list of bare origins such as `https://chat.example.com`. Case, a default port (`:443`) and Unicode host names are normalized; a path, query, fragment or login in an entry stops the extension with an error. Only a one-shot run that is not a subagent gets the browser and the allowlist this way; interactive and RPC sessions ignore the variable and keep asking. In that job, on a bound tab whose origin is listed, mutations (`click`, `fill`, `press`, `evaluate`, `navigate` on that origin) run without a prompt; `console` still needs local confirmation, so it fails without a TUI, and other origins still ask on the bound tab. The allowlist only covers the bound tab: the job can still open and fully control Pi-owned tabs on any origin without a prompt, signed in as you.

Bound-tab actions are pinned to the page whose origin was checked. `evaluate` runs only in that page's own JavaScript context, so if the tab has meanwhile loaded another page, the code is not run and the action fails. Clicks, key presses, typing, hover and scroll are tab-level browser input, so the add-on confirms the same page right before and right after sending them and fails the action if the page changed. A page replaced in the instant between that check and the input can still receive it; the failed check then stops the job's next step. Reload the add-on in the browser after updating pi-light so it uses the pinned actions.

How control works and what it costs:

- The add-on uses the browser's debugger API through a fixed list of allowed DevTools methods, and only on tabs you bound or Pi opened. The browser shows a "debugging this browser" bar while it does; dismissing it releases control of the tab.
- Each Pi session sees only the tabs it opened, plus the tab you bound, which every session shares. Two sessions may each have a tab named `main`. Actions from several sessions run one at a time in the order they arrive.
- Tabs a session opened close when that session ends, unless it opened them with `keep`. Pi never closes a tab it did not open.
- A bound tab is released when it leaves its origin; bind it again to continue.
- Page content, console output and evaluated values are untrusted and can contain private data or instructions. This is not secret isolation.

## Permissions

Pi runs every tool call without asking. Setup installs [`@gotgenes/pi-permission-system`](https://www.npmjs.com/package/@gotgenes/pi-permission-system) and writes `~/.pi/agent/extensions/pi-permission-system/config.json` from the rules in `extensions/setup/setup.json`. These are fixed rules, not a model judge:

- Work inside the session's working directory and `/tmp` runs without asking, including `rm` and `git commit`. Reading is allowed anywhere. Writing outside the working directory asks; for `rm`, `mv` and the like, that is how deleting outside the workspace asks. `rm` arguments that hold `$` or a backtick ask, and so does `cd` to a variable, because the extension cannot see where those paths point. `rm -rf /`, `rm -rf ~` and `--no-preserve-root` are denied.
- Secrets are denied outright: `.env` files (except `.env.example`), `.envrc`, `~/.ssh/id_*` private keys, `~/.gnupg`, and the Pi, Claude, Codex and gh credential files and keyrings.
- `curl` asks unless its URL points at a host listed in `permissions.curlSafeHosts` in `setup.json` (localhost and a few read-only hosts such as GitHub and npm). Setup expands each host into `curl *://host`, `curl *://host:*` and `curl *://host/*`, so never list a bare prefix. Two URLs in one command, `user@host` URLs, proxies, `--resolve`, `--connect-to` and curl config files ask even for a listed host. `wget`, `nc`, `socat`, `telnet` and piping into `sh -`/`bash -` ask.
- Dangerous actions ask: `git push`, destructive git commands (`reset --hard`, `clean`, `restore`, `checkout --`, `branch -D`, `stash drop`, history rewrites, including their `-C` and `--git-dir=` forms), `gh` commands that write, `sudo`, AUR helpers, global package installs, power and session commands, and disk or boot tools. `scp`, `sftp` and remote `rsync` ask.
- `env -u VAR cmd`, `xargs cmd` and `sh -c` always ask, because the extension cannot see the command they run; no allow rule changes that. Write `(unset VAR; cmd)` instead.
- Read-only remote commands run without asking on every host named in that machine's `~/.ssh/config`: `ssh <host> cat|head|tail|grep|find|stat|du ...`, `ssh <host> ls|df|ps...` and `ssh <host> uptime`. Write them unquoted. SSH hands its arguments to a remote shell, so anything that remote shell could act on asks: quotes, chain or redirect characters, `$`, a backslash, `[`, `sudo`, and `find -delete|-exec|-ok|-fprint|-fls`. A filename produced by a local `*` glob is the one known gap.
- The extension's bash rules are last-match-wins, so the risky remote forms come last. Without an interactive prompt (`pi -p`, RPC), an ask is denied.

While a permission prompt waits for you, the `herdr-permission-bridge` extension marks the pane `blocked` in herdr (also in subagent panes), so herdr shows it as waiting and `herdr agent wait --until blocked` returns. It relays the extension's `permissions:ui_prompt` and `permissions:decision` events to herdr's own Pi integration and needs that integration installed.

Setup never overwrites an existing rule file; it reports when the file differs from the generated rules. After adding hosts to `~/.ssh/config` or `curlSafeHosts`, delete the file and rerun setup. Rules that only make sense on one machine belong in a project config (`<repo>/.pi/extensions/pi-permission-system/config.json`), which loads only in a trusted project. Pattern rules are an approval policy against accidents, not a sandbox: an interpreter (`python -c`), a second URL without a scheme, or a curl redirect gets past them.

## Models

The defaults are the controller `anthropic/claude-opus-5-6` with fallback `openai-codex/gpt-6.2-sol`. If a machine is logged in under other provider names, rename them in `~/.pi/agent/pi-light-models.json`:

```json
{ "providers": { "anthropic": "claude-bridge", "openai-codex": "openai" } }
```

You can also replace the whole list with the `controller` key. The retired `astra` and `fable` keys are ignored.

To use another controller for one session, pick it with `/model` (or `Ctrl+P`), for example `openai-codex/gpt-6.2-sol` or `anthropic/claude-fable-5-2`. The pick leads the controller list for the rest of the session and the configured list stays behind it as fallback; the status line shows `controller: <model> (picked for this session)`. On the next prompt the session switches back to `pi-light/controller` ("Controller (fallback list)") so provider-limit fallback stays on. To return to the configured order, pick the first configured model (Opus by default). Picking `pi-light/controller` does not clear a pick once a prompt has run, because the session is already on it and Pi reports no change. The pick is never saved: a new or resumed session, a reload and a restart all start on the configured list. The kit's review rule follows the running model, so a GPT controller is reviewed by Opus. Subagents without a model still use the configured list.

**GPT usage reserve.** Like the Claude accounts' 10% reserve, an `openai-codex` (ChatGPT subscription) controller model keeps 20% of its usage in reserve: once the 5-hour session window or the weekly window is 80% used (or the backend reports a limit), new prompts and retries go to the next model in the controller list, with one notice per reserve entry. Usage comes from the ChatGPT usage endpoint (the one Codex `/status` reads) with Pi's existing Codex login, cached for a minute and checked only at turn boundaries, so a running turn keeps its model. The reserve is soft: when no other controller model is usable, GPT still runs, and an unreadable usage reply never holds GPT back. It applies only to the `openai-codex` provider name.

## Effort judge

Before a subagent is spawned, a small judge model rates how open-ended the task is and picks the child's reasoning level. It judges whether the fix or design is given or which causes stay open, not how much work there is, and picks the lower level when torn.

| Level | When |
|---|---|
| `low` | One obvious solution, mechanically applied |
| `medium` | A few candidates in one area, or one small trap |
| `high` | Several viable designs or candidate causes |
| `xhigh` | Open cause of flaky, concurrent or stale behavior; easy to get subtly wrong |

`max` is never chosen automatically. The main controller's level is never changed.

- **What the judge reads.** For a subagent, the first `solutionSpace:` line of its task (the controller is told to write one), otherwise the task text. Input is cut to 2,000 characters and treated as untrusted data.
- **Subagents.** The level travels as a `model` suffix (`pi-light/controller:high`, or `<model>:high` when a model is given). Precedence: an explicit `:level` in `model`, then an agent definition's `thinking:`, then the judge. A notice shows each spawn's level and source.
- **Time and failure.** One 8 s deadline covers the whole judge chain. Each judge except the last gets an even share of the time left (4 s for Haiku by default), so a slow first judge still leaves the next one a turn. All subagent calls in one message are judged at once. A timeout, provider error or unreadable reply falls back to `medium` and never blocks the spawn; the subagent notice then names the reason, e.g. `effort medium (fallback: anthropic/claude-haiku-5-5: no answer within 4.0s; …)`.
- **Disclosure.** Each judged task or message (up to 2,000 characters) is sent to the judge provider: Anthropic for `claude-haiku-5-5`, or OpenAI Codex for the fallback `gpt-5.6-luna`. If `providers` renames `anthropic`, the judge is renamed too; `claude-bridge` was unusable as a judge in testing (not logged in, ignored aborts), so set `judge` explicitly on such a machine.

Settings live in the same `~/.pi/agent/pi-light-models.json` (all optional; defaults shown):

```json
{
  "judge": ["anthropic/claude-haiku-5-5", "openai-codex/gpt-5.6-luna"],
  "effort": { "enabled": true, "fallback": "medium", "ceiling": "xhigh", "timeoutMs": 8000 }
}
```

`"effort": { "enabled": false }` turns the judge off: no judge requests, no judged levels and no effort labels. The precedence repairs stay on, so an explicit `:level` still beats an agent definition's `thinking:`, and a definition with only `thinking:` still reaches the child. Invalid effort or judge settings, including `null` values, also turn the judge off (with a warning), and never change the controller list.

## Session titles

After the first user message of a session that has no name, pi-light asks a small model for a 3-7 word title in the background and sets it as the session name (the one `/resume` shows). This runs in the controller and in every subagent child (herdr panes and background children); for a subagent task the model reads from its `solutionSpace:` line on, skipping the role block. A timeout, provider error or unreadable reply leaves the session unnamed, so Pi shows the first message as before; nothing blocks the prompt.

The title then stays current. At user turn 3, every 8 user turns after that, and after a compaction (at least 2 user turns after the last attempt), the model reads the current title, the first request, the latest three requests and the latest compaction summary, and renames the session only when it says the main topic changed. Forked sessions follow the same rules. After `/tree` moves to another branch, the requests, summary and schedule come from that branch; a title request still running from before the move is dropped.

A name you set with `/name` or `--name` is never replaced, and it turns auto-titling off for that session for good, even if the name is cleared later or the session is resumed. pi-light records the names it sets as `pi-light-session-title` entries in the session; a name it did not set counts as yours, so sessions titled by pi-light 0.13.0 or earlier keep their title.

**Subagents.** A subagent session is named `{Parent title} > {Child title}` (parent part at most 24 characters, child part at most 40). Only the immediate parent is shown. Each session writes its own title to `<agent dir>/pi-light/session-titles/<session id>.txt`, and the child reads its parent's file (`PI_LIGHT_PARENT_TITLE_FILE`) after each turn, so a parent retitle or `/name` reaches running children. Finished children keep the name they had.

**herdr.** Inside herdr, the tab label follows the session name as `{position}: {title}`, where the position is the tab's place in the tab bar (herdr's default label), with the title at most 30 characters and a subagent's parent part shortened first. It shows the bare position while the session is unnamed. The tab belongs to the earliest Pi pane in it: the controller in its tab, the first subagent in an overflow tab; a subagent sharing the controller's tab renames only its own pane, which shows its launch display name again while its session is unnamed. The label is refreshed on every name change, on session start (including `/new` and `/resume`) and at most every 15 seconds after a turn, so the position follows when an earlier tab closes. A tab you renamed in herdr is never touched again: pi-light only changes a label that is still the bare position or the last label it set, and the first time it sees any other label it records a lock for that tab, which holds even if you later reset the label. Both are kept in `<agent dir>/pi-light/herdr-tabs/`; delete the tab's `.locked` file to let pi-light name it again. Known limitation: herdr has no conditional rename, so if you rename the tab in the few milliseconds between pi-light reading the tab list and renaming the tab, your label is overwritten and the tab is not locked; rename it again and the next sync locks it. Renames are best-effort and skipped outside herdr and in `-p` runs.

Defaults, overridable in `~/.pi/agent/pi-light-models.json` (provider renames apply to `models`):

```json
{ "sessionTitle": { "enabled": true, "timeoutMs": 15000, "models": ["anthropic/claude-haiku-5-5", "openai-codex/gpt-5.6-luna"] } }
```

`"sessionTitle": { "enabled": false }` turns titling off. Invalid settings also turn it off, with a warning.

## Claude account rotation

With `claude-bridge` as the controller's Claude provider, pi-light can spread work over several Claude subscription accounts. It chooses an account for each Pi session and gives Claude Code that account's token with each request (`CLAUDE_CODE_OAUTH_TOKEN`). The macOS Keychain login is never read or changed, so the `claude` CLI and other sessions keep their own account. Rotation is off by default.

1. **Create a token for each account.** Sign the browser in to the account, run `claude setup-token`, and copy the token. It is valid for about a year, has no refresh token, and can only run models.
2. **Store it** from the pi-light checkout:
   ```sh
   npm run claude-accounts -- add personal --check   # paste the token, then Enter on an empty line
   npm run claude-accounts -- list                   # names, organizations, fingerprints; no tokens
   ```
   Tokens go to `~/.pi/agent/pi-light/claude-accounts/<name>.json` (mode 0600). `--check` runs one tiny Haiku turn and prints the account's usage and weekly reset, so you can confirm which account the token belongs to. Pasting a token wrapped across terminal lines is fine.
3. **Turn it on** in `~/.pi/agent/pi-light-models.json` and restart Pi:
   ```json
   { "claudeAccounts": { "enabled": true } }
   ```

4. **Optional: give accounts their own models.** When the accounts have different plans, map each account to the model ids it serves (`*` matches anything). The most specific matching pattern in the map wins, an account the map does not list serves nothing, and when the winning account's file is missing or invalid the model has no account (it never moves to a broader pattern):
   ```json
   { "claudeAccounts": { "enabled": true, "models": { "work": ["claude-mythos-*"], "personal": ["*"] } } }
   ```
   Here Mythos (offered only to the work organization) always runs on `work`, and Fable, Opus and the rest always run on `personal`. A model with a single account never overflows to another one: when that account is limited or in its reserve, the controller falls back to the next model (Sol). Each model's account set keeps its own session pin, so switching between Fable and Mythos does not move either one. Accounts with identical patterns rotate between themselves as before.
5. **Optional: prefer one account.** `priority` lists accounts from most to least preferred. It applies wherever several accounts serve a model:
   ```json
   { "claudeAccounts": { "enabled": true,
     "models": { "work": ["claude-mythos-*"], "personal": ["claude-mythos-*", "*"] },
     "priority": ["work", "personal"] } }
   ```
   Here Mythos runs on `work` first and moves to `personal` only while `work` is limited, rejected or in its reserve; everything else still runs only on `personal`. `personal` must repeat the exact `claude-mythos-*` pattern, because `*` alone is less specific and would not match. A session that moved to `personal` returns to `work` at your next prompt once `work` is available again (below 85% of the 5-hour and 88% of the weekly window), never in the middle of a turn or on a retry. Accounts missing from the list come last.

How an account is chosen:

- **Per session, at turn boundaries.** A session keeps its account until that account is blocked, rejected, or inside its 10% reserve (90% of the 5-hour or weekly window), or until an account with a higher `priority` is available again. It never changes account in the middle of a turn, except to fail over.
- **Ranking.** Accounts outside the reserve, by `priority` when set, then preferring a 5-hour window under 85%, then measured usage, then the account whose weekly quota must be spent fastest before its reset (remaining share ÷ hours to reset), then lower 5-hour use. An account a session moved away from must drop below 85% (5-hour) and 88% (weekly) before that session returns to it.
- **Usage** comes from the rate-limit report Claude Code sends with each turn, recorded on the account whose token ran that turn. The usage API is not available to setup tokens. State is shared by every Pi process in `claude-accounts/state/`, one small file per record (each usage report, each block, each rejected login, each version of a session's pin). Files are written atomically, so no lock is needed: a concurrent writer cannot lose a record, the newest report of each usage window wins, and clean-up only deletes records a newer one replaces or that expired (blocks a day after they end, idle sessions' pins after 30 days). Rejected logins are kept. A session's pin is written only at a new prompt, retry or failover, so two Pi processes on one session never overwrite each other mid-turn. An account whose newest usage cannot be read is treated as being in its reserve, and `status` says so. A `claude-accounts/state.json` left by an early development build is ignored and can be deleted.
- **Model-only blocks.** Some failures are about one model, not the account: the model is not offered to the account, it needs usage credits the plan lacks ("monthly spend limit"), or a rejected usage report names no 5-hour or weekly window (such as the Fable allowance). These block only that model on that account, until the reported reset (30 minutes when none is known), and the account keeps serving its other models. A rejection of the 5-hour or weekly window still blocks the whole account.
- **Fable allowance.** Max includes Fable up to a separate weekly allowance. Claude Code reports it as `seven_day_overage_included`; it is recorded with the other windows, and the 10% reserve applies to it for Fable models only.
- **Failover.** A usage limit blocks the account until its window resets (plus a minute; 30 minutes when no reset is known). A rejected login marks that token as failed until it is replaced; it is never treated as a quota block. If the failed attempt showed no text and called no tool, the same request continues on the next account; otherwise it is not replayed and your next prompt uses the next account. The same rule applies when Pi retries a failed request by itself: a retry that would repeat visible output on another account or model is stopped instead. The model fallback (Sol) starts only when every account is blocked, rejected or in reserve; while rotation is on, Claude never runs on the bridge's own login, so with no usable account and no non-Claude model the controller stops with a message. Herdr subagent panes and `-p` runs fail over the same way.
- **Subagents with their own model.** A subagent that names a `claude-bridge` model (such as `counsel` on Mythos) also gets its account from the rules above, in a pane or in the background. It runs only that model: when no account can serve it, it stops with a message instead of moving to another model. Your own `pi -p --model claude-bridge/...` jobs keep the bridge's login.
- **Switching** starts a fresh Claude Code session rebuilt from Pi's history, so context carries over and no tool runs twice. The first turn on the new account has no prompt cache.
- **Status.** The footer shows `claude: <account>`; `/claude-accounts` lists usage, blocks and this session's account, and `/claude-accounts reload` re-reads the account files.

Without stored accounts, or with rotation off, the bridge uses its own login as before.

## Develop

```sh
pnpm install && pnpm test && pnpm typecheck
```

Layout: `extensions/<name>/index.ts` is each extension's entry (the only files Pi loads), with its tests beside it. `lib/` holds stateless helpers shared by the extensions (run-mode checks, the agent-dirs event, redaction). Pi loads every extension with its own module instance, so shared state must go through `pi.events`. To try a working copy, remove the git install first (`pi remove git:github.com/locnbk2002/pi-light`), then `pi install ~/code/pi-light`; otherwise every tool registers twice.

MIT licensed.
