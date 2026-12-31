// Builds a throwaway certificate chain and signs requests the way Alexa does, so the bridge's
// signature check can be exercised without Amazon. Nothing here is a real credential.
import 'reflect-metadata';
import { createSign, KeyObject, webcrypto } from 'node:crypto';
import * as x509 from '@peculiar/x509';

x509.cryptoProvider.set(webcrypto);

const ALG = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 2048 };
const day = 24 * 60 * 60 * 1000;
let serial = 1;

async function issue({ subject, issuer, keys, signingKey, ca, san, notBefore, notAfter }) {
  const extensions = [new x509.BasicConstraintsExtension(ca, undefined, true)];
  if (san) extensions.push(new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: san }]));
  return x509.X509CertificateGenerator.create({
    serialNumber: String(serial++).padStart(2, '0'),
    subject,
    issuer,
    notBefore: notBefore ?? new Date(Date.now() - day),
    notAfter: notAfter ?? new Date(Date.now() + 30 * day),
    signingAlgorithm: ALG,
    publicKey: keys.publicKey,
    signingKey,
    extensions,
  });
}

/**
 * @param {{ leafSan?: string, leafNotBefore?: Date, leafNotAfter?: Date, brokenChain?: boolean }} [opts]
 * @returns {Promise<{ chainPem: string, leafPem: string, signBody(body: string): string }>}
 */
export async function createTestPki(opts = {}) {
  const gen = () => webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const [rootKeys, interKeys, leafKeys, strayKeys] = await Promise.all([gen(), gen(), gen(), gen()]);
  const root = await issue({ subject: 'CN=Test Root CA', issuer: 'CN=Test Root CA', keys: rootKeys, signingKey: rootKeys.privateKey, ca: true });
  const inter = await issue({ subject: 'CN=Test Issuing CA', issuer: 'CN=Test Root CA', keys: interKeys, signingKey: rootKeys.privateKey, ca: true });
  const leaf = await issue({
    subject: 'CN=echo-api.amazon.com',
    issuer: 'CN=Test Issuing CA',
    keys: leafKeys,
    // A broken chain is a leaf that names the right issuer but was signed by someone else.
    signingKey: opts.brokenChain ? strayKeys.privateKey : interKeys.privateKey,
    ca: false,
    san: opts.leafSan ?? 'echo-api.amazon.com',
    notBefore: opts.leafNotBefore,
    notAfter: opts.leafNotAfter,
  });
  const leafPem = leaf.toString('pem');
  const privateKey = KeyObject.from(leafKeys.privateKey);
  return {
    leafPem,
    chainPem: [leafPem, inter.toString('pem'), root.toString('pem')].join('\n'),
    signBody: (body) => createSign('RSA-SHA256').update(body, 'utf8').sign(privateKey, 'base64'),
  };
}

export const TEST_CERT_URL = 'https://s3.amazonaws.com/echo.api/echo-api-cert-test.pem';

/** A signed Alexa HTTP request: the exact body string plus the two signature headers. */
export function signedAlexaRequest(pki, envelope, opts = {}) {
  const body = typeof envelope === 'string' ? envelope : JSON.stringify(envelope);
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    SignatureCertChainUrl: opts.certUrl ?? TEST_CERT_URL,
    'Signature-256': pki.signBody(body),
  });
  return { body, headers };
}

/** A fetch that serves the chain for any URL and counts downloads. */
export function chainFetch(pki) {
  const fn = async (input) => {
    fn.urls.push(String(input));
    return new Response(pki.chainPem, { status: 200, headers: { 'content-type': 'application/x-pem-file' } });
  };
  fn.urls = [];
  return fn;
}
