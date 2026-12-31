# Claude Echo Bridge: design

## What it is for

One person wants their Amazon Echo and all of their Claude sessions (the Claude apps, Cowork, Claude Code) to reach each other:

- **You to Claude, by voice.** Say "Alexa, open Claude Bridge" and talk with Claude. It remembers the conversation between sessions.
- **Any Claude to you, out loud.** A Claude session can leave a spoken message on the Echo, or ask a question and get the spoken answer back.
- **You to your Claudes, later.** Leave a voice note on the Echo; the next Claude session that checks picks it up.

It is for one household, runs on free tiers, and needs nothing switched on at home except the Echo.

## Goals

- Works from every Claude surface through one address, added once.
- Nothing to keep running at home; no monthly cost for the bridge itself.
- Private: only the owner's skill and the owner's Claudes can use it.
- Speech that sounds right on a speaker: short, no symbols, never cut off mid-sentence.

## Not goals

- A public Alexa skill. It stays in the "development" stage, which Amazon makes available only on devices signed in to the developer's own account.
- Controlling Alexa (timers, music, smart home) from Claude. Alexa already does those.
- Several users. One bridge serves one person.

## Approaches considered

**1. A private Alexa skill, a small cloud service, and a Claude connector (chosen).**
The Echo talks to a custom skill whose endpoint is our own service. The same service is a connector (remote MCP server) that every Claude surface can add. Both directions work, nothing runs at home, and it fits Cloudflare's free plan. The cost is a one-time setup in two consoles (Cloudflare and Amazon's developer console).

**2. An Alexa-hosted skill (Amazon runs the code).**
No separate hosting to set up, but the code can only be reached by Alexa. Claude sessions would have no address to connect to, so the "Claude to Echo" half would still need a second service. Rejected: it does not remove the service, it adds a second place to keep code.

**3. A push service only (for example Voice Monkey).**
Makes the Echo speak on request and is quick to set up, but it is one-way: you cannot talk back to Claude, and Claude cannot collect an answer. Kept as an optional add-on for speaking without being asked.

**4. Home Assistant with the Alexa integration.**
Powerful, but it needs a machine running at home and uses unofficial access to the Amazon account. Rejected for the upkeep and for depending on behaviour Amazon does not support.

## How it is put together

```
   Echo  ──"Alexa, open Claude Bridge"──►  Alexa cloud
                                              │  signed HTTPS request
                                              ▼
                                   ┌───────────────────────┐        Claude API
   Claude apps, Cowork  ─────────► │   Claude Echo Bridge  │ ─────► (spoken answers)
   Claude Code (connector, hooks)  │   Cloudflare Worker   │
   scripts (HTTP API)   ─────────► │   + one Durable Object│ ─────► optional push
                                   └───────────────────────┘        (Voice Monkey, Alexa notifications)
```

One Cloudflare Worker with one SQLite-backed Durable Object holds everything:

| Address | Who calls it | What it does |
| --- | --- | --- |
| `POST /alexa` | Amazon | The skill's endpoint. Checks Amazon's signature, then runs the voice conversation. |
| `/mcp/<token>` or `/mcp` + bearer token | Claude sessions | The connector: `echo_say`, `echo_ask`, `echo_get_answer`, `echo_inbox`, `echo_conversation`, `echo_cancel`, `echo_status`. |
| `POST /hook` | Claude Code hooks | Turns "finished" and "needs you" events into spoken notices. |
| `/api/*` | scripts | Say something, read status, collect notes. |
| `/app/<token>` | the owner's browser | Dashboard: status, recent traffic, the addresses to paste. |

### Decisions worth knowing

- **Free speech in, not fixed phrases.** Alexa only passes on text that matches a sample phrase. The skill keeps the microphone open by asking Alexa to fill one free-text slot on every turn (`Dialog.ElicitSlot`), so after "open Claude Bridge" anything you say reaches Claude. For one-shot requests ("Alexa, ask Claude Bridge what …"), 46 opening words each get their own intent, because Alexa drops the opening phrase from a free-text slot and the bridge has to put it back.
- **Alexa's eight seconds.** Alexa gives a skill about eight seconds to answer. The bridge streams Claude's reply and, shortly before the limit, speaks the sentences that are finished and says "say continue to hear the rest". The rest keeps generating in the background. If nothing is ready after about two seconds it first sends a short "one moment" through Alexa's progressive response channel.
- **Only Amazon may call `/alexa`, and only the owner's skill is listened to.** Every request is verified the way Amazon documents for self-hosted skills: certificate address, certificate chain, validity dates, signature over the raw body, and a 150-second timestamp window. That proves a request comes from Alexa, not whose skill sent it: anyone can create a skill and point it at this address. So a skill is trusted only after someone has said the six-digit code shown on the token-protected dashboard. Until then it is told how to pair and nothing else: no messages, no notes, no Claude. After pairing, every other skill is refused. Ten wrong codes in an hour pause pairing for an hour and replace the code. `ALEXA_SKILL_ID` names the skill outright and needs no code.
- **One secret for the Claude side.** `BRIDGE_TOKEN` protects the connector, the API and the dashboard. It can be sent as a bearer header, or as the last part of the address for clients that can only be given a URL. A wrong address looks like any other missing page.
- **The Echo cannot be made to talk by a skill alone.** Amazon does not let a custom skill start speaking. So messages wait until the owner opens the skill, unless an optional add-on is configured: Voice Monkey (speaks at once) or Alexa notifications (rings and lights up).
- **Written for the ear.** Everything headed for the speaker is cleaned first: markdown, code, links and symbols are removed, and long text is cut at a sentence end.
- **Stale news is dropped.** Messages can carry an expiry. Claude Code notices keep only the latest state of each session and expire after twelve hours unheard. The "waiting for you" notice that Claude Code sends a minute after it stops does not replace the "finished" notice it follows.
- **A waiting question owns the next utterance.** While one of the Claudes has asked something, what is said next is the answer, even "read my messages". Only a spoken stop word ends the session, and then the question stays open and the Echo says so. "My answer is …" passes on any words exactly, including stop words.
- **A failed push is not silent.** If Voice Monkey or Alexa notifications fail, the reason goes to the dashboard and the tool result tells Claude the message is only queued.
- **No request logs.** The connector and dashboard addresses contain the token, so Cloudflare's logs for the Worker are switched off.
- **Small, bounded storage.** The last 60 messages, 60 notes and 40 conversation turns are kept; older ones fall off.

### The voice model

`alexa/intents.json` and `alexa/leads.json` are the source. `alexa/build-model.mjs` turns them into the JSON that the Alexa console accepts (`alexa/models/<language>.json`) and checks it against Amazon's published rules: invocation name, unique sample phrases, free-text slot limits, and the dialog model that `Dialog.ElicitSlot` needs.

### The Claude side

Voice answers use the official Anthropic SDK with streaming. The default model is Claude Opus 5.6 at low effort, because a spoken reply has to start within seconds; `CLAUDE_MODEL` and `CLAUDE_EFFORT` change that, and "use haiku" or "use sonnet" changes it by voice. Server-side refusal fallback is on for models that support it. Web search is off unless `WEB_SEARCH=on`.

## Limits

- Messages are heard only when the owner opens the skill, unless a push add-on is set up.
- A single spoken turn is capped at about eight seconds of waiting and 6,000 characters of speech. An answer from Claude is spoken about 2,400 characters at a time, up to roughly two thousand words in all.
- Cloudflare's free plan allows 10 milliseconds of processor time per request. The work per request is small, except the first time code runs after a start: compiling the spoken-command patterns alone cost about that much, so they are compiled while the Worker starts, which has a separate allowance of a second. The first spoken answer after a start still needs about 10 ms in local measurements, and none of this has been measured on a real deployment.
- Speech recognition is Alexa's: names and unusual words get misheard, and the bridge tells Claude to expect that.
- Anyone in the room can talk to the Echo. Voice notes are therefore treated as possibly misheard and possibly not from the owner, and the connector tells Claude to confirm before acting on anything destructive.
