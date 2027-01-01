// End-to-end check: runs the real Worker in Cloudflare's local runtime (wrangler dev) and drives it
// the way Alexa and a Claude client would: signed Alexa requests, a real MCP client, and a stand-in
// for the Claude API. Run with:  npm run e2e
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestPki, signedAlexaRequest } from '../helpers/alexa-sign.mjs';
import { intent, launch, say, sessionEnded, speechOf, TEST_SKILL_ID } from '../helpers/alexa-requests.mjs';
import { startMockAnthropicServer } from '../helpers/anthropic-mock.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOKEN = 'e2e-token-0123456789abcdef';
const PORT = 8700 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${String(err?.message ?? err).split('\n').join('\n        ')}`);
  }
}

// --- supporting servers ------------------------------------------------------------------------

const pki = await createTestPki();
const strangerPki = await createTestPki();
const certServer = http.createServer((req, res) => {
  if (req.url === '/echo.api/chain.pem') {
    res.writeHead(200, { 'content-type': 'application/x-pem-file' });
    res.end(pki.chainPem);
  } else {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => certServer.listen(0, '127.0.0.1', resolve));
const CERT_PREFIX = `http://127.0.0.1:${certServer.address().port}/echo.api/`;
const CERT_URL = `${CERT_PREFIX}chain.pem`;

let claudeScript = () => ({ pieces: ['Okay.'] });
const claude = await startMockAnthropicServer((body, n) => claudeScript(body, n));

// --- the Worker ----------------------------------------------------------------------------------

mkdirSync(path.join(root, 'test/e2e/.tmp'), { recursive: true });
const stateDir = mkdtempSync(path.join(root, 'test/e2e/.tmp/state-'));
const vars = {
  BRIDGE_TOKEN: TOKEN,
  ANTHROPIC_API_KEY: 'sk-ant-e2e-not-a-real-key',
  ANTHROPIC_BASE_URL: claude.url,
  ALEXA_CERT_URL_PREFIX: CERT_PREFIX,
  // The owner renamed the skill: every hint the bridge gives has to use the new name.
  SKILL_NAME: 'Garage Helper',
};
const wrangler = spawn(
  'npx',
  [
    'wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', stateDir,
    '--show-interactive-dev-session=false', '--log-level', 'warn',
    ...Object.entries(vars).flatMap(([key, value]) => ['--var', `${key}:${value}`]),
  ],
  // Its own process group, so the runtime it starts can be stopped along with it.
  { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
);
let wranglerLog = '';
wrangler.stdout.on('data', (chunk) => (wranglerLog += chunk));
wrangler.stderr.on('data', (chunk) => (wranglerLog += chunk));

function signalWorker(signal) {
  try {
    process.kill(-wrangler.pid, signal);
  } catch {
    // already gone
  }
}

async function shutdown() {
  signalWorker('SIGTERM');
  await Promise.race([new Promise((resolve) => wrangler.once('exit', resolve)), sleep(4000)]);
  signalWorker('SIGKILL');
  certServer.closeAllConnections();
  certServer.close();
  await Promise.race([claude.close(), sleep(1000)]);
  rmSync(stateDir, { recursive: true, force: true });
}

async function waitForWorker() {
  for (let i = 0; i < 120; i += 1) {
    if (wrangler.exitCode !== null) throw new Error(`wrangler dev exited early:\n${wranglerLog}`);
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error(`wrangler dev did not start:\n${wranglerLog}`);
}

// --- helpers --------------------------------------------------------------------------------------

/** Sends a signed Alexa request and returns { status, json }. */
async function alexa(envelope, { signWith = pki, mutateBody } = {}) {
  const signed = signedAlexaRequest(signWith, envelope, { certUrl: CERT_URL });
  const body = mutateBody ? mutateBody(signed.body) : signed.body;
  const res = await fetch(`${BASE}/alexa`, { method: 'POST', headers: signed.headers, body });
  const raw = await res.text();
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    json = { raw };
  }
  return { status: res.status, json, speech: speechOf(json), attributes: json.sessionAttributes ?? {} };
}

const authed = { authorization: `Bearer ${TOKEN}` };

/** The pairing code as the owner would read it off the dashboard, or '' when none is shown. */
async function pairingCodeOnDashboard() {
  const html = await (await fetch(`${BASE}/app/${TOKEN}`)).text();
  return (/<p class="code"[^>]*>(\d{3}) (\d{3})<\/p>/.exec(html) ?? []).slice(1).join('');
}
const OTHER_SKILL = 'amzn1.ask.skill.someone-elses-skill';
const toolText = (result) => result.content.map((c) => c.text ?? '').join('\n');

async function withMcp(mode, fn, url = `${BASE}/mcp/${TOKEN}?from=Claude%20Code`) {
  const client = new Client({ name: 'e2e-client', version: '1.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

// --- the run --------------------------------------------------------------------------------------

try {
  await waitForWorker();
  console.log(`Worker running at ${BASE}\n`);

  await step('landing page and health check are public and show nothing private', async () => {
    assert.deepEqual(await (await fetch(`${BASE}/health`)).json(), { ok: true });
    const page = await (await fetch(`${BASE}/`)).text();
    assert.match(page, /The bridge is running/);
    assert.ok(!page.includes(TOKEN));
  });

  await step('everything else needs the bridge token', async () => {
    assert.equal((await fetch(`${BASE}/api/status`)).status, 401);
    assert.equal((await fetch(`${BASE}/api/status`, { headers: { authorization: 'Bearer wrong-token-wrong-token' } })).status, 401);
    assert.equal((await fetch(`${BASE}/mcp`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${BASE}/mcp/not-the-token`, { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await fetch(`${BASE}/app/not-the-token`)).status, 404);
    assert.equal((await fetch(`${BASE}/hook/not-the-token`, { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await fetch(`${BASE}/api/say`, { method: 'POST', body: '{"text":"hi"}' })).status, 401);
    // A pasted address with a doubled or trailing slash still works, and still needs the right token.
    assert.equal((await fetch(`${BASE}//app/${TOKEN}/`)).status, 200);
    assert.equal((await fetch(`${BASE}//app/not-the-token/`)).status, 404);
  });

  await step('Alexa: unsigned, forged and tampered requests are refused', async () => {
    const plain = await fetch(`${BASE}/alexa`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(launch()) });
    assert.equal(plain.status, 400);
    assert.match((await plain.json()).reason, /SignatureCertChainUrl header is missing/);

    const forged = await alexa(launch(), { signWith: strangerPki });
    assert.equal(forged.status, 400);
    assert.match(forged.json.reason, /signature does not match/);

    const tampered = await alexa(launch(), { mutateBody: (body) => body.replace('LaunchRequest', 'IntentRequest') });
    assert.equal(tampered.status, 400);

    const stale = await alexa(launch({ now: Date.now() - 10 * 60 * 1000 }));
    assert.equal(stale.status, 400);
    assert.match(stale.json.reason, /150 seconds/);

    const elsewhere = signedAlexaRequest(pki, launch(), { certUrl: 'https://example.com/echo.api/chain.pem' });
    const res = await fetch(`${BASE}/alexa`, { method: 'POST', headers: elsewhere.headers, body: elsewhere.body });
    assert.equal(res.status, 400);
    assert.equal((await fetch(`${BASE}/alexa`)).status, 405);
    const huge = await fetch(`${BASE}/alexa`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(300_000) });
    assert.equal(huge.status, 413);
  });

  await step('Alexa: a skill that has not said the pairing code learns nothing', async () => {
    const queued = await fetch(`${BASE}/api/say`, { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'The door code is 4821.', from: 'Private' }) });
    const { id } = await queued.json();
    for (const skillId of [TEST_SKILL_ID, OTHER_SKILL]) {
      for (const envelope of [launch({ skillId }), say('read my messages', { skillId }), intent('ReadMessagesIntent', {}, { skillId }), say('what is the door code', { skillId })]) {
        const res = await alexa(envelope);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.speech, 'This skill is not paired with your Claude bridge yet. Open your bridge dashboard, then say the six digit pairing code it shows.');
        assert.equal(res.json.response.shouldEndSession, false);
      }
    }
    assert.equal(claude.calls.length, 0, 'Claude must not be called for an unpaired skill');
    const message = await (await fetch(`${BASE}/api/messages/${id}`, { headers: authed })).json();
    assert.equal(message.message.deliveredAt, undefined);
    const status = await (await fetch(`${BASE}/api/status`, { headers: authed })).json();
    assert.equal(status.skillId, undefined);
    assert.deepEqual(status.pairing, {});
    const code = await pairingCodeOnDashboard();
    assert.match(code, /^[1-9]{6}$/);
    assert.ok(!JSON.stringify(status).includes(code), 'the code is for the dashboard only');
    // Withdraw the test message so the later steps start from an empty queue.
    await withMcp('auto', async (client) => {
      assert.match(toolText(await client.callTool({ name: 'echo_cancel', arguments: { id } })), /Withdrawn/);
      assert.match(toolText(await client.callTool({ name: 'echo_status', arguments: {} })), /^Echo: not paired/);
    });
  });

  await step('Alexa: saying the code from the dashboard pairs the skill, and other skills are then refused', async () => {
    const code = await pairingCodeOnDashboard();
    const wrong = code === '111111' ? '222222' : '111111';
    assert.equal((await alexa(say('1 2 3'))).speech, 'I heard 3 digits, and the pairing code has six. Say them one at a time.');
    assert.equal((await alexa(say(wrong, { skillId: OTHER_SKILL }))).speech, 'That code does not match. Check your bridge dashboard and say the six digits again.');
    assert.equal(await pairingCodeOnDashboard(), code, 'a wrong guess does not change the code');

    const paired = await alexa(say(code.split('').join(' ')));
    assert.equal(paired.status, 200, JSON.stringify(paired.json));
    assert.equal(paired.speech, 'Paired. This Echo is now connected to your Claude bridge. Ask me anything, or say read my messages.');
    assert.equal(await pairingCodeOnDashboard(), '', 'a used code is no longer shown');

    const first = await alexa(launch());
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.speech, 'Claude here. Go ahead.');
    assert.equal(first.json.response.shouldEndSession, false);
    assert.equal(first.json.response.directives[0].type, 'Dialog.ElicitSlot');

    // The spent code does not let a second skill in.
    const other = await alexa(say(code, { skillId: OTHER_SKILL }));
    assert.equal(other.status, 403);
    assert.equal((await alexa(launch({ skillId: OTHER_SKILL }))).status, 403);

    const status = await (await fetch(`${BASE}/api/status`, { headers: authed })).json();
    assert.equal(status.skillId, TEST_SKILL_ID);
    assert.equal(status.skillIdSource, 'paired');
    assert.equal(status.claudeConfigured, true);
    assert.equal(status.alexaVerification, true);
    assert.equal((await alexa(sessionEnded())).status, 200);
  });

  let questionId = '';
  for (const mode of ['legacy', 'auto']) {
    await step(`connector (${mode} protocol): lists its tools and queues a message`, async () => {
      await withMcp(mode, async (client) => {
        const tools = (await client.listTools()).tools.map((t) => t.name).sort();
        assert.deepEqual(tools, ['echo_ask', 'echo_cancel', 'echo_conversation', 'echo_get_answer', 'echo_inbox', 'echo_say', 'echo_status']);
        assert.match(client.getInstructions() ?? '', /Amazon Echo/);
        const said = await client.callTool({ name: 'echo_say', arguments: { text: `The ${mode} build finished and all tests pass.` } });
        assert.match(toolText(said), /Message m\d+ from "Claude Code"\. Queued\./);
        assert.match(toolText(said), /says "Alexa, open Garage Helper"/);
        assert.match(client.getInstructions() ?? '', /"Alexa, open Garage Helper"/);
      });
    });
  }

  await step('connector: asks a question and reports it as waiting', async () => {
    await withMcp('auto', async (client) => {
      const asked = await client.callTool({ name: 'echo_ask', arguments: { question: 'Should I deploy to production now?', from: 'Cowork' } });
      const text = toolText(asked);
      questionId = /Question (q\d+)/.exec(text)?.[1] ?? '';
      assert.ok(questionId, text);
      assert.match(text, /Status: waiting/);
      const status = toolText(await client.callTool({ name: 'echo_status', arguments: {} }));
      assert.match(status, /Echo: connected/);
      assert.match(status, /Waiting to be read out: 3 \(of which questions: 1\)/);
    });
  });

  await step('connector with the token in a header works too, and a wrong token does not', async () => {
    const client = new Client({ name: 'e2e-header', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: authed } }));
    assert.equal((await client.listTools()).tools.length, 7);
    await client.close();
  });

  let attributes = {};
  await step('Echo: opening the skill reads the messages out and asks the question', async () => {
    const opened = await alexa(launch());
    assert.equal(opened.status, 200);
    assert.match(opened.speech, /You have 2 new messages\./);
    assert.match(opened.speech, /First, from Claude Code, just now\. The legacy build finished and all tests pass\./);
    assert.match(opened.speech, /Next, from Claude Code, just now\. The auto build finished/);
    assert.match(opened.speech, /Cowork has a question for you\. Should I deploy to production now\?/);
    assert.deepEqual(opened.attributes.awaiting, { kind: 'answer', id: questionId });
    attributes = opened.attributes;
  });

  await step('Echo: the spoken answer goes back to the Claude that asked', async () => {
    const answered = await alexa(say('yes go ahead and deploy it', { attributes }));
    assert.match(answered.speech, /Thanks\. I'll pass that on to Cowork\./);
    await withMcp('auto', async (client) => {
      const answer = toolText(await client.callTool({ name: 'echo_get_answer', arguments: { question_id: questionId } }));
      assert.match(answer, /Status: answered/);
      assert.match(answer, /The user said: "Yes go ahead and deploy it"/);
    });
    // A session that did not ask, and so has no id, finds the answer too.
    await withMcp('legacy', async (client) => {
      const latest = toolText(await client.callTool({ name: 'echo_get_answer', arguments: {} }));
      assert.match(latest, /^Questions asked on the Echo, newest first:/);
      assert.ok(latest.includes(`- ${questionId} from "Cowork", asked just now: "Should I deploy to production now?"`), latest);
      assert.match(latest, /Answered just now\. The user said: "Yes go ahead and deploy it"/);
    });
    const again = await alexa(launch());
    assert.equal(again.speech, 'Claude here. Go ahead.');
  });

  await step('Echo: a voice note reaches the next Claude that checks, exactly once', async () => {
    const noted = await alexa(intent('NoteIntent', { note: 'remind claude code to update the changelog' }));
    assert.match(noted.speech, /Noted\. Your Claudes will see it\./);
    const viaChat = await alexa(say('tell claude code to bump the version number'));
    assert.match(viaChat.speech, /Noted/);
    const forCowork = await alexa(say('leave a note for cowork'));
    assert.equal(forCowork.speech, 'What should the note say?');
    const body = await alexa(say('draft the supplier email', { attributes: forCowork.json.sessionAttributes }));
    assert.match(body.speech, /Noted/);
    await withMcp('auto', async (client) => {
      const inbox = toolText(await client.callTool({ name: 'echo_inbox', arguments: {} }));
      assert.match(inbox, /Remind claude code to update the changelog/);
      assert.match(inbox, /\(new\): For Claude Code: Bump the version number/);
      assert.match(inbox, /\(new, kept for Cowork\): For Cowork: Draft the supplier email/);
      assert.match(inbox, /Those 2 new notes are now marked collected/);
      // Claude Code has nothing new, and the note for Cowork is still there for Cowork.
      assert.doesNotMatch(toolText(await client.callTool({ name: 'echo_inbox', arguments: {} })), /\(new\)/);
      const cowork = toolText(await client.callTool({ name: 'echo_inbox', arguments: { from: 'Cowork' } }));
      assert.match(cowork, /\(new\): For Cowork: Draft the supplier email\nThat new note is now marked collected\.$/);
      assert.equal(toolText(await client.callTool({ name: 'echo_inbox', arguments: { from: 'Cowork' } })), 'No new voice notes.');
      assert.equal(toolText(await client.callTool({ name: 'echo_inbox', arguments: {} })), 'No new voice notes.');
    });
  });

  await step('Echo: a question is answered by Claude, with the conversation carried forward', async () => {
    claudeScript = () => ({ pieces: ['Paris. ', 'It has been the capital since the tenth century.'] });
    const before = claude.calls.length;
    const one = await alexa(intent('LeadWhatIntent', { query: 'is the capital of france' }));
    assert.equal(one.status, 200, JSON.stringify(one.json));
    assert.equal(one.speech, 'Paris. It has been the capital since the tenth century.');
    const call = claude.calls[before];
    assert.equal(call.url, '/v1/messages');
    assert.equal(call.body.model, 'claude-opus-5-6');
    assert.equal(call.body.stream, true);
    assert.deepEqual(call.body.output_config, { effort: 'low' });
    assert.equal(call.body.fallbacks, 'default');
    assert.match(call.body.system, /Amazon Echo/);
    assert.deepEqual(call.body.messages, [{ role: 'user', content: 'What is the capital of france' }]);

    claudeScript = () => ({ pieces: ['About two million people live there.'] });
    const two = await alexa(say('how many people live there'));
    assert.equal(two.speech, 'About two million people live there.');
    const followUp = claude.calls[claude.calls.length - 1].body.messages;
    assert.deepEqual(followUp.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.equal(followUp[1].content, 'Paris. It has been the capital since the tenth century.');
  });

  await step('Echo: an answer slower than Alexa allows is split, and "continue" plays the rest', async () => {
    claudeScript = () => ({
      pieces: ['Here is the short version. ', 'It takes three steps. ', { text: 'First you mix, then you rest the dough, then you bake. ', delayMs: 7600 }, 'That is all.'],
    });
    const started = Date.now();
    const first = await alexa(say('how do i make bread'));
    const took = Date.now() - started;
    assert.ok(took < 7600, `answered in ${took} ms, which is too close to Alexa's 8 second limit`);
    assert.equal(first.speech, 'Here is the short version. It takes three steps. There is more. Say continue to hear the rest.');
    const rest = await alexa(intent('ContinueIntent'));
    assert.equal(rest.speech, 'First you mix, then you rest the dough, then you bake. That is all.');
    await withMcp('auto', async (client) => {
      const transcript = toolText(await client.callTool({ name: 'echo_conversation', arguments: { limit: 2 } }));
      assert.match(transcript, /User: How do i make bread/);
      assert.match(transcript, /Claude \(voice\): Here is the short version\. It takes three steps\. First you mix.*That is all\./);
    });
  });

  await step('Echo: a Claude API failure is spoken as a plain sentence and recorded', async () => {
    claudeScript = () => ({ status: 401, type: 'authentication_error', message: 'invalid x-api-key' });
    const failed = await alexa(say('what time is it in tokyo'));
    assert.match(failed.speech, /API key was rejected/);
    await sleep(300);
    const status = await (await fetch(`${BASE}/api/status`, { headers: authed })).json();
    assert.equal(status.lastError.where, 'claude');
    assert.match(status.lastError.message, /401/);
  });

  await step('Claude Code hooks become spoken notices, one per session, newest state only', async () => {
    const hook = (event) => fetch(`${BASE}/hook/${TOKEN}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) });
    const shop = { session_id: 'abc123', cwd: '/home/me/code/shop-backend' };
    await hook({ ...shop, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    assert.deepEqual(await (await hook({ ...shop, hook_event_name: 'Stop', last_assistant_message: 'First draft is done.' })).json(), {});
    await hook({ ...shop, hook_event_name: 'Stop', last_assistant_message: 'I fixed the failing test in `cart.ts` and pushed the branch. Details: https://example.com/pr/1' });
    // A minute after it stops, Claude Code reports that it is waiting: that must not replace what it finished.
    await hook({ ...shop, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    await hook({ ...shop, hook_event_name: 'Notification', notification_type: 'auth_success', message: 'Signed in' });
    await hook({ session_id: 'zzz999', cwd: '/home/me/code/website', hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    await hook({ ...shop, hook_event_name: 'PreToolUse' });
    const header = await fetch(`${BASE}/hook`, { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: 'not json' });
    assert.equal(header.status, 200);
    const opened = await alexa(launch());
    assert.match(opened.speech, /You have 2 new messages\./);
    assert.match(opened.speech, /Claude Code finished in shop backend\. I fixed the failing test in cart\.ts and pushed the branch\./);
    assert.match(opened.speech, /Claude Code is waiting for you in website\./);
    assert.ok(!opened.speech.includes('First draft'), 'the older notice should have been replaced');
    assert.ok(!opened.speech.includes('needs your approval'), 'a session that has finished no longer needs approval');
    assert.ok(!opened.speech.includes('https://'), 'web addresses should not be read out');
  });

  await step('the Claude Code plugin: its hook command delivers a notice and its connector address works', async () => {
    const hooks = JSON.parse(readFileSync(path.join(root, 'integrations/claude-code/hooks/hooks.json'), 'utf8')).hooks;
    const settings = { bridge_url: BASE, bridge_token: TOKEN, announce: 'notification,stop' };
    const fill = (text, values) => text.replace(/\$\{user_config\.(\w+)\}/g, (_m, key) => values[key]);
    const run = (entry, values, event) =>
      new Promise((resolve, reject) => {
        const child = spawn(entry.command, entry.args.map((arg) => fill(arg, values)), { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout }));
        child.stdin.end(JSON.stringify(event));
      });
    for (const name of ['Notification', 'Stop']) assert.equal(hooks[name][0].hooks[0].command, 'curl');
    const event = { hook_event_name: 'Stop', session_id: 'plugin-1', cwd: '/home/me/code/plugin-test', last_assistant_message: 'Done from the plugin.' };
    const sent = await run(hooks.Stop[0].hooks[0], settings, event);
    assert.equal(sent.code, 0);
    assert.equal(sent.stdout.trim(), '{}');
    const refused = await run(hooks.Stop[0].hooks[0], { ...settings, bridge_token: 'wrong-token-0123456789' }, event);
    assert.notEqual(refused.code, 0);
    assert.equal(refused.stdout.trim(), '', 'a refused hook must print nothing for Claude Code to misread');
    const silent = await run(hooks.Stop[0].hooks[0], { ...settings, announce: 'none' }, { ...event, session_id: 'plugin-2' });
    assert.equal(silent.code, 0);
    const onlyNotices = await run(hooks.Stop[0].hooks[0], { ...settings, announce: 'notification' }, { ...event, session_id: 'plugin-3' });
    assert.equal(onlyNotices.code, 0);
    const opened = await alexa(launch());
    assert.equal(opened.speech, 'Message from Claude Code, just now. Claude Code finished in plugin test. Done from the plugin. That is everything. What would you like to ask?');
    // The setting may be typed with spaces instead of commas, and the same command serves both hooks.
    const spaced = { ...settings, announce: 'notification stop' };
    const asked = await run(hooks.Notification[0].hooks[0], spaced, { hook_event_name: 'Notification', notification_type: 'permission_prompt', session_id: 'plugin-4', cwd: '/home/me/code/plugin-test', message: 'Claude needs your permission to use Bash' });
    assert.equal(asked.code, 0);
    assert.equal(asked.stdout.trim(), '{}');
    const again = await alexa(launch());
    assert.equal(again.speech, 'Message from Claude Code, just now. Claude Code needs your approval in plugin test. Claude needs your permission to use Bash That is everything. What would you like to ask?');

    // The plugin's connector entry, filled in the way Claude Code would, reaches the same tools
    // (even when the address was typed with a slash at the end).
    const servers = JSON.parse(readFileSync(path.join(root, 'integrations/claude-code/.mcp.json'), 'utf8')).mcpServers;
    const server = servers['echo-bridge'];
    assert.equal(server.type, 'http');
    for (const bridgeUrl of [BASE, `${BASE}/`]) {
      await withMcp(
        'auto',
        async (client) => {
          const { tools } = await client.listTools();
          assert.ok(tools.some((t) => t.name === 'echo_say'));
        },
        fill(server.url, { ...settings, bridge_url: bridgeUrl }),
      );
    }
    assert.equal(fill(server.url, settings), `${BASE}/mcp/${TOKEN}`, 'must match the address given to the Claude apps, so Claude Code connects once');
  });

  await step('HTTP API: say, read back, inbox and dashboard', async () => {
    const res = await fetch(`${BASE}/api/say`, { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'The backup finished.', from: 'Backup script' }) });
    const said = await res.json();
    assert.equal(res.status, 200);
    assert.match(said.id, /^m\d+$/);
    const message = await (await fetch(`${BASE}/api/messages/${said.id}`, { headers: authed })).json();
    assert.equal(message.message.text, 'The backup finished.');
    assert.equal((await fetch(`${BASE}/api/say`, { method: 'POST', headers: authed, body: '{}' })).status, 400);
    const inbox = await (await fetch(`${BASE}/api/inbox?all=1`, { headers: authed })).json();
    assert.equal(inbox.notes.length, 3);

    const page = await fetch(`${BASE}/app/${TOKEN}`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /Echo connected/);
    assert.ok(html.includes(`${BASE}/mcp/${TOKEN}`));
    assert.match(html, /The backup finished\./);
    assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'nonce-/);
    const live = await (await fetch(`${BASE}/app/${TOKEN}?part=live`)).text();
    assert.match(live, /Voice answers on/);
    assert.ok(!live.includes('<script'));
  });

  await step('state survives across requests: counters and history are all there', async () => {
    const status = await (await fetch(`${BASE}/api/status`, { headers: authed })).json();
    assert.equal(status.skillName, 'Garage Helper');
    assert.ok(status.alexaRequests >= 12, `alexaRequests=${status.alexaRequests}`);
    assert.ok(status.mcpCalls >= 8, `mcpCalls=${status.mcpCalls}`);
    assert.equal(status.waitingMessages, 1);
    assert.equal(status.unreadNotes, 0);
    assert.ok(status.recentTurns.length >= 6);
  });

  await step('forgetting the skill closes the bridge to it until a new code is said', async () => {
    assert.equal((await fetch(`${BASE}/api/pairing-code`, { method: 'POST', headers: authed })).status, 409);
    assert.equal((await fetch(`${BASE}/api/unpair`, { method: 'POST' })).status, 401);
    const res = await fetch(`${BASE}/api/unpair`, { method: 'POST', headers: authed });
    assert.equal(res.status, 200);
    const closed = await alexa(launch());
    assert.match(closed.speech, /^This skill is not paired with your Claude bridge yet\./);
    assert.match(await (await fetch(`${BASE}/app/${TOKEN}`)).text(), /“Alexa, open Garage Helper”/);
    const first = await pairingCodeOnDashboard();
    assert.match(first, /^[1-9]{6}$/);
    assert.equal((await fetch(`${BASE}/api/pairing-code`, { method: 'POST', headers: authed })).status, 200);
    const second = await pairingCodeOnDashboard();
    assert.match(second, /^[1-9]{6}$/);
    assert.notEqual(second, first);
    assert.match((await alexa(say(first))).speech, /^That code does not match/);
    assert.match((await alexa(say(second))).speech, /^Paired\./);
    const live = await (await fetch(`${BASE}/app/${TOKEN}?part=live`)).text();
    assert.match(live, /Echo connected/);
  });
} catch (err) {
  results.push({ name: 'setup', ok: false });
  console.log(`  FAIL  setup\n        ${err?.stack ?? err}`);
} finally {
  await shutdown();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} end-to-end checks passed.`);
if (failed.length && wranglerLog.trim()) console.log(`\n--- wrangler output ---\n${wranglerLog.trim().slice(-4000)}`);
process.exit(failed.length ? 1 : 0);
