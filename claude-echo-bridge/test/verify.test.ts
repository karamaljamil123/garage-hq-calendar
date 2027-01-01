import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearCertCache, normalizeChainUrl, verifyAlexaRequest } from '../src/alexa/verify';
import { chainFetch, createTestPki, signedAlexaRequest, TEST_CERT_URL } from './helpers/alexa-sign.mjs';

type Pki = Awaited<ReturnType<typeof createTestPki>>;
const now = Date.now();
const envelope = (timestamp = new Date(now).toISOString()) => ({
  version: '1.0',
  request: { type: 'LaunchRequest', requestId: 'r1', timestamp, locale: 'en-US' },
});

let pki: Pki;
beforeAll(async () => {
  pki = await createTestPki();
});
beforeEach(() => clearCertCache());

async function verify(req: { body: string; headers: Headers }, extra: Partial<Parameters<typeof verifyAlexaRequest>[0]> = {}, use: Pki = pki) {
  return verifyAlexaRequest({ ...req, now, fetch: chainFetch(use), ...extra });
}
const reason = (r: Awaited<ReturnType<typeof verifyAlexaRequest>>) => (r.ok ? 'ok' : r.reason);

describe('Alexa request verification', () => {
  it('accepts a correctly signed, fresh request', async () => {
    expect(await verify(signedAlexaRequest(pki, envelope()))).toEqual({ ok: true });
  });

  it('accepts the URL forms Amazon documents as valid and normalises them', () => {
    const want = 'https://s3.amazonaws.com/echo.api/echo-api-cert.pem';
    expect(normalizeChainUrl('https://s3.amazonaws.com/echo.api/echo-api-cert.pem')).toBe(want);
    expect(normalizeChainUrl('https://s3.amazonaws.com:443/echo.api/echo-api-cert.pem')).toBe(want);
    expect(normalizeChainUrl('https://s3.amazonaws.com/echo.api/../echo.api/echo-api-cert.pem')).toBe(want);
    expect(normalizeChainUrl('HTTPS://S3.AMAZONAWS.COM/echo.api//echo-api-cert.pem#frag')).toBe(want);
  });

  it.each([
    ['http://s3.amazonaws.com/echo.api/echo-api-cert.pem', /not https/],
    ['https://notamazon.com/echo.api/echo-api-cert.pem', /not on s3\.amazonaws\.com/],
    ['https://s3.amazonaws.com.evil.example/echo.api/echo-api-cert.pem', /not on s3\.amazonaws\.com/],
    ['https://s3.amazonaws.com/EcHo.aPi/echo-api-cert.pem', /does not start with \/echo\.api\//],
    ['https://s3.amazonaws.com/invalid.path/echo-api-cert.pem', /does not start with \/echo\.api\//],
    ['https://s3.amazonaws.com/echo.api/../evil/cert.pem', /does not start with \/echo\.api\//],
    ['https://s3.amazonaws.com/echo.api/%2e%2e/evil/cert.pem', /does not start with \/echo\.api\//],
    ['https://s3.amazonaws.com:563/echo.api/echo-api-cert.pem', /port other than 443/],
    ['https://user:pw@s3.amazonaws.com/echo.api/echo-api-cert.pem', /credentials/],
    ['not a url', /not a valid URL/],
  ])('rejects certificate URL %s', async (certUrl, expected) => {
    const result = await verify(signedAlexaRequest(pki, envelope(), { certUrl }));
    expect(reason(result)).toMatch(expected);
  });

  it('rejects requests without the Alexa headers', async () => {
    const req = signedAlexaRequest(pki, envelope());
    const noUrl = new Headers(req.headers);
    noUrl.delete('SignatureCertChainUrl');
    expect(reason(await verify({ body: req.body, headers: noUrl }))).toMatch(/SignatureCertChainUrl header is missing/);
    const noSig = new Headers(req.headers);
    noSig.delete('Signature-256');
    expect(reason(await verify({ body: req.body, headers: noSig }))).toMatch(/Signature-256 header is missing/);
  });

  it('rejects a tampered body, a wrong signature and a signature that is not base64', async () => {
    const req = signedAlexaRequest(pki, envelope());
    expect(reason(await verify({ body: req.body.replace('LaunchRequest', 'IntentRequest'), headers: req.headers }))).toMatch(/does not match/);

    const other = await createTestPki();
    const forged = new Headers(req.headers);
    forged.set('Signature-256', other.signBody(req.body));
    expect(reason(await verify({ body: req.body, headers: forged }))).toMatch(/does not match/);

    const garbage = new Headers(req.headers);
    garbage.set('Signature-256', '***not base64***');
    expect(reason(await verify({ body: req.body, headers: garbage }))).toMatch(/not valid base64/);
  });

  it('rejects stale and future timestamps, and bodies without one', async () => {
    const old = signedAlexaRequest(pki, envelope(new Date(now - 151_000).toISOString()));
    expect(reason(await verify(old))).toMatch(/more than 150 seconds/);
    const future = signedAlexaRequest(pki, envelope(new Date(now + 151_000).toISOString()));
    expect(reason(await verify(future))).toMatch(/more than 150 seconds/);
    expect(await verify(signedAlexaRequest(pki, envelope(new Date(now - 149_000).toISOString())))).toEqual({ ok: true });
    expect(reason(await verify(signedAlexaRequest(pki, { request: { type: 'LaunchRequest' } })))).toMatch(/no readable timestamp/);
    expect(reason(await verify(signedAlexaRequest(pki, 'this is not json')))).toMatch(/not valid JSON/);
  });

  it('rejects a signing certificate that is expired, not yet valid, or for another name', async () => {
    const day = 24 * 60 * 60 * 1000;
    const expired = await createTestPki({ leafNotBefore: new Date(now - 10 * day), leafNotAfter: new Date(now - day) });
    expect(reason(await verify(signedAlexaRequest(expired, envelope()), {}, expired))).toMatch(/signing certificate has expired/);
    const early = await createTestPki({ leafNotBefore: new Date(now + day), leafNotAfter: new Date(now + 10 * day) });
    expect(reason(await verify(signedAlexaRequest(early, envelope()), {}, early))).toMatch(/signing certificate is not valid yet/);
    const wrongName = await createTestPki({ leafSan: 'echo-api.example.com' });
    expect(reason(await verify(signedAlexaRequest(wrongName, envelope()), {}, wrongName))).toMatch(/not for echo-api\.amazon\.com/);
  });

  it('rejects a chain whose links do not verify', async () => {
    const broken = await createTestPki({ brokenChain: true });
    expect(reason(await verify(signedAlexaRequest(broken, envelope()), {}, broken))).toMatch(/chain is broken/);
  });

  it('rejects download failures, redirects, garbage and a lone certificate', async () => {
    const req = signedAlexaRequest(pki, envelope());
    const respond = (status: number, text = '') => ({ fetch: (async () => new Response(text, { status })) as unknown as typeof fetch });
    expect(reason(await verify(req, respond(404)))).toMatch(/HTTP 404/);
    expect(reason(await verify(req, respond(200, 'hello')))).toMatch(/does not contain a signing certificate/);
    expect(reason(await verify(req, respond(200, pki.leafPem)))).toMatch(/does not contain a signing certificate/);
    const bad = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
    expect(reason(await verify(req, respond(200, bad + bad)))).toMatch(/could not be parsed/);
    const redirect = { fetch: (async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x.pem' } })) as unknown as typeof fetch };
    expect(reason(await verify(req, redirect))).toMatch(/HTTP 302/);
    const offline = { fetch: (async () => { throw new Error('network down'); }) as unknown as typeof fetch };
    expect(reason(await verify(req, offline))).toMatch(/network down/);
  });

  it('downloads a chain once and reuses it, until the cache is cleared', async () => {
    const fetch = chainFetch(pki);
    const run = () => verifyAlexaRequest({ ...signedAlexaRequest(pki, envelope()), now, fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await run()).toEqual({ ok: true });
    expect(await run()).toEqual({ ok: true });
    expect(fetch.urls).toEqual([TEST_CERT_URL]);
    clearCertCache();
    expect(await run()).toEqual({ ok: true });
    expect(fetch.urls).toHaveLength(2);
  });

  it('downloads the chain again when a cached one stops matching', async () => {
    const replaced = await createTestPki();
    let serving = pki;
    const urls: string[] = [];
    const fetch = (async (input: unknown) => {
      urls.push(String(input));
      return new Response(serving.chainPem, { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    expect(await verifyAlexaRequest({ ...signedAlexaRequest(pki, envelope()), now, fetch })).toEqual({ ok: true });

    // The file behind the URL changes. Within a minute the old copy is still trusted...
    serving = replaced;
    const soon = now + 30_000;
    const next = (at: number) => signedAlexaRequest(replaced, envelope(new Date(at).toISOString()));
    expect(reason(await verifyAlexaRequest({ ...next(soon), now: soon, fetch }))).toMatch(/does not match/);
    expect(urls).toHaveLength(1);
    // ...after that a mismatch triggers one fresh download.
    const later = now + 120_000;
    expect(await verifyAlexaRequest({ ...next(later), now: later, fetch })).toEqual({ ok: true });
    expect(urls).toHaveLength(2);
  });

  it('does not cache a chain that failed its checks', async () => {
    const wrongName = await createTestPki({ leafSan: 'other.example.com' });
    expect((await verify(signedAlexaRequest(pki, envelope()), {}, wrongName)).ok).toBe(false);
    // Same URL, now serving the good chain: must be fetched again and accepted.
    expect(await verify(signedAlexaRequest(pki, envelope()))).toEqual({ ok: true });
  });

  it('only accepts another download location when one is configured', async () => {
    const certUrl = 'http://127.0.0.1:9999/certs/test.pem';
    const req = signedAlexaRequest(pki, envelope(), { certUrl });
    expect(reason(await verify(req))).toMatch(/not https/);
    expect(await verify(req, { certUrlPrefix: 'http://127.0.0.1:9999/certs/' })).toEqual({ ok: true });
    expect(reason(await verify(req, { certUrlPrefix: 'http://127.0.0.1:9999/other/' }))).toMatch(/does not start with/);
  });
});

describe('a real Amazon certificate chain', () => {
  // Downloaded from https://s3.amazonaws.com/echo.api/ in December 2026; its signing certificate
  // is valid from 28 July 2026 to 10 February 2027. Public certificates only, no keys.
  const realChain = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amazon-echo-api-chain-2026.pem'), 'utf8');
  const realUrl = 'https://s3.amazonaws.com/echo.api/echo-api-cert-EUAmazon-prod-30584302.pem';
  const serveReal = (async () => new Response(realChain)) as unknown as typeof fetch;
  const request = (at: number) => {
    const body = JSON.stringify(envelope(new Date(at).toISOString()));
    // A made-up signature of the right length: only Amazon holds the key that could make a real one.
    const headers = new Headers({ SignatureCertChainUrl: realUrl, 'Signature-256': btoa('x'.repeat(256)) });
    return { body, headers };
  };

  it('passes every check except the signature, which only Amazon can produce', async () => {
    const at = Date.UTC(2026, 11, 30);
    const result = await verifyAlexaRequest({ ...request(at), now: at, fetch: serveReal });
    expect(reason(result)).toBe('the signature does not match the request body');
  });

  it('is refused once its signing certificate has expired', async () => {
    const at = Date.UTC(2027, 2, 1);
    const result = await verifyAlexaRequest({ ...request(at), now: at, fetch: serveReal });
    expect(reason(result)).toBe('the signing certificate has expired');
  });
});
