import { X509Certificate } from 'node:crypto';
import { errorMessage } from '../util';

/**
 * Checks that an HTTP request really came from Alexa, following Amazon's rules for skills hosted
 * as a web service: the certificate chain URL, the signing certificate, the RSA SHA-256 signature
 * over the raw body, and the request timestamp.
 */

export interface AlexaVerifyOptions {
  /** Raw request body exactly as received. */
  body: string;
  headers: Headers;
  /** Current time, ms since epoch. */
  now: number;
  /** Used to download the certificate chain. */
  fetch: typeof fetch;
  /** Where chains may be downloaded from. Only local development and tests override this. */
  certUrlPrefix?: string;
  /** Allowed distance between the request timestamp and now. Amazon allows at most 150 seconds. */
  toleranceMs?: number;
}

export type AlexaVerifyResult = { ok: true } | { ok: false; reason: string };

const AMAZON_PREFIX = 'https://s3.amazonaws.com/echo.api/';
const SIGNING_NAME = 'echo-api.amazon.com';
const CACHE_MS = 60 * 60 * 1000;
const CACHE_ENTRIES = 8;
const REFRESH_AFTER_MS = 60 * 1000;
const MAX_CHAIN_BYTES = 64 * 1024;
const MAX_CHAIN_CERTS = 8;

interface CachedChain {
  at: number;
  certs: X509Certificate[];
  key: CryptoKey;
}

const cache = new Map<string, CachedChain>();

export function clearCertCache(): void {
  cache.clear();
}

class Rejected extends Error {}
const reject = (reason: string): never => {
  throw new Rejected(reason);
};

export async function verifyAlexaRequest(o: AlexaVerifyOptions): Promise<AlexaVerifyResult> {
  try {
    await check(o);
    return { ok: true };
  } catch (err) {
    if (err instanceof Rejected) return { ok: false, reason: err.message };
    return { ok: false, reason: `could not verify the request: ${errorMessage(err)}` };
  }
}

async function check(o: AlexaVerifyOptions): Promise<void> {
  const chainHeader = o.headers.get('SignatureCertChainUrl');
  const signatureHeader = o.headers.get('Signature-256');
  if (!chainHeader) reject('the SignatureCertChainUrl header is missing, so this request did not come from Alexa');
  if (!signatureHeader) reject('the Signature-256 header is missing, so this request did not come from Alexa');

  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = Uint8Array.from(atob(signatureHeader!.trim()), (c) => c.charCodeAt(0));
  } catch {
    return reject('the Signature-256 header is not valid base64');
  }
  const body = new TextEncoder().encode(o.body);
  const url = normalizeChainUrl(chainHeader!, o.certUrlPrefix);

  const matches = async (): Promise<{ valid: boolean; cachedFor: number }> => {
    const { chain, cached } = await loadChain(url, o);
    try {
      checkDates(chain.certs, o.now);
    } catch (err) {
      cache.delete(url);
      throw err;
    }
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', chain.key, signature, body);
    return { valid, cachedFor: cached ? o.now - chain.at : 0 };
  };

  let result = await matches();
  if (!result.valid && result.cachedFor > REFRESH_AFTER_MS) {
    // Amazon may have replaced the file behind this URL: download it again, at most once a minute.
    cache.delete(url);
    result = await matches();
  }
  if (!result.valid) reject('the signature does not match the request body');

  checkTimestamp(o.body, o.now, o.toleranceMs ?? 150_000);
}

/** Validates the certificate chain URL and returns the normalised URL to download. */
export function normalizeChainUrl(raw: string, prefixOverride?: string): string {
  let url: URL;
  try {
    // The URL parser lowercases scheme and host and resolves dot segments.
    url = new URL(raw.trim());
  } catch {
    return reject('the certificate chain URL is not a valid URL');
  }
  url.hash = '';
  url.pathname = url.pathname.replace(/\/{2,}/g, '/');
  if (url.username || url.password) reject('the certificate chain URL must not contain credentials');

  if (prefixOverride) {
    if (!url.href.startsWith(prefixOverride)) reject(`the certificate chain URL does not start with ${prefixOverride}`);
    return url.href;
  }
  if (url.protocol !== 'https:') reject('the certificate chain URL is not https');
  if (url.hostname !== 's3.amazonaws.com') reject('the certificate chain URL is not on s3.amazonaws.com');
  if (url.port !== '' && url.port !== '443') reject('the certificate chain URL uses a port other than 443');
  if (!url.pathname.startsWith('/echo.api/')) reject('the certificate chain URL path does not start with /echo.api/');
  return url.href;
}

async function loadChain(url: string, o: AlexaVerifyOptions): Promise<{ chain: CachedChain; cached: boolean }> {
  const hit = cache.get(url);
  if (hit && o.now - hit.at < CACHE_MS && o.now >= hit.at) return { chain: hit, cached: true };

  let pem: string;
  try {
    // Redirects are not followed: the chain has to come from the validated URL itself.
    const res = await o.fetch(url, { redirect: 'manual' });
    if (res.status !== 200) return reject(`downloading the certificate chain failed with HTTP ${res.status}`);
    pem = await res.text();
  } catch (err) {
    if (err instanceof Rejected) throw err;
    return reject(`downloading the certificate chain failed: ${errorMessage(err)}`);
  }
  if (pem.length > MAX_CHAIN_BYTES) reject('the certificate chain is unexpectedly large');

  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length < 2) reject('the certificate chain does not contain a signing certificate and its issuer');
  if (blocks.length > MAX_CHAIN_CERTS) reject('the certificate chain has too many certificates');
  let certs: X509Certificate[];
  try {
    certs = blocks.map((block) => new X509Certificate(block));
  } catch {
    return reject('the certificate chain could not be parsed');
  }

  const signing = certs[0]!;
  const names = (signing.subjectAltName ?? '').split(',').map((entry) => entry.trim().toLowerCase());
  if (!names.includes(`dns:${SIGNING_NAME}`)) reject(`the signing certificate is not for ${SIGNING_NAME}`);

  // Each certificate must be issued by the next one. No root store is pinned here: the chain is
  // trusted because it was downloaded over TLS from Amazon's own bucket at the URL checked above.
  for (let i = 0; i < certs.length - 1; i += 1) {
    const issuer = certs[i + 1]!;
    if (!certs[i]!.checkIssued(issuer) || !certs[i]!.verify(issuer.publicKey)) {
      reject('the certificate chain is broken: a certificate is not signed by the next one');
    }
  }

  if (signing.publicKey.asymmetricKeyType !== 'rsa') reject('the signing certificate does not hold an RSA key');
  const spki = signing.publicKey.export({ type: 'spki', format: 'der' });
  const key = await crypto.subtle.importKey(
    'spki',
    new Uint8Array(spki),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  const entry: CachedChain = { at: o.now, certs, key };
  if (cache.size >= CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(url, entry);
  return { chain: entry, cached: false };
}

function checkDates(certs: X509Certificate[], now: number): void {
  certs.forEach((cert, i) => {
    const what = i === 0 ? 'the signing certificate' : 'a certificate in the chain';
    const from = Date.parse(cert.validFrom);
    const to = Date.parse(cert.validTo);
    if (Number.isNaN(from) || Number.isNaN(to)) reject(`${what} has unreadable validity dates`);
    if (now < from) reject(`${what} is not valid yet`);
    if (now > to) reject(`${what} has expired`);
  });
}

function checkTimestamp(body: string, now: number, toleranceMs: number): void {
  let timestamp: unknown;
  try {
    timestamp = (JSON.parse(body) as { request?: { timestamp?: unknown } })?.request?.timestamp;
  } catch {
    return reject('the request body is not valid JSON');
  }
  let at = Number.NaN;
  if (typeof timestamp === 'string') at = Date.parse(timestamp);
  else if (typeof timestamp === 'number') at = timestamp < 1e12 ? timestamp * 1000 : timestamp;
  if (Number.isNaN(at)) reject('the request has no readable timestamp');
  if (Math.abs(now - at) > toleranceMs) {
    reject(`the request timestamp is more than ${Math.round(toleranceMs / 1000)} seconds from the current time`);
  }
}
