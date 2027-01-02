import voiceModel from '../../alexa/models/en-US.json';
import { modelLabel } from '../claude/models';
import type { StatusSnapshot } from '../types';
import { ASKED_FOR_CODE, ago, escapeHtml as e } from '../util';
import { TOKEN_RULE } from './status';

/** The two HTML pages the bridge serves: a public landing page and the owner's dashboard. */

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f5f1;--card:#fff;--ink:#1c1b19;--dim:#6b675f;--line:#e2dfd7;--accent:#b4532a;--on-accent:#fff;--ok:#2f7d4f;--warn:#a8650a;--bad:#b3362b}
@media (prefers-color-scheme:dark){:root{--bg:#161513;--card:#1f1e1b;--ink:#ecebe6;--dim:#a09c93;--line:#34322d;--accent:#e08a5c;--on-accent:#1c1b19;--ok:#6cc08b;--warn:#e0a94a;--bad:#ef8176}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:860px;margin:0 auto;padding:28px 18px 60px}
h1{font-size:1.5rem;margin:0 0 4px}
h2{font-size:1.02rem;margin:0 0 10px}
p{margin:0 0 10px}
.dim{color:var(--dim)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-top:16px}
.pills{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.pill{border:1px solid var(--line);border-radius:999px;padding:3px 11px;font-size:.86rem;background:var(--card)}
.pill b{font-weight:600}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
ul.list{list-style:none;margin:0;padding:0}
ul.list li{padding:9px 0;border-top:1px solid var(--line)}
ul.list li:first-child{border-top:0}
.meta{font-size:.84rem;color:var(--dim)}
code,kbd{font:0.86em ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:color-mix(in srgb,var(--ink) 8%,transparent);padding:2px 5px;border-radius:5px;word-break:break-all}
label{display:block;font-size:.88rem;color:var(--dim);margin:10px 0 4px}
input[type=text],input[type=password],textarea{width:100%;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px 10px}
textarea{min-height:72px;resize:vertical}
.row{display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin-top:12px}
.row label{display:inline-flex;gap:6px;align-items:center;margin:0;color:var(--ink)}
button,a.button{font:inherit;font-weight:600;border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);border-radius:8px;padding:7px 14px;cursor:pointer}
a.button{display:inline-block;text-decoration:none}
button.quiet{background:transparent;color:var(--accent)}
button:focus-visible,input:focus-visible,textarea:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
a{color:var(--accent)}
.grid{display:grid;gap:16px;grid-template-columns:1fr}
@media (min-width:760px){.grid{grid-template-columns:1fr 1fr}}
.copy{display:flex;gap:8px;align-items:center;margin:6px 0 12px}
.copy code{flex:1;padding:7px 9px}
ol.steps{margin:0 0 10px;padding-left:1.4em}
ol.steps li{margin:0 0 14px;padding-left:4px}
ol.steps .row{margin-bottom:12px}
summary{cursor:pointer;margin-bottom:10px;color:var(--dim)}
pre{white-space:pre-wrap;word-break:break-all;max-height:180px;overflow:auto;margin:8px 0;padding:9px;border:1px solid var(--line);border-radius:8px;font:.8rem/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
#live{overflow-wrap:anywhere}
#sent{min-height:1.4em;margin-top:8px}
.code{font:600 2.1rem/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.14em;margin:8px 0 12px}
`;

const HEADERS = (nonce?: string): Record<string, string> => ({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; ${nonce ? `script-src 'nonce-${nonce}'; ` : ''}connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
});

function page(title: string, body: string, nonce?: string, script = ''): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
${script && nonce ? `<script nonce="${nonce}">${script}</script>` : ''}
</body>
</html>`;
  return new Response(html, { headers: HEADERS(nonce) });
}

/**
 * GET /  — says the bridge is up and lets its owner in. Shows nothing private: whether a token is right
 * is asked of the same route, in the same way, as any other request that carries one.
 */
export function landingPage(tokenReady: boolean, nonce: string): Response {
  if (!tokenReady) {
    return page(
      'Claude Echo Bridge',
      `<h1>Claude Echo Bridge</h1>
<p class="dim">This is a private bridge between someone's Claude sessions and their Amazon Echo.</p>
<div class="card">
<h2>Almost there: the bridge needs its token.</h2>
<p>Set a secret named <code>BRIDGE_TOKEN</code>: ${e(TOKEN_RULE)}. Use <code>npx wrangler secret put BRIDGE_TOKEN</code>, or the Worker's Settings → Variables and Secrets in the Cloudflare dashboard, then reload this page.</p>
</div>`,
    );
  }
  const script = `
const $ = (id) => document.getElementById(id);
$('enter').addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = $('token').value.trim();
  if (!token) return;
  $('said').textContent = 'Opening…';
  try {
    const res = await fetch('/api/status', { headers: { authorization: 'Bearer ' + encodeURIComponent(token) }, cache: 'no-store' });
    if (res.ok) { location.assign('/app/' + encodeURIComponent(token)); return; }
    $('said').textContent = res.status === 401 ? 'That is not this bridge\\u2019s token.' : 'The bridge answered with an error (' + res.status + '). Try again in a moment.';
  } catch (err) { $('said').textContent = 'Could not reach the bridge.'; }
});
`;
  return page(
    'Claude Echo Bridge',
    `<h1>Claude Echo Bridge</h1>
<p class="dim">This is a private bridge between someone's Claude sessions and their Amazon Echo.</p>
<div class="card">
<h2>The bridge is running.</h2>
<p>If it is yours, type your bridge token, the password you gave it as <code>BRIDGE_TOKEN</code>, to open your dashboard.</p>
<form id="enter">
<label for="token">Bridge token</label>
<input id="token" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false">
<div class="row"><button type="submit">Open my dashboard</button></div>
</form>
<div id="said" class="meta" role="status" aria-live="polite"></div>
</div>`,
    nonce,
    script,
  );
}

const when = (at: number | undefined, now: number) => (at === undefined ? 'never' : ago(at, now));

/** How the Echo's skill is tied to this bridge: the code to say while unpaired, the skill once paired. */
function pairingCard(s: StatusSnapshot): string {
  if (s.skillId) {
    return `<div class="card"><h2>Alexa skill</h2><p>Paired with <code>${e(s.skillId)}</code> ${
      s.skillIdSource === 'env' ? '(set by <code>ALEXA_SKILL_ID</code>).' : '(it said the pairing code).'
    } Requests from any other skill are refused.</p>${
      s.skillIdSource === 'paired' ? '<p><button class="quiet" type="button" data-action="unpair">Forget this skill</button></p>' : ''
    }</div>`;
  }
  const lockedUntil = s.pairing?.lockedUntil;
  if (lockedUntil !== undefined) {
    const mins = Math.max(1, Math.round((lockedUntil - s.now) / 60_000));
    return `<div class="card"><h2 class="bad">Pairing is paused</h2>
<p>Too many wrong pairing codes were said, so none are accepted for about ${mins} more minute${mins === 1 ? '' : 's'}. If that was not you, someone else's Alexa skill is calling your bridge address. It was told nothing.</p>
<p>To pair now, select New code, then say the new code to your Echo. To end the guessing for good, set <code>ALEXA_SKILL_ID</code> to your own skill's ID; the bridge then accepts that skill alone, without a code.</p>
<p><button type="button" data-action="new-code">New code</button></p></div>`;
  }
  const code = s.pairing?.code ?? '';
  return `<div class="card"><h2>Pair your Echo</h2>
<p>Say <b>“Alexa, open ${e(s.skillName)}”</b>. It asks for a pairing code. Say these six digits, one at a time:</p>
<p class="code" aria-label="${e(code.split('').join(' '))}">${e(code ? `${code.slice(0, 3)} ${code.slice(3)}` : '——')}</p>
<p class="meta">${
    s.lastAlexaAt !== undefined && s.lastAlexaRequest === ASKED_FOR_CODE
      ? `An Alexa skill called this bridge ${e(ago(s.lastAlexaAt, s.now))} and was asked for the code.`
      : 'No Alexa skill has been asked for the code yet.'
  } Until the code is said, your skill is a stranger to the bridge: it is told how to pair and nothing else. The code changes once it has been used. <button class="quiet" type="button" data-action="new-code">New code</button></p></div>`;
}

/** A skill has called, so it exists: until it is paired, what is left is the code, not the steps at Amazon. */
const skillMade = (s: StatusSnapshot) => Boolean(s.skillId) || s.lastAlexaAt !== undefined;

/** What is set up so far, and the name in the steps. The cards are made from it, so an open page is made anew once it changes. */
const setupOf = (s: StatusSnapshot) =>
  [s.skillId ? 'echo' : skillMade(s) && 'skill', s.lastMcpAt !== undefined && 'claudes', s.claudeConfigured && 'voice', s.skillName].filter(Boolean).join(' ');

/** The parts of the dashboard that change, re-fetched by the page while it is in view. */
export function dashboardLists(s: StatusSnapshot): string {
  const messages = [...s.recentMessages].reverse();
  const notes = [...s.recentNotes].reverse();
  const turns = s.recentTurns;

  const messageItems = messages.length
    ? messages
        .map((m) => {
          let state: string;
          if (m.kind === 'question' && m.answeredAt !== undefined) state = `<span class="ok">answered ${e(ago(m.answeredAt, s.now))}: “${e(m.answer ?? '')}”</span>`;
          else if (m.deliveredAt !== undefined) state = m.kind === 'question' ? 'heard, not answered' : `read out ${e(ago(m.deliveredAt, s.now))}`;
          else state = '<span class="warn">waiting to be read out</span>';
          return `<li><div>${m.kind === 'question' ? '<b>Question</b> · ' : ''}${e(m.text)}</div><div class="meta">${e(m.id)} · from ${e(m.from)} · ${e(ago(m.createdAt, s.now))}${m.urgent ? ' · urgent' : ''} · ${state}</div></li>`;
        })
        .join('')
    : '<li class="dim">Nothing yet. Ask one of your Claudes to “tell me on the Echo when you are done”.</li>';

  const noteItems = notes.length
    ? notes
        .map(
          (n) =>
            `<li><div>${e(n.text)}</div><div class="meta">${e(n.id)} · said ${e(ago(n.createdAt, s.now))} · ${
              n.readAt === undefined ? '<span class="warn">not collected yet</span>' : `collected ${e(ago(n.readAt, s.now))}${n.readBy ? ` by ${e(n.readBy)}` : ''}`
            }</div></li>`,
        )
        .join('')
    : `<li class="dim">Nothing yet. Say “Alexa, tell ${e(s.skillName)} to take a note”.</li>`;

  const turnItems = turns.length
    ? turns.map((t) => `<li><div class="meta">${t.role === 'user' ? 'You' : 'Claude'} · ${e(ago(t.at, s.now))}</div><div>${e(t.text)}</div></li>`).join('')
    : s.claudeConfigured
      ? `<li class="dim">No voice conversation yet. Say “Alexa, open ${e(s.skillName)}”.</li>`
      : '<li class="dim">Voice answers are off: they need a Claude API key. The steps are below, under “Turn on voice answers”.</li>';

  const pills = [
    s.skillId
      ? `<span class="pill"><b class="ok">Echo connected</b> · last heard ${e(when(s.lastAlexaAt, s.now))}</span>`
      : '<span class="pill"><b class="warn">Echo not paired yet</b></span>',
    s.claudeConfigured
      ? `<span class="pill"><b class="ok">Voice answers on</b> · ${e(modelLabel(s.model))}${s.webSearch ? ' · web search' : ''}</span>`
      : '<span class="pill"><b class="warn">Voice answers off</b> · no Claude API key</span>',
    `<span class="pill"><b>Push</b> · ${s.pushMethods.length ? e(s.pushMethods.join(', ')) : 'none (read out when you open the skill)'}</span>`,
    `<span class="pill"><b>Claudes</b> · last call ${e(when(s.lastMcpAt, s.now))} · ${s.mcpCalls} total</span>`,
    s.alexaVerification ? '' : '<span class="pill"><b class="bad">Alexa signature check is OFF</b> · development only</span>',
  ].join('');

  const problem = s.lastError
    ? `<div class="card"><h2 class="bad">Last problem</h2><p>${e(s.lastError.message)}</p><p class="meta">${e(s.lastError.where)} · ${e(ago(s.lastError.at, s.now))}</p></div>`
    : '';

  // The next setup step goes first; once paired, the skill's details move out of the way.
  return `<div class="pills" data-setup="${e(setupOf(s))}">${pills}</div>
${s.skillId ? '' : pairingCard(s)}
${problem}
<div class="grid">
<div class="card"><h2>Claude → Echo <span class="dim">(${s.waitingMessages} waiting)</span></h2><ul class="list">${messageItems}</ul></div>
<div class="card"><h2>Echo → Claude <span class="dim">(${s.unreadNotes} not collected)</span></h2><ul class="list">${noteItems}</ul></div>
</div>
<div class="card"><h2>Voice conversation</h2><ul class="list">${turnItems}</ul></div>
${s.skillId ? pairingCard(s) : ''}`;
}

/**
 * What goes into Amazon's JSON editor, with the name this bridge's skill is opened by. The five files
 * in alexa/models hold the same text, so one button serves every kind of English.
 */
export function voiceModelText(name: string): string {
  const { interactionModel } = voiceModel;
  const languageModel = { ...interactionModel.languageModel, invocationName: name.toLowerCase() };
  return JSON.stringify({ ...voiceModel, interactionModel: { ...interactionModel, languageModel } });
}

/** The same text as a file, to choose in Amazon's editor where replacing all of its text is awkward. */
export function voiceModelFile(name: string): Response {
  return new Response(voiceModelText(name), {
    headers: { ...HEADERS(), 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="voice-model.json"' },
  });
}

/** A link away from the dashboard. This page's address holds the token, so the other site is never told it. */
const away = (href: string, text: string, style = '') => `<a${style && ` class="${style}"`} href="${e(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/** Creating the Alexa skill by hand, step by step: open until a skill has called, folded away after that. */
function echoCard(s: StatusSnapshot, origin: string): string {
  // A workers.dev address is covered by Cloudflare's wildcard certificate; a custom domain has its own.
  const certificate = new URL(origin).hostname.endsWith('.workers.dev')
    ? 'My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority'
    : 'My development endpoint has a certificate from a trusted certificate authority';
  return `<div class="card">
<h2>Connect your Echo</h2>
<details${skillMade(s) ? '' : ' open'}>
<summary>${s.skillId ? 'Done. The steps, in case you need them again' : "Six steps on Amazon's site"}</summary>
<ol class="steps">
<li>Open the ${away('https://developer.amazon.com/alexa/console/ask', 'Alexa developer console')} and sign in with <b>the Amazon account your Echo uses</b>. The first time, Amazon asks you to fill in a short developer form; it is free. Amazon's site is made for computers: on an iPhone, once it is open, tap the page menu beside the address and choose <b>Request Desktop Website</b> (on some iPhones it is behind the three dots there).</li>
<li>Select <b>Create Skill</b>. Name it <b>${e(s.skillName)}</b>, choose the kind of English your Echo is set to (to see it: Alexa app → Devices → your Echo → Settings → Language; if it is another language, switch it to English there first), then <b>Next</b>.</li>
<li>Choose <b>Other</b>, <b>Custom</b> and <b>Provision your own</b>, then <b>Next</b>. Choose <b>Start from Scratch</b>, then <b>Next</b>, then <b>Create Skill</b>. Wait until it says the build has finished.</li>
<li>In the left menu open <b>Interaction Model → JSON Editor</b>. Replace everything in it with the voice model:
<div class="row"><button class="quiet" type="button" data-copy="voice-model">Copy the voice model</button></div>
<pre id="voice-model" hidden>${e(voiceModelText(s.skillName))}</pre>
Then <b>Save</b> and <b>Build skill</b>, and wait until it says the build has finished. If replacing the text is awkward on a phone, <a href="?part=voice-model" download="voice-model.json">save the voice model as a file</a> and choose it there, under “Drag and drop a .json file”.</li>
<li>In the left menu open <b>Endpoint</b> and choose <b>HTTPS</b>. Paste this address as the default region:
<div class="copy"><code id="alexa">${e(origin)}/alexa</code><button class="quiet" type="button" data-copy="alexa">Copy</button></div>
In the box below it choose <b>“${certificate}”</b>, then <b>Save</b>.</li>
<li>Open the <b>Test</b> tab and switch testing from <b>Off</b> to <b>Development</b>.</li>
</ol>
${
    skillMade(s)
      ? ''
      : `<p>Then say <b>“Alexa, open ${e(s.skillName)}”</b> and, when it asks, the six digits shown below under “Pair your Echo”. The bridge trusts no skill before that, because anyone can point a skill at an address.</p>`
  }
</details>
</div>`;
}

/** Adding the connector to the Claude apps and to Claude Code: open until a Claude has called, folded away after that. */
function claudeCard(s: StatusSnapshot, origin: string, token: string): string {
  // Claude's own link for this: it opens the "Add custom connector" dialog with both boxes filled in.
  const add = `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Echo%20Bridge&connectorUrl=${encodeURIComponent(`${origin}/mcp/${token}`)}`;
  const steps = `<p>${away(add, 'Add it to Claude', 'button')}</p>
<p>Claude opens with the name and the address filled in, and notes that they came from a link: this button. Select <b>Continue</b> if it is shown. For the sign-in choice keep what is marked <b>Detected</b>, or choose <b>No sign-in</b>. Select <b>Add</b>, and <b>Connect</b> if that button appears. That covers every Claude app you are signed in to, and Claude Code when it is signed in with your Claude account.</p>
<p>To check it, tell any Claude: “Use Echo Bridge to tell me the kettle has boiled.” The message then shows on this page under “Claude → Echo”.</p>
<details>
<summary>If the Claude app opens instead, or the boxes are empty</summary>
<p>This has to be done in the browser. If the app opens, come back here, hold the button and choose <b>Open in New Tab</b>. Or do it by hand:</p>
<ol class="steps">
<li>Open ${away('https://claude.ai/customize/connectors', "Claude's connector settings")} in the browser. Select <b>Add</b>, then <b>Add custom connector</b>.</li>
<li>Paste this address, then select <b>Continue</b> if it is shown:
<div class="copy"><code id="connector">${e(origin)}/mcp/${e(token)}</code><button class="quiet" type="button" data-copy="connector">Copy</button></div></li>
<li>Name it <b>Echo Bridge</b>. For the sign-in choice keep what is marked <b>Detected</b>, or choose <b>No sign-in</b>. Select <b>Add</b>, and <b>Connect</b> if that button appears.</li>
</ol>
</details>
<details>
<summary>For a Claude Code that is not signed in with your Claude account</summary>
<p>Run this in a terminal:</p>
<div class="copy"><code id="cli">claude mcp add --transport http --scope user echo-bridge ${e(origin)}/mcp --header "Authorization: Bearer ${e(token)}"</code><button class="quiet" type="button" data-copy="cli">Copy</button></div>
</details>
<p class="meta">The address contains your token, so treat it like a password.</p>`;
  return `<div class="card">
<h2>Connect your Claudes</h2>
${s.lastMcpAt === undefined ? steps : `<details>\n<summary>Done. The steps, in case you need them again</summary>\n${steps}\n</details>`}
</div>`;
}

/** Adding the key for voice answers, until there is one. The name is copied before the key, which is shown only once. */
const KEY_CARD = `<div class="card">
<h2>Turn on voice answers</h2>
<p>Optional: messages, questions and notes work without them. To talk with Claude itself, the bridge needs a Claude API key. Anthropic bills it by use, apart from any Claude plan: about a cent for a typical answer.</p>
<details>
<summary>Three steps, whenever you like</summary>
<ol class="steps">
<li>Open ${away('https://dash.cloudflare.com/?to=/:account/workers-and-pages', 'Workers &amp; Pages at Cloudflare')}, select <b>claude-echo-bridge</b>, then <b>Settings</b>. Under <b>Variables and Secrets</b> select <b>Add</b>, choose the type <b>Secret</b> and give it this name:
<div class="copy"><code id="key-name">ANTHROPIC_API_KEY</code><button class="quiet" type="button" data-copy="key-name">Copy</button></div></li>
<li>Open ${away('https://platform.claude.com/settings/keys', 'the API keys page of the Claude Console')}, sign in and select <b>Create key</b>. Use is paid in advance, so buy a little credit there if it asks for it. Copy the key; it is shown only once.</li>
<li>Back at Cloudflare, paste the key as the <b>Value</b> and select <b>Deploy</b>.</li>
</ol>
<p class="meta">Whoever has the key can spend your credit, so paste it there and nowhere else, not in a chat either.</p>
</details>
</div>`;

/** GET /app/<token>  — the owner's dashboard. The next setup step comes first; what is done moves to the end. */
export function dashboardPage(s: StatusSnapshot, origin: string, token: string, nonce: string): Response {
  const echo = echoCard(s, origin);
  const claudes = claudeCard(s, origin, token);
  const echoDone = Boolean(s.skillId);
  const claudesDone = s.lastMcpAt !== undefined;

  const body = `<h1>Claude Echo Bridge</h1>
<p class="dim">Your Claudes on one side, your Echo on the other. This page is private to whoever has the link.</p>
${skillMade(s) ? '' : echo}
${echoDone && !claudesDone ? claudes : ''}
<div id="live">${dashboardLists(s)}</div>
${echoDone || claudesDone ? '' : claudes}
${s.claudeConfigured ? '' : KEY_CARD}
<div class="card">
<h2>Say something on the Echo</h2>
<label for="text">Message</label>
<textarea id="text" maxlength="1500" placeholder="The build finished and all tests pass."></textarea>
<label for="from">From</label>
<input id="from" type="text" maxlength="40" value="Dashboard">
<div class="row">
<label><input id="question" type="checkbox"> Ask as a question (collect a spoken answer)</label>
<label><input id="urgent" type="checkbox"> Urgent</label>
<button id="send" type="button">Send</button>
</div>
<div id="sent" class="meta" role="status" aria-live="polite"></div>
</div>
${claudesDone ? claudes : ''}
${skillMade(s) ? echo : ''}`;

  const script = `
const token = ${JSON.stringify(token).replace(/</g, '\\u003c')};
const auth = { authorization: 'Bearer ' + token };
const $ = (id) => document.getElementById(id);
const setup = ${JSON.stringify(setupOf(s))};
async function refresh() {
  if (document.hidden) return;
  try {
    const res = await fetch('?part=live', { headers: auth, cache: 'no-store' });
    if (res.ok) { $('live').innerHTML = await res.text(); return true; }
  } catch (err) { /* offline: keep what is shown */ }
}
// Only the middle of the page is redrawn. Once a setup step is done the cards around it are out of date,
// so the page is made anew, unless that would wipe a half-typed message or the bridge cannot be reached.
async function catchUp() {
  if (await refresh() && $('live').querySelector('[data-setup]').dataset.setup !== setup && !$('text').value) { scrollTo(0, 0); location.reload(); }
}
setInterval(catchUp, 15000);
document.addEventListener('visibilitychange', catchUp);
$('send').addEventListener('click', async () => {
  const text = $('text').value.trim();
  if (!text) { $('sent').textContent = 'Type a message first.'; return; }
  $('sent').textContent = 'Sending…';
  try {
    const res = await fetch('/api/say', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ text, from: $('from').value, question: $('question').checked, urgent: $('urgent').checked }),
    });
    const body = await res.json();
    $('sent').textContent = res.ok ? body.id + ': ' + body.delivery : (body.error || 'That did not work.');
    // The list above grows by this message and pushes the confirmation down, so bring it back into view.
    if (res.ok) { $('text').value = ''; await refresh(); $('sent').scrollIntoView({ block: 'nearest' }); }
  } catch (err) { $('sent').textContent = 'Could not reach the bridge.'; }
});
document.querySelectorAll('[data-copy]').forEach((button) => {
  const label = button.textContent;
  button.addEventListener('click', async () => {
    const source = $(button.dataset.copy);
    try { await navigator.clipboard.writeText(source.textContent); button.textContent = 'Copied'; }
    catch (err) { source.hidden = false; button.textContent = 'Select and copy'; }
    setTimeout(() => { button.textContent = label; }, 1600);
  });
});
// The pairing buttons live in the part of the page that is redrawn, so listen on the page itself.
document.addEventListener('click', async (event) => {
  const button = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (!button) return;
  const forget = button.dataset.action === 'unpair';
  if (forget && !confirm('Forget the paired Alexa skill? Your Echo stops working with the bridge until you say a new pairing code to it.')) return;
  button.disabled = true;
  try { await fetch(forget ? '/api/unpair' : '/api/pairing-code', { method: 'POST', headers: auth }); }
  catch (err) { /* the redraw below shows what is true now */ }
  catchUp();
});
`;
  return page('Claude Echo Bridge', body, nonce, script);
}

export function htmlFragment(html: string): Response {
  return new Response(html, { headers: HEADERS() });
}
