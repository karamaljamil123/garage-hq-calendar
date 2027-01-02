# Claude Echo Bridge

A private two-way link between your Amazon Echo and all of your Claude sessions.

- **Talk to Claude through the Echo.** "Alexa, open Claude Bridge", then just talk. Claude answers out loud and picks the conversation up where you left it, unless more than four hours have passed.
- **Any Claude can reach you out loud.** In a Claude app, Cowork or Claude Code, say "tell me on the Echo when you're done" or "ask me on the Echo which one I want". The message is read out on the Echo, and a spoken answer goes back to the Claude that asked.
- **Leave voice notes for your Claudes.** "Alexa, tell Claude Bridge to take a note: check the invoice totals." The next Claude session that looks picks it up. A note you address to one of them ("tell Cowork to …") waits for that one.
- **Hear from Claude Code.** An optional plugin announces when a session finishes or is waiting for your approval.

```
   Echo ── "Alexa, open Claude Bridge" ──► Alexa ──► ┌──────────────────────┐ ──► Claude API (spoken answers)
                                                     │  Claude Echo Bridge  │
   Claude apps · Cowork · Claude Code ─ connector ─► │  (your own, on       │ ──► optional: speak at once
   scripts ─ HTTP API ─────────────────────────────► │   Cloudflare, free)  │     (Voice Monkey / Alexa notifications)
                                                     └──────────────────────┘
```

It is one small service that you run yourself on Cloudflare's free plan, plus a private Alexa skill that only works on Echo devices signed in to your own Amazon account. The skill is never published. How it works and why it is built this way: [docs/design.md](docs/design.md).

## What you need

| | |
| --- | --- |
| An Amazon Echo | Any model, set to English (US, UK, Canada, Australia or India), and the Amazon account it is registered to. The bridge speaks and understands English only. It has not been tried on an Echo that runs Alexa+ (see [When something does not work](#when-something-does-not-work)). |
| A Cloudflare account | Free. This is where the bridge runs. |
| A Claude account | To add the bridge as a connector. Any plan works; the Free plan allows one custom connector. On a Team or Enterprise plan an Owner adds it for the organization, and each member then connects it. |
| A Claude API key (optional) | Only for live spoken answers. It comes from the [Claude Console](https://platform.claude.com), is billed per use, and is separate from a Claude subscription. Without it, messages, questions and voice notes still work. |

Setup takes about twenty minutes and has three parts: put the bridge online, create the Alexa skill, connect your Claudes.

## 1. Put the bridge online

You choose one secret, the **bridge token**. It is the password for everything on the Claude side, and it becomes part of web addresses, so use **only letters, digits, `-` and `_`, at least 16 characters** (32 or more is better). Keep it somewhere safe.

### Route A: in a browser, no computer needed

Every step here is a web page. It has not been tried on a phone's small screen.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), open **Workers & Pages** and select **Create application**, then **GitHub**. Sign in to GitHub when asked and pick the repository that contains this folder.
2. In the project settings:
   - Name: `claude-echo-bridge` (it has to match the name in `wrangler.jsonc`)
   - Branch: choose the branch that contains this folder from the dropdown. Cloudflare pre-selects the repository's default branch; if the folder is not on that one, change it, or the build fails.
   - Root directory: `claude-echo-bridge` (do not leave it empty, or Cloudflare looks at the top of the repository instead)
   - Build command: leave empty
   - Deploy command: `npx wrangler deploy`
3. Select **Save and Deploy**. When it finishes, Cloudflare shows your bridge's address, like `https://claude-echo-bridge.YOUR-NAME.workers.dev`. You can find it again at any time: open the Worker, then **Settings → Domains & Routes**.
4. Open the new Worker, then **Settings**. Under **Variables and Secrets** select **Add**, choose the type **Secret**, name it `BRIDGE_TOKEN`, paste your token and select **Deploy**.
5. For spoken answers, add a second secret the same way: `ANTHROPIC_API_KEY`. This can wait; your dashboard shows the steps under **Turn on voice answers**.

From then on Cloudflare builds the bridge again whenever that branch changes. If the repository has other branches, open the Worker's **Settings → Build → Branch control** and clear **Enable Preview Builds**, so that a push to another branch does not start a build of the bridge.

### Route B: from a terminal

You need Node.js 22.19 or newer.

```bash
cd claude-echo-bridge
npm install
npx wrangler login           # without a browser on this computer: npx wrangler login --device
npx wrangler deploy          # prints your bridge's address

# a good random token:
node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"

npx wrangler secret put BRIDGE_TOKEN        # paste the token
npx wrangler secret put ANTHROPIC_API_KEY   # optional: live spoken answers
```

`npx wrangler login --device` prints a link and a code. Open the link on any device within five minutes, sign in, check that it shows the same code, and approve it.

### Check it

Open `https://YOUR-BRIDGE/app/YOUR-TOKEN` in a browser. That is your dashboard. (Opening just `https://YOUR-BRIDGE` works too: it asks for the token.) It walks you through the next two steps, with the voice model and your own addresses ready to copy, and it shows the pairing code you will say to your Echo. Once those steps are done, it shows what is connected and everything that passed through.

Never put the bridge's address together with its token, or any key, in a file in a repository.

## 2. Create the Alexa skill

The skill needs your bridge's address, so do step 1 first. There are two ways to create it, and both end with the same last step: pairing.

### Route A: in the developer console

Your dashboard lists these same steps with your bridge's address filled in and the voice model ready to copy or to save as a file. That is the easier place to follow them, above all on a phone.

1. Go to the [Alexa developer console](https://developer.amazon.com/alexa/console/ask) and sign in with **the same Amazon account your Echo uses**. The first time, Amazon asks you to register as a developer: a short form, free of charge.
2. **Create Skill**. Name it `Claude Bridge`. For the language, pick the one your Echo is set to (Alexa app → Devices → your Echo → Settings → Language). It has to be one of the five kinds of English in step 4; an Echo set to another language has to be switched to English there first. Then **Next**.
3. Choose **Other**, the **Custom** model and **Provision your own** hosting, then **Next**. Pick the **Start from Scratch** template, then **Next**. On the review page select **Create Skill** and wait until the console says the build has finished.
4. In the left menu open **Interaction Model → JSON Editor**. Replace everything there with the contents of the file for your language from [`alexa/models/`](alexa/models/) (`en-US.json`, `en-GB.json`, `en-CA.json`, `en-AU.json` or `en-IN.json`), or choose the file itself under "Drag and drop a .json file". Save, then **Build skill**, and wait until the console says the build has finished.
5. In the left menu open **Endpoint**. Choose **HTTPS**. As the default region enter `https://YOUR-BRIDGE/alexa`. In the certificate box below it choose **"My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority"**. Save.
6. Open the **Test** tab and switch testing from **Off** to **Development**.

The console's labels change now and then; the things that matter are the model file, the endpoint ending in `/alexa`, the wildcard certificate option, and testing set to Development.

If your Echo uses a language that is not the skill's primary one, add it under the language menu → **Language settings**, then paste and build the matching model file for it too.

### Route B: with one command, on a computer

You need Node.js 22 or newer. From this folder:

```bash
npm run alexa:deploy -- https://YOUR-BRIDGE
```

Give it the bridge's address only, never your token. It writes the skill's files to `~/claude-bridge-skill` (outside any repository, because they hold your bridge's address) and hands them to Amazon's own command-line tool, the ASK CLI, which it fetches on first use (npm prints a few "deprecated" warnings while it does; they can be ignored).

The first time, a browser window opens: sign in to Amazon with the account your Echo uses and select **Allow**. When the tool then asks about linking an AWS account, answer `n`; the bridge needs none. It creates the skill for all five kinds of English, builds the voice model, switches testing on, and prints the skill's ID.

- On a computer without a browser, add `--no-browser`. It prints a link that you can open on any device, and asks for the code that page shows.
- If it says there is no Vendor ID, that Amazon account is not a developer account yet. Open the developer console once, finish the short registration, and run the command again; it asks you to sign in once more.
- Run the same command again whenever an update of the bridge changes the voice model. As long as `~/claude-bridge-skill` is still there, it updates your skill instead of making a second one, and it keeps the choices of earlier runs: a name of your own (`--invocation`) and the notification add-on (`--proactive`), both described further down, and a profile of your own (`--profile`, the last point here).
- Amazon's tool keeps your sign-in in the folder `~/.ask` on that computer. Delete that folder to sign out.
- If Amazon's tool was used on that computer before, the command uses the sign-in it already holds, and says so before it makes the skill. To make the skill under another Amazon account, add `--profile` and a new name, for example `--profile echo`; then it asks for a sign-in again, and later runs stay with that profile.

This route has been run with Amazon's real tool against a stand-in for Amazon's service, not against Amazon itself, and Amazon has not updated the tool since early 2024. If its sign-in fails, use Route A.

### Pair it

1. Say **"Alexa, open Claude Bridge"**. It answers that the skill is not paired yet and asks for a pairing code.
2. Open your dashboard and say the six digits it shows, one at a time. The Echo answers "Paired", and from then on it is connected.

Why the code: anyone can create an Alexa skill and point it at an address, so the bridge trusts a skill only after it has said the code from your private dashboard. Once a skill is paired, every other skill is refused. If you would rather not say a code, set `ALEXA_SKILL_ID` (see [Settings](#settings)) and the bridge accepts that skill alone.

## 3. Connect your Claudes

**Claude apps (web, desktop, phone) and Cowork.** The quick way is the **Add it to Claude** button on your dashboard: it opens Claude with the name and the address filled in, and you only confirm. Claude notes that they came from a link; that is the button. (The address, token included, is part of that link; Claude keeps it as the connector's address in any case.) By hand: open [claude.ai/customize/connectors](https://claude.ai/customize/connectors). Select **Add**, then **Add custom connector**. Paste the connector address from your dashboard and select **Continue** if it is shown:

```
https://YOUR-BRIDGE/mcp/YOUR-TOKEN
```

Name it `Echo Bridge`. For the sign-in choice, keep what Claude marks **Detected**; if nothing is marked, choose **No sign-in**. Select **Add**. If the connector then shows a **Connect** button, select it. On a phone, do this at claude.ai in the browser rather than in the app. If the app opens anyway, hold the link and choose to open it in a new tab.

The address contains your token, so treat it like a password. Connectors belong to your account, so adding it once covers every app you are signed in to.

If the dialog offers **API key** as a sign-in choice, you can keep the token out of the address instead: paste `https://YOUR-BRIDGE/mcp`, choose **API key**, enter your token and send it as **Authorization: Bearer**. (The Claude Code plugin, if you install it too, then shows up as a second connector.)

**Claude Code.** When Claude Code is signed in with your Claude account, it picks up that connector by itself (check with `/mcp`). If yours is not, add it directly:

```bash
claude mcp add --transport http --scope user echo-bridge https://YOUR-BRIDGE/mcp \
  --header "Authorization: Bearer YOUR-TOKEN"
```

For spoken notices when a Claude Code session finishes or needs you, also install the plugin: see [Claude Code plugin](#claude-code-plugin).

## Try it

1. In any Claude: *"Use Echo Bridge to tell me the kettle has boiled."*
2. At the Echo: *"Alexa, open Claude Bridge."* It reads the message, then waits for you.
3. Ask it something: *"What's a good name for a garage band?"*
4. Leave a note: *"Take a note: order more brake fluid."* Then in any Claude: *"Check my Echo notes."*
5. In any Claude: *"Ask me on the Echo whether I want the long or the short version, and wait for my answer."* Open the skill, answer out loud, and watch the answer arrive.

## What you can say

Start with "Alexa, open Claude Bridge". After that the microphone stays open and you can just talk. Many requests also work in one breath: "Alexa, ask Claude Bridge what …" or "Alexa, tell Claude Bridge to take a note …".

| Say | What happens |
| --- | --- |
| a question, or anything not listed below | Claude answers. |
| "read my messages", "any messages?" | Reads what your Claudes left. "Read my messages again" plays the last ones once more. |
| "take a note …", "write this down …", "remember to …", "tell my Claudes …" | Leaves a voice note for your Claude sessions. "Take a note" by itself asks what the note should say. |
| "tell Claude Code to …", "tell Cowork to …", "leave a note for Cowork …" | Leaves a note addressed to that one. It stays new until that Claude collects it. |
| "continue", "go on", "next" | Plays the rest of a long answer. When the Echo has just offered more ("say continue", "say read my messages"), "yes" does the same. |
| "repeat", "what was that?" | Says the last thing again. While one of your Claudes is waiting for an answer, it asks the question again. |
| an answer, when one of your Claudes asked something | Goes back to the Claude that asked. |
| "my answer is …" | Passes on exactly those words. Use it when the answer is itself a command word, like "stop", "cancel" or "skip". With one question waiting it also works in one breath: "Alexa, tell Claude Bridge my answer is yes". |
| "skip", "later" | Leaves a waiting question unanswered; it is not asked again. "Stop" keeps it, and it is asked again next time. |
| "new conversation", "start over" | Forgets the conversation so far. |
| "use haiku", "use sonnet", "use opus", "use fable" | Switches the model. "Use the default" switches back. A description ("use the fast one") works too, except right after Claude asked you something: then it is your answer. |
| "status" | Says whether the bridge is connected and which model it is using. |
| "help" | Says the main ones. |
| "stop", "goodbye", "that's all", "close Claude Bridge" | Ends the session. |

When it is not clear that you meant one of these, your words go to Claude, which knows the commands and can tell you how to say them. So "write a message to my landlord about the heating" is something Claude drafts for you; it becomes a note only when you name one of your Claudes ("write a note for Claude Code …").

Alexa gives a skill about eight seconds to respond. When an answer takes longer, the bridge speaks the part that is ready and says "say continue to hear the rest". The rest is kept for half an hour.

## What your Claudes can do

The connector gives every Claude session these tools:

| Tool | Use |
| --- | --- |
| `echo_say` | Leave a spoken message. Options: `urgent`, `replace_key` (a newer update replaces an unheard older one), `expires_in_minutes` (drop it if not heard in time). |
| `echo_ask` | Ask a question and collect the spoken answer. |
| `echo_get_answer` | Check for the answer to an earlier question. Without a question number it lists the latest questions and what you answered, so any Claude can look an answer up, not only the one that asked. |
| `echo_inbox` | Collect the voice notes you left. A note addressed to Claude Code or Cowork is shown to every Claude but stays new until the one it names collects it; `from` says who is asking. |
| `echo_conversation` | See what you last talked about with the voice Claude. |
| `echo_cancel` | Withdraw a message or question that has not been heard yet. |
| `echo_status` | Whether the Echo is connected and what is waiting. |

A skill cannot make an Echo start talking, so messages wait until you open the skill, unless you add one of the two options under [Speaking without being asked](#speaking-without-being-asked).

## Settings

All settings are Worker secrets. Add or change one with `npx wrangler secret put NAME`, or in the Cloudflare dashboard under the Worker's **Settings → Variables and Secrets**. Remove one with `npx wrangler secret delete NAME`.

| Name | What it does |
| --- | --- |
| `BRIDGE_TOKEN` | Required. The password for the connector, the API and the dashboard. Letters, digits, `-` and `_`, 16 or more. |
| `ANTHROPIC_API_KEY` | Turns on live spoken answers. |
| `CLAUDE_MODEL` | The model for spoken answers: `opus` (default, Claude Opus 5.6), `sonnet`, `haiku`, `fable`, or a full model id. |
| `CLAUDE_EFFORT` | `low` (default, quickest), `medium` or `high`. |
| `WEB_SEARCH` | `on` lets Claude search the web for spoken answers. Answers get slower and cost more. |
| `VOICE_INSTRUCTIONS` | A few sentences about you for the voice Claude, for example where you live and which units you use. |
| `ALEXA_SKILL_ID` | Names the one skill the bridge accepts (`amzn1.ask.skill…`, shown in the developer console and printed by the one-command route). With it set, no pairing code is needed. If it names the wrong skill, yours is refused until you correct or remove it. |
| `SKILL_NAME` | Only if you [changed the name you say](#changing-the-name-you-say): the new name, so that the Echo's hints, the dashboard and the Claude tools use it too. |
| `BRIDGE_STORE` | Only to start again with an empty bridge: any new name, for example `second`, begins with no messages, no history and no paired skill. What was stored before stays under the earlier name (`bridge` if you never set one) and comes back when you return to it. |
| `VOICEMONKEY_TOKEN`, `VOICEMONKEY_DEVICE` | Speak messages at once through Voice Monkey. |
| `ALEXA_CLIENT_ID`, `ALEXA_CLIENT_SECRET` | Ring the Echo through Alexa notifications. |

Notes on the model:

- Claude Opus 5.6 and Claude Fable 5.2 need an API organization with 30-day data retention. If yours uses zero data retention, set `CLAUDE_MODEL` to `claude-opus-5-5`.
- If a model declines a request on safety grounds, the API may answer with a substitute model instead (server-side fallback is switched on for the models that support it).

## Speaking without being asked

By default a message waits until you say "Alexa, open Claude Bridge". Two optional add-ons change that. Each tool result tells Claude how its message was delivered.

**Voice Monkey: the Echo speaks the message at once.** [Voice Monkey](https://voicemonkey.io) is a separate service with its own Alexa skill. Create an account there, enable its skill, create a speaker device for your Echo, and copy your API token and the device id. Then set `VOICEMONKEY_TOKEN` and `VOICEMONKEY_DEVICE` on the bridge. Check its current plans: announcements may need a paid tier. Messages you send this way pass through Voice Monkey's servers.

**Alexa notifications: the Echo chimes and shows a light.** Amazon's own channel. It cannot speak the text; it tells you a message from Claude is waiting, and you hear it when you open the skill. This one is for the patient: the developer console has no screen for it, so it needs Amazon's command-line tool, and it has not been tried against Amazon yet.

1. Install the [ASK CLI](https://developer.amazon.com/en-US/docs/alexa/smapi/quick-start-alexa-skills-kit-command-line-interface.html) with `npm install -g ask-cli` and sign in with `ask configure`: a browser opens, you sign in with the Amazon account your Echo uses and select **Allow**, and you answer `n` when it asks about linking an AWS account. (You are signed in already if you created the skill with the one-command route.) Then download your skill's manifest:
   ```bash
   ask smapi get-skill-manifest -s YOUR-SKILL-ID -g development > skill.json
   ```
2. In `skill.json`, add these two entries inside `"manifest"`, with your bridge's address:
   ```json
   "permissions": [{ "name": "alexa::devices:all:notifications:write" }],
   "events": {
     "endpoint": { "uri": "https://YOUR-BRIDGE/alexa", "sslCertificateType": "Wildcard" },
     "publications": [{ "eventName": "AMAZON.MessageAlert.Activated" }],
     "subscriptions": [{ "eventName": "SKILL_PROACTIVE_SUBSCRIPTION_CHANGED" }]
   }
   ```
3. Upload it and read the skill's messaging credentials:
   ```bash
   ask smapi update-skill-manifest -s YOUR-SKILL-ID -g development --manifest "$(cat skill.json)"
   ask smapi get-skill-credentials -s YOUR-SKILL-ID     # prints the client id and client secret
   ```
4. Set `ALEXA_CLIENT_ID` and `ALEXA_CLIENT_SECRET` on the bridge.
5. In the Alexa app, open the skill's settings and allow notifications, then open the skill once on the Echo.

If you created the skill with the one-command route, steps 1 to 3 shrink to two commands: `npm run alexa:deploy -- https://YOUR-BRIDGE --proactive` uploads a manifest that already holds both entries, and `npx ask-cli@2.30.7 smapi get-skill-credentials -s YOUR-SKILL-ID` prints the client id and client secret (with a profile of your own, add `-p` and its name). Go on with step 4. Later runs of the command keep the add-on; `--no-proactive` takes it off again. Use this way rather than steps 1 to 3 for such a skill: the command uploads its own manifest each time the skill changes, which would take entries added by hand out again.

To get the skill's files without contacting Amazon, `node alexa/build-model.mjs --package --endpoint https://YOUR-BRIDGE/alexa --out ~/claude-bridge-skill` writes them, and `ask deploy` in that folder creates the skill. The folder has to be outside any repository, since the files contain your bridge's address; the command refuses one that is not.

## Claude Code plugin

The plugin in [`integrations/claude-code`](integrations/claude-code) adds three things to Claude Code:

- the connector (the same address as the one from step 3, so it is not added twice; if you added yours by hand with `claude mcp add`, remove that one first with `claude mcp remove echo-bridge`),
- spoken notices: "Claude Code finished in *project*. …" (it adds "with background work still running" when that is so), "Claude Code needs your approval in *project*", and "Claude Code needs you in *project*" when it is waiting on a question or a form,
- a skill that teaches Claude how to write for a speaker and when to use each tool.

Install it from the top folder of your checkout (the folder that contains `claude-echo-bridge`), and keep the checkout afterwards, because Claude Code loads the plugin from it:

```bash
claude plugin marketplace add ./claude-echo-bridge/integrations
claude plugin install echo-bridge@claude-echo-bridge
```

Then start Claude Code and type `/plugin configure echo-bridge@claude-echo-bridge`. It asks for your bridge's address (no slash at the end), your bridge token, and which events to announce (`notification,stop` by default, separated by a comma or a space; `none` turns notices off). The token is kept in Claude Code's credential store. Restart Claude Code afterwards. In a terminal, `claude plugin configure echo-bridge@claude-echo-bridge` shows which of the three are set, and `claude mcp list` shows whether the plugin's connector reaches your bridge.

Notices keep only the latest state of each session and expire after twelve hours unheard, so you never hear "needs your approval" for something that has long since finished. The "finished" notice is sent before the session goes idle and gives up after eight seconds if the bridge does not answer. Notices are sent with `curl`, which must be installed; while a notice is being sent, the token is briefly visible to other programs on your own machine in the process list.

Without the plugin, the same notices work as plain HTTP hooks in `~/.claude/settings.json`, with the token in an environment variable:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "http", "url": "https://YOUR-BRIDGE/hook", "timeout": 10,
                    "headers": { "Authorization": "Bearer $ECHO_BRIDGE_TOKEN" }, "allowedEnvVars": ["ECHO_BRIDGE_TOKEN"] }] }
    ],
    "Notification": [
      { "hooks": [{ "type": "http", "url": "https://YOUR-BRIDGE/hook", "timeout": 10,
                    "headers": { "Authorization": "Bearer $ECHO_BRIDGE_TOKEN" }, "allowedEnvVars": ["ECHO_BRIDGE_TOKEN"] }] }
    ]
  }
}
```

## For scripts

Everything here needs `Authorization: Bearer YOUR-TOKEN`.

```bash
# say something (optional fields: from, urgent, question, replace_key, expires_in_minutes)
curl -X POST https://YOUR-BRIDGE/api/say -H "Authorization: Bearer YOUR-TOKEN" \
  -H "Content-Type: application/json" -d '{"text": "The backup finished.", "from": "Backup script"}'
```

| Address | |
| --- | --- |
| `POST /api/say` | Queue a message or, with `"question": true`, a question. Returns its id. |
| `GET /api/messages/<id>` | A message or question, including a spoken answer. |
| `GET /api/inbox` | Voice notes. `?collect=1` marks them collected, `?all=1` includes older ones. A note addressed to Claude Code or Cowork is collected only by a caller that says it is that one (`?from=Claude%20Code`); for any other caller it stays new. |
| `GET /api/status` | The same information as the dashboard, as JSON, without the pairing code. |
| `POST /api/unpair` | Forget the paired Alexa skill. The dashboard then shows a new pairing code. |
| `POST /api/pairing-code` | Issue a new pairing code, while no skill is paired. |
| `POST /hook` | Receives Claude Code hook events, up to 1 MB each. Which ones become notices: the header `X-Bridge-Events: notification,stop` or `?events=notification,stop`. `?expires_in_minutes=720` sets how long a notice may wait. |

## Changing the name you say

"Claude Bridge" is the skill's invocation name. To use another one (two or more words, no "Alexa", "Echo" or "skill" in it):

```bash
npm run alexa:model -- --invocation "garage helper"
```

Paste the regenerated file from `alexa/models/` into the JSON Editor and build the skill again. Without a computer, change the `"invocationName"` line at the top of the JSON Editor by hand instead (lower-case letters and spaces), then save and build. If you created the skill with the one-command route, run that again with the new name instead: `npm run alexa:deploy -- https://YOUR-BRIDGE --invocation "garage helper"`. Later runs keep that name.

Then set `SKILL_NAME` on the bridge to the same name (see [Settings](#settings)). Otherwise the Echo's own hints, the dashboard and the Claude tools keep saying "Claude Bridge".

## Privacy and safety

- **The token is a password.** Anyone who has the connector address can leave messages on your Echo and read your notes and recent conversation. To change it, set a new `BRIDGE_TOKEN`, then remove the `Echo Bridge` connector in Claude and add it again with the new address (a connector's address cannot be edited). Give the Claude Code plugin the new token with `/plugin configure`.
- **Only your skill can call the bridge.** Each Alexa request must carry Amazon's signature, which proves it comes from Alexa. It does not prove whose skill sent it, so a new skill also has to say the six-digit code from your dashboard, and only that skill is accepted afterwards. A skill that has not said the code is told how to pair and nothing else. Ten wrong codes within an hour pause pairing for an hour.
- **No request logs.** Cloudflare's logs for the bridge are switched off in `wrangler.jsonc`, because they would record web addresses that contain your token.
- **A speaker is a shared space.** Anyone in the room hears what is read out, so the connector tells Claude to leave out anything private. Anyone in the room can also talk to it, so Claude is told to treat voice notes as possibly misheard and to check with you before acting on a note that asks for something destructive.
- **What is stored.** The bridge keeps the last 60 messages, 60 notes and 40 conversation turns in your Cloudflare account, plus the id of your skill, your Alexa user id and, while no skill is paired, the pairing code. Nothing else. The voice Claude is given those turns only back to the last pause of more than four hours.
- **Who else sees what.** Amazon turns your speech into text, as with any skill. Questions you ask go to the Claude API under your own API key. Voice Monkey, if you use it, receives the messages it speaks.

## Costs and limits

- **Cloudflare:** the free plan allows 100,000 requests a day, far more than a household uses. It also allows each request only 10 milliseconds of processor time; time spent waiting for Claude or Amazon does not count. Most requests need far less. The expensive one is the first spoken answer after a quiet spell: the bridge does what it can while it starts, which has its own, larger allowance, but in local measurements that first answer still needs about as much as the limit allows, and Cloudflare tolerates only the occasional overrun. This has not been tried on a real deployment. If Alexa now and then says there was a problem with the skill's response, open the Worker's **Metrics** tab in Cloudflare and look under **Errors by outcome** for **Exceeded CPU limit**. Cloudflare's paid Workers plan lifts the limit.
- **Alexa:** a skill in development is free and stays available on your own devices.
- **Claude API:** pay per use, only for spoken answers. With the default model a typical exchange costs around a cent; `haiku` costs a small fraction of that. See the [API pricing page](https://platform.claude.com/docs/en/about-claude/pricing) for current prices.
- A long answer is spoken a few paragraphs at a time; say "continue" for the next part. One answer is limited to roughly two thousand words.

## When something does not work

| What you see | What to check |
| --- | --- |
| Alexa does not know "Claude Bridge" | The Test tab is set to **Development**; you are signed in to the developer console with the Echo's Amazon account; the skill has your Echo's language, and that language is one of the five kinds of English. Try "Alexa, open the Claude Bridge skill". |
| Alexa still does not open it, and your Echo runs Alexa+ | This has not been tried with Alexa+. Amazon says skills stay available on the original Alexa, and that it decides skill by skill which ones can be opened directly on Alexa+, so a private skill may not open there. If that is what you see, switch the Echo back to the original Alexa (during the Alexa+ early access the words were "Alexa, exit Alexa Plus"). |
| "There was a problem with the requested skill's response" | The endpoint is `https://YOUR-BRIDGE/alexa` and the certificate option is the wildcard one. Then open the dashboard: **Last problem** shows what the bridge saw. |
| "This skill is not paired with your Claude bridge yet" | Say the six digits shown on your dashboard, one at a time. |
| "That code does not match" | Reload the dashboard and read the code as it is now: it changes when it is used or renewed. Say the digits singly, with a short pause between them. If Alexa keeps mishearing, set `ALEXA_SKILL_ID` instead; then no code is needed. |
| "Pairing is paused" | Ten wrong codes were said within an hour. Select **New code** on the dashboard to pair right away. If the wrong codes were not yours, someone else's skill is calling your bridge address: it learned nothing, and setting `ALEXA_SKILL_ID` shuts it out for good. |
| **Last problem** says the bridge is paired with a different skill | You created the skill a second time. Select **Forget this skill** on the dashboard, open the skill again and say the new code. |
| **Last problem** says the `ALEXA_SKILL_ID` setting names a different skill | The setting holds another skill's ID: a typing slip, or a skill you have since created again. Change `ALEXA_SKILL_ID` to the ID the developer console shows for your skill, or remove the setting and pair by code. |
| "There was a problem with the requested skill's response", now and then | See the note on processor time under [Costs and limits](#costs-and-limits). |
| "I can't answer that yet, because this bridge has no Claude API key" | Add `ANTHROPIC_API_KEY`; your dashboard shows how under **Turn on voice answers**. Messages, questions and notes work without it. |
| "The bridge's Claude API key was rejected" | The key is wrong or was revoked. Create a new one in the Claude Console. |
| A browser shows "The bridge has no usable access token yet" | `BRIDGE_TOKEN` is missing, shorter than 16 characters, or has characters in it that cannot be part of a web address. Use letters, digits, `-` and `_`. |
| A browser shows "Not found" for the dashboard | The token in the address does not match `BRIDGE_TOKEN`. |
| A note for Cowork or Claude Code still shows as new | It waits for the Claude it names. That Claude collects it by saying who it is; ask it to "check my Echo notes as Cowork" (or "as Claude Code"). |
| Claude says it has no Echo tools | The connector is switched off for that chat. Select **+** in the message box, find `Echo Bridge` under **Connectors** and turn it on. |
| Messages are not read out by themselves | That is how Alexa skills work. Say "Alexa, open Claude Bridge", or set up one of the add-ons above. |

Opening `https://YOUR-BRIDGE/alexa` in a browser always shows an error. That address only answers Amazon.

## Working on the code

```bash
npm install
npm test            # unit tests
npm run typecheck
npm run e2e         # runs the real Worker locally and drives it like Alexa and a Claude client would
npm run alexa:model # rebuilds alexa/models/ from alexa/intents.json and checks Amazon's rules
npm run alexa:deploy -- https://YOUR-BRIDGE   # creates or updates the Alexa skill (step 2, Route B)
npm run dev         # local server; copy .dev.vars.example to .dev.vars first and set your own token in it
```

Layout: `src/alexa` (voice conversation, signature check), `src/claude` (spoken answers), `src/mcp` (the connector), `src/store` (storage), `src/web` (dashboard and API), `src/notify` (push add-ons), `alexa/` (voice model), `integrations/` (Claude Code plugin).

## What has been tested, and what has not

Tested here: unit tests, a type check, and an end-to-end run of the real Worker in Cloudflare's local runtime, driven by correctly signed Alexa requests (with a test certificate chain), a real connector client in both protocol versions, the plugin's own hook command, and a stand-in for the Claude API. That run includes pairing by code, a stranger's skill being told nothing, and unpairing. The signature check also passes a real, current Amazon certificate chain up to the signature itself, which only Amazon can produce. The voice model is checked against Amazon's published rules.

Also tried by hand, against the bridge running locally: a real Claude Code session left a message and a question through the connector, a simulated Echo read them out and gave an answer and a voice note, and a second Claude Code session found both. The Claude Code plugin was installed with the commands above, given its settings, and its connector connected. The one-command skill setup was run with Amazon's real command-line tool against a stand-in for Amazon's service, on Linux only: sign-in by link, an account that is not a developer account yet, creating, updating, and keeping an earlier name and add-on.

Not yet tested against the real services, because that needs your accounts: Amazon accepting the voice model or the skill's files and calling the deployed bridge, the command-line tool's sign-in at Amazon, an Echo that runs Alexa+, how Alexa writes down the spoken pairing digits, a real Cloudflare deployment and its processor-time limit, the Claude apps adding the connector, live Claude API calls, Voice Monkey, and Alexa notifications. Expect the first real run to need a small adjustment or two; the dashboard's **Last problem** box is the place to look.
