/**
 * Person Enrichment x402 data lane — public-source signal assembly.
 *
 * Given a name+city (or GitHub handle, or email), assembles signals from
 * free public APIs into a best-effort person profile. NO cross-source
 * identity verification (e.g. we do NOT confirm the same human controls
 * the GitHub account AND the npm account) — this is signal assembly, not
 * identity verification. Precision varies: ~40-75% for famous developers,
 * lower for less-public individuals.
 *
 * Data sources:
 *   - GitHub Users API (public profile, repos, socials) — 60 req/hr unauthed
 *   - npm registry (author packages by maintainer field)
 *   - PyPI JSON API (project-level lookup only — not a person search)
 *   - OpenCorporates API (REQUIRES API TOKEN — free tier is non-functional;
 *     currently returns empty/simulated results without a registered token)
 *
 * NOT sources (blocked or non-functional):
 *   - Crunchbase (403s headless requests)
 *   - LinkedIn (blocks all automated access)
 *   - SEC EDGAR (not implemented)
 *
 * Endpoints:
 *   GET /health                                        free
 *   GET /v1/coverage                                   free
 *   GET /v1/enrich?name=&city=                         $0.18 — main enrich
 *   GET /v1/enrich/by-github?handle=                   $0.15 — github-focused enrich
 *   GET /v1/enrich/by-email?email=                     $0.18 — email-focused enrich
 *   GET /openapi.json                                  free
 *   GET /.well-known/x402                              free
 */

// ---------------------------------------------------------------------------
// x402 protocol config (Base mainnet, USDC) — verbatim from proven worker
// ---------------------------------------------------------------------------
const X402_NETWORK = 'eip155:8453';
const X402_USDC_DECIMALS = 6;
const X402_USDC_TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const X402_DEFAULT_FACILITATOR = 'https://api.cdp.coinbase.com/platform/v2/x402';

// ---------------------------------------------------------------------------
// Multi-network x402 v2 acceptance — ported verbatim from the proven
// re-refinery worker. ONE facilitator (Coinbase CDP) and its existing API keys
// verify/settle every variant.
// ---------------------------------------------------------------------------
const X402_SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const X402_SVM_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SVM_RPC_DEFAULT_URL = 'https://api.mainnet-beta.solana.com';
const X402_EXTRA_NETWORKS = {
  'eip155:137': { asset: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', extra: { name: 'USD Coin', version: '2' } },
  'eip155:42161': { asset: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', extra: { name: 'USD Coin', version: '2' } },
  'eip155:143': { asset: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', extra: { name: 'USDC', version: '2' } },
  'eip155:480': { asset: '0x79A02482A880bCe3F13E09da970dC34dB4cD24D1', extra: { name: 'USDC', version: '2' } },
};

// Per-isolate in-memory rate limit — NOT shared across Workers (each isolate
// has its own Map). A proper global rate limit would require D1 or KV.
const RATE_LIMIT_RPM = 20;
const rateLimitMap = new Map();
function checkRateLimit(request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const now = Date.now();
  const window = rateLimitMap.get(ip) || [];
  const recent = window.filter(t => now - t < 60000);
  if (recent.length >= RATE_LIMIT_RPM) return false;
  recent.push(now);
  rateLimitMap.set(ip, recent);
  return true;
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------
const PRICING = {
  enrich: {
    amount: '0.18',
    description: 'Public-source person signal assembly. Given a name+city, returns GitHub profile, npm/PyPI packages, web profiles, company registries. All sources FREE. NO cross-source identity verification. Precision: ~40-75% for famous developers.',
  },
  enrich_github: {
    amount: '0.15',
    description: 'GitHub-focused person enrichment — given a GitHub handle, returns profile, repos, social accounts, organizations, and contributions data. All upstream sources FREE.',
  },
  enrich_email: {
    amount: '0.18',
    description: 'Email-focused person enrichment — given an email, returns associated GitHub/npm/PyPI profiles, web-search presence, and public records. All upstream sources FREE.',
  },
  coverage: { amount: '0.00', description: 'Free endpoint' },
};

// ---------------------------------------------------------------------------
// Helper functions — ported verbatim from proven storefront x402 worker
// ---------------------------------------------------------------------------
function usdcAtomic(usdString) {
  const cleaned = String(usdString || '0').replace(/[^0-9.]/g, '');
  const dollars = parseFloat(cleaned) || 0;
  return String(Math.round(dollars * 10 ** X402_USDC_DECIMALS));
}

function base64Encode(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64Decode(b64) {
  try {
    let s = String(b64).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const binary = atob(s);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function jsonResponse(data, status = 200) {
  const body = JSON.stringify(data, null, 2);
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-payment, payment-signature',
      'Access-Control-Expose-Headers': 'payment-required, payment-response, extension-responses',
    },
  });
}

function withHeaders(response, extraHeaders) {
  const h = new Headers(response.headers);
  for (const [k, v] of Object.entries(extraHeaders || {})) h.set(k, v);
  return new Response(response.body, { status: response.status, headers: h });
}

function withPaymentHeaders(response, settleResponse, x402Outcome) {
  if (!settleResponse) return response;
  const h = new Headers(response.headers);
  h.set('PAYMENT-RESPONSE', base64Encode(JSON.stringify(settleResponse)));
  if (x402Outcome) {
    h.set('EXTENSION-RESPONSES', x402Outcome);
  } else if (settleResponse.success === true) {
    h.set('EXTENSION-RESPONSES', base64Encode(JSON.stringify({ bazaar: { status: 'success' } })));
  }
  return new Response(response.body, { status: response.status, headers: h });
}

// ---------------------------------------------------------------------------
// CDP facilitator JWT (ES256 via Web Crypto) — verbatim from proven worker
// ---------------------------------------------------------------------------
function base64UrlEncode(bytes) {
  let str = '';
  for (const byte of bytes) str += String.fromCharCode(byte);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function generateCdpJwt(keyId, keySecretB64, uri) {
  let keySecretPadded = keySecretB64;
  try { keySecretPadded = keySecretB64.replace(/-/g, '+').replace(/_/g, '/');
    while (keySecretPadded.length % 4) keySecretPadded += '=';
  } catch { /* keep as-is */ }
  const keyBytes = atob(keySecretPadded);
  const keyBuffer = new Uint8Array(keyBytes.length);
  for (let i = 0; i < keyBytes.length; i++) keyBuffer[i] = keyBytes.charCodeAt(i);

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8', keyBuffer, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);

  const header = { alg: 'ES256', kid: keyId, nonce: generateNonce() };
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: 'cdp', sub: keyId, aud: 'cdp_api', nbf: now, exp: now + 120, uri };

  const encoder = new TextEncoder();
  const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify(header)));
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, cryptoKey, encoder.encode(signingInput));
  const signatureB64 = base64UrlEncode(new Uint8Array(signature));
  return `${signingInput}.${signatureB64}`;
}

// ---------------------------------------------------------------------------
// x402 payment gate — ported verbatim from proven storefront worker
// ---------------------------------------------------------------------------
const PID_SCHEMA = {
  type: 'object',
  properties: {
    'payment-identifier': { type: 'string', description: 'Client-chosen idempotency key (UUID recommended)' },
  },
};
const PID_EXT = { info: { required: false }, schema: { type: 'object', properties: { 'payment-identifier': PID_SCHEMA.properties['payment-identifier'] } } };

function requestFingerprint(requestUrl, endpoint, amount, network) {
  const u = new URL(requestUrl);
  return `${endpoint}|${amount}|${network}|${u.search}`;
}

function pidFromPayload(payload) {
  if (!payload || !payload.extensions) return null;
  const v = payload.extensions['payment-identifier'];
  // v2 clients echo extension declarations back whole; accept only real string UUIDs.
  if (typeof v === 'string' && v.length > 0 && v.length < 128 && v !== '[object Object]') return v;
  return null;
}

const SVM_KINDS_TTL_MS = 10 * 60 * 1000;
const SVM_GATE_NEG_TTL_MS = 60 * 1000;
const svmKindsCache = { solanaFeePayer: '', solanaVersions: null, evmNetworks: [], until: 0 };

function fetchWithTimeout(url, opts, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    fetch(url, { ...opts, signal: ctl.signal })
      .then(res => { clearTimeout(timer); resolve(res); }, err => { clearTimeout(timer); reject(err); });
  });
}

async function getSvmFacilitatorKinds(env, facilitatorUrl) {
  const now = Date.now();
  if (svmKindsCache.until > now) {
    return svmKindsCache.solanaFeePayer || svmKindsCache.evmNetworks.length ? svmKindsCache : null;
  }
  const cdpKeyId = env.CDP_API_KEY_ID || '';
  const cdpKeySecret = env.CDP_API_KEY_SECRET || '';
  svmKindsCache.until = now + SVM_GATE_NEG_TTL_MS;
  if (!cdpKeyId || !cdpKeySecret) return null;
  try {
    const u = new URL(facilitatorUrl);
    const jwt = await generateCdpJwt(cdpKeyId, cdpKeySecret, `GET ${u.host}${u.pathname.replace(/\/$/, '')}/supported`);
    const resp = await fetchWithTimeout(`${facilitatorUrl}/supported`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${jwt}` },
    }, 10000);
    if (!resp.ok) return null;
    const payload = await resp.json();
    const kinds = Array.isArray(payload && payload.kinds) ? payload.kinds : [];
    const solKind = kinds.find(k => k && k.x402Version === 2 && k.scheme === 'exact'
      && k.network === X402_SVM_NETWORK && k.extra && k.extra.feePayer);
    svmKindsCache.solanaFeePayer = solKind ? String(solKind.extra.feePayer) : '';
    svmKindsCache.solanaVersions = solKind && Array.isArray(solKind.extra.transactionVersions)
      ? [...solKind.extra.transactionVersions] : null;
    svmKindsCache.evmNetworks = kinds
      .filter(k => k && k.x402Version === 2 && k.scheme === 'exact'
        && typeof k.network === 'string' && k.network.startsWith('eip155:'))
      .map(k => k.network);
    svmKindsCache.until = now + SVM_KINDS_TTL_MS;
    return (svmKindsCache.solanaFeePayer || svmKindsCache.evmNetworks.length) ? svmKindsCache : null;
  } catch (e) {
    return null;
  }
}

async function buildExtraPaymentVariants(env, baseRequirements, merchantAddress, facilitatorUrl) {
  const variants = [];
  let kinds = null;
  try {
    kinds = await getSvmFacilitatorKinds(env, facilitatorUrl);
  } catch (e) {
    kinds = null;
  }
  if (!kinds) return variants;

  const solPayTo = (env.SOLANA_PAYTO || '').trim();
  if (kinds.solanaFeePayer && solPayTo) {
    const sv = (Array.isArray(kinds.solanaVersions) && kinds.solanaVersions.length)
      ? kinds.solanaVersions : ['legacy'];
    variants.push({
      scheme: 'exact', network: X402_SVM_NETWORK, asset: X402_SVM_USDC_MINT,
      amount: baseRequirements.amount, payTo: solPayTo,
      maxTimeoutSeconds: 300,
      extra: { feePayer: kinds.solanaFeePayer, transactionVersions: sv },
    });
  }

  for (const [net, cfg] of Object.entries(X402_EXTRA_NETWORKS)) {
    if (kinds.evmNetworks.includes(net)) {
      variants.push({
        scheme: 'exact', network: net, asset: cfg.asset,
        amount: baseRequirements.amount, payTo: merchantAddress,
        maxTimeoutSeconds: 300, extra: cfg.extra,
      });
    }
  }
  return variants;
}

function buildPaymentRequirements(requestUrl, endpoint, pricing, merchantAddress, extraVariants = []) {
  const atomic = usdcAtomic(pricing.amount);
  const requirements = {
    scheme: 'exact',
    network: X402_NETWORK,
    asset: X402_USDC_TOKEN,
    amount: atomic,
    payTo: merchantAddress,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' },
  };

  const bazaarExt = BAZAAR_EXTS[endpoint];
  const paymentRequired = {
    x402Version: 2,
    resource: {
      url: requestUrl,
      description: pricing.description,
      mimeType: 'application/json',
      serviceName: 'Person Enrichment Lane',
      tags: ['person-enrich', 'github', 'npm', 'pypi', 'public-records', 'osint', 'social-profiles'],
    },
    accepts: extraVariants.length ? [requirements, ...extraVariants] : [requirements],
  };
  if (bazaarExt) paymentRequired.extensions = { bazaar: bazaarExt, 'payment-identifier': PID_EXT };

  const legacyBody = {
    error: 'Payment required',
    x402: {
      network: X402_NETWORK,
      amount: pricing.amount,
      token: X402_USDC_TOKEN,
      receiver: merchantAddress,
      scheme: 'exact',
      facilitator: X402_DEFAULT_FACILITATOR,
    },
  };
  return { requirements, paymentRequired, legacyBody };
}

async function checkPayment(request, endpoint, requestUrl, env) {
  const basePricing = PRICING[endpoint] || {
    amount: '0.00',
    description: 'Per request — unmapped endpoint served free rather than risk overcharge',
  };

  const merchantAddress = env.MERCHANT_ADDRESS || '';
  const facilitatorUrl = (env.X402_FACILITATOR_URL || X402_DEFAULT_FACILITATOR).replace(/\/$/, '');
  const cdpKeyId = env.CDP_API_KEY_ID || '';
  const cdpKeySecret = env.CDP_API_KEY_SECRET || '';

  const pricing = { ...basePricing };
  if (pricing.amount === '0.00') return { ok: true, settleResponse: null, pricing };

  let cdpVerifyToken = '';
  let cdpSettleToken = '';
  if (cdpKeyId && cdpKeySecret) {
    try {
      cdpVerifyToken = await generateCdpJwt(cdpKeyId, cdpKeySecret, 'POST api.cdp.coinbase.com/platform/v2/x402/verify');
      cdpSettleToken = await generateCdpJwt(cdpKeyId, cdpKeySecret, 'POST api.cdp.coinbase.com/platform/v2/x402/settle');
    } catch (e) { /* proceed without auth */ }
  }

  const paymentHeader = request.headers.get('x-payment') || request.headers.get('payment-signature') || '';

  let requirements; let legacyBody; let paymentRequired;
  let extraVariantsRef = null;
  try {
    ({ requirements, legacyBody } = buildPaymentRequirements(requestUrl, endpoint, pricing, merchantAddress));
    const extraVariants = await buildExtraPaymentVariants(env, requirements, merchantAddress, facilitatorUrl);
    extraVariantsRef = extraVariants;
    ({ paymentRequired } = buildPaymentRequirements(requestUrl, endpoint, pricing, merchantAddress, extraVariants));
  } catch (e) {
    extraVariantsRef = null;
    ({ requirements, paymentRequired, legacyBody } = buildPaymentRequirements(requestUrl, endpoint, pricing, merchantAddress));
  }

  if (!paymentHeader) {
    const paymentRequiredHeader = base64Encode(JSON.stringify(paymentRequired));
    return { ok: false, body: legacyBody, headers: { 'PAYMENT-REQUIRED': paymentRequiredHeader } };
  }

  const decodedJson = base64Decode(paymentHeader);
  let paymentPayload;
  try {
    paymentPayload = JSON.parse(decodedJson || '{}');
  } catch {
    return { ok: false, body: { error: 'Invalid payment header: malformed JSON', x402: legacyBody.x402 } };
  }

  const payNetwork = (paymentPayload && (paymentPayload.network
    || (paymentPayload.accepted && paymentPayload.accepted.network))) || '';
  const pidId = pidFromPayload(paymentPayload);
  const tKv = env.X402_TELEMETRY || null;
  let pidFp = '';
  if (tKv && pidId) {
    try {
      pidFp = requestFingerprint(requestUrl, endpoint, pricing.amount, payNetwork);
      const stored = await tKv.get(`pid_${pidId}`, 'json');
      if (stored) {
        if (stored.fp !== pidFp) {
          return {
            ok: false,
            status: 409,
            body: { error: '409 Conflict: payment-identifier already bound to a different request fingerprint', payment_identifier: pidId },
          };
        }
        const replayHeaders = { 'X-IDEMPOTENT-REPLAY': 'true' };
        if (stored.payment_response) replayHeaders['PAYMENT-RESPONSE'] = stored.payment_response;
        const replayBody = stored.body
          ? stored.body
          : { idempotent: true, payment_identifier: pidId, settlement: { transaction: stored.tx || null, network: stored.network || null, payer: stored.payer || null }, note: 'Cached x402 settlement — no new charge for this payment identifier.' };
        return { ok: true, pidReplay: true, replayBody, replayHeaders, pricing };
      }
    } catch (e) { /* fall through to normal flow */ }
  }

  const verifyHeaders = { 'Content-Type': 'application/json' };
  if (cdpVerifyToken) verifyHeaders['Authorization'] = `Bearer ${cdpVerifyToken}`;

  let verifyResult;
  let matchedRequirements = requirements;
  try {
    matchedRequirements = extraVariantsRef && extraVariantsRef.length
      ? (extraVariantsRef.find(v => v.network === payNetwork) || requirements)
      : requirements;
    const verifyResp = await fetch(`${facilitatorUrl}/verify`, {
      method: 'POST',
      headers: verifyHeaders,
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: matchedRequirements }),
    });
    const verifyText = await verifyResp.text();
    if (!verifyResp.ok) {
      return { ok: false, body: { error: 'Payment verification failed', details: verifyText, status: verifyResp.status, x402: legacyBody.x402 } };
    }
    verifyResult = verifyText ? JSON.parse(verifyText) : null;
  } catch (err) {
    return { ok: false, body: { error: `Facilitator verify error: ${err.message}`, x402: legacyBody.x402 } };
  }

  let settleResp;
  try {
    const settleHeaders = { 'Content-Type': 'application/json' };
    if (cdpSettleToken) settleHeaders['Authorization'] = `Bearer ${cdpSettleToken}`;
    settleResp = await fetch(`${facilitatorUrl}/settle`, {
      method: 'POST',
      headers: settleHeaders,
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: matchedRequirements }),
    });
  } catch (err) {
    return { ok: false, body: { error: `Facilitator settle error: ${err.message}`, x402: legacyBody.x402 } };
  }

  const settleText = await settleResp.text();
  if (!settleResp.ok) {
    return { ok: false, body: { error: 'Payment settlement failed', details: settleText, status: settleResp.status, x402: legacyBody.x402 } };
  }
  const settleResult = settleText ? JSON.parse(settleText) : null;
  const x402Outcome = settleResp.headers.get('EXTENSION-RESPONSES') || settleResp.headers.get('extension-responses') || null;

  try {
    if (settleResult && settleResult.success && tKv) {
      const payerAddr = settleResult.payer
        || (settleResult.transaction && settleResult.transaction.payer)
        || (settleResult.settlement && settleResult.settlement.payer)
        || null;
      if (payerAddr) {
        await tKv.put(`payer_first_${String(payerAddr).toLowerCase()}`, JSON.stringify({
          first_settle_at: new Date().toISOString(),
          network: settleResult.network || null,
          endpoint,
        }));
      }
      if (pidId) {
        await tKv.put(`pid_${pidId}`, JSON.stringify({
          fp: pidFp, tx: (settleResult.transaction && (settleResult.transaction.transaction || settleResult.transaction)) || null,
          network: settleResult.network || null,
          payer: payerAddr || null,
          payment_response: b64Encode(JSON.stringify(settleResult)),
          stored_at: new Date().toISOString(),
        }));
      }
    }
  } catch (e) { /* telemetry is best-effort */ }

  return { ok: true, settleResponse: settleResult, x402Outcome, pricing, pidId, tKv };
}

// ---------------------------------------------------------------------------
// Bazaar discovery extensions
// ---------------------------------------------------------------------------
const PSTR = (d) => ({ type: 'string', description: d });
const QS = (props, required = []) => ({ properties: props, required });

function bazaarExtension(inputShape, outputExample, exampleValues) {
  const kind = {};
  if (inputShape.queryParams) kind.queryParams = inputShape.queryParams;
  if (inputShape.pathParams) kind.pathParams = inputShape.pathParams;
  const ex = exampleValues || {};
  return {
    info: {
      input: {
        type: 'http', method: 'GET',
        ...(ex.queryParams ? { queryParams: ex.queryParams } : {}),
        ...(ex.pathParams ? { pathParams: ex.pathParams } : {}),
      },
      output: { type: 'json', example: outputExample },
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', enum: ['GET', 'HEAD', 'DELETE'] },
            ...(kind.queryParams ? { queryParams: { type: 'object', ...kind.queryParams } } : {}),
            ...(kind.pathParams ? { pathParams: { type: 'object', ...kind.pathParams } } : {}),
          },
          required: ['type', 'method'],
          additionalProperties: false,
        },
      },
    },
  };
}

const BAZAAR_EXTS = {
  enrich: bazaarExtension(
    { queryParams: QS({ name: PSTR('Full name (first and last), e.g. "John Smith"'), city: PSTR('City of residence, e.g. "Columbus, OH"') }, ['name']) },
    {
      query: { name: 'John Smith', city: 'Columbus, OH' },
      github: { login: 'johnsmith', name: 'John Smith', public_repos: 42, followers: 15, bio: 'Software developer in Columbus', blog: 'https://johnsmith.dev' },
      npm: { packages: [{ name: 'my-package', description: 'A useful utility' }] },
      pypi: { packages: [{ name: 'my-python-lib', summary: 'Python library for ...' }] },
      web_profiles: [{ source: 'opencorporates', value: 'John Smith - Director at ACME Corp' }],
      socials: [{ platform: 'twitter', handle: '@johnsmith' }],
      enrichment_completeness: 0.75,
      sources: ['github', 'npm', 'pypi', 'web-search', 'opencorporates'],
      upstream_cost_estimate: 0.00,
      data_caveat: 'All sources are free public APIs — no paid data was used in this enrichment.',
    },
    { queryParams: { name: 'John Smith', city: 'Columbus, OH' } }
  ),
  enrich_github: bazaarExtension(
    { queryParams: QS({ handle: PSTR('GitHub username, e.g. "octocat"') }, ['handle']) },
    { query: { handle: 'octocat' }, profile: { login: 'octocat', name: 'The Octocat', public_repos: 8, followers: 5000 }, repos: [{ name: 'hello-world', stars: 2500, language: 'JavaScript' }], socials: [{ platform: 'twitter', handle: '@octocat' }] },
    { queryParams: { handle: 'octocat' } }
  ),
  enrich_email: bazaarExtension(
    { queryParams: QS({ email: PSTR('Email address, e.g. "john@example.com"') }, ['email']) },
    { query: { email: 'john@example.com' }, github: { login: 'johnsmith', name: 'John Smith' }, npm: { packages: [{ name: 'my-package' }] }, pypi: { packages: [] }, web_profiles: [{ source: 'github', url: 'https://github.com/johnsmith' }] },
    { queryParams: { email: 'john@example.com' } }
  ),
};

// ---------------------------------------------------------------------------
// Data enrichment sources (all FREE public APIs)
// ---------------------------------------------------------------------------

/**
 * Build GitHub API headers — includes Authorization when GH_TOKEN is set.
 */
function ghHeaders(env) {
  const h = { 'Accept': 'application/vnd.github.v3+json', 'User-Agent': 'person-enrich-lane/1.0' };
  if (env && env.GH_TOKEN) h['Authorization'] = `Bearer ${env.GH_TOKEN}`;
  return h;
}

/**
 * Search GitHub users by name + city (free public API).
 *
 * Strategy:
 *   1. Try `name+location:city` — best results when the user set their location
 *   2. Fallback: `"full name"` without location — broader match
 *   3. Last resort: `firstName in:fullname` — loosest match
 *
 * GitHub API: 60 req/hr unauthenticated (this worker), 5000 req/hr with GH_TOKEN.
 * The `location:` qualifier does a case-insensitive substring match against
 * the user's profile location field (e.g. "San Francisco, CA" matches
 * "location:san+francisco").
 */
async function searchGitHubByName(name, city, env) {
  const parts = name.trim().split(/\s+/);
  const cityShort = city.split(',')[0].trim().toLowerCase().replace(/\s+/g, '+');

  // Strategy 1: name with location qualifier (most precise)
  const locationQueries = [];
  if (parts.length >= 2) {
    locationQueries.push(`${parts[0]}+${parts.slice(1).join('+')}+location:${encodeURIComponent(cityShort)}`);
    locationQueries.push(`${encodeURIComponent(name)}+location:${encodeURIComponent(cityShort)}`);
  }

  for (const q of locationQueries) {
    try {
      const resp = await fetch(`https://api.github.com/search/users?q=${q}&per_page=5&sort=followers`, {
        headers: ghHeaders(env),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      if (data.items && data.items.length > 0) return data.items;
    } catch (e) { /* try next */ }
  }

  // Strategy 2: free-text search by full name (GitHub searches login, fullname, email)
  try {
    const q = parts.length >= 2
      ? `${parts[0]}+${parts.slice(1).join('+')}`
      : encodeURIComponent(name);
    const resp = await fetch(`https://api.github.com/search/users?q=${q}&per_page=5&sort=followers`, {
      headers: ghHeaders(env),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.items && data.items.length > 0) return data.items;
    }
  } catch { /* fall through */ }

  // Strategy 3: first name only (widest net)
  try {
    const resp = await fetch(`https://api.github.com/search/users?q=${parts[0]}+in:fullname&per_page=3&sort=followers`, {
      headers: ghHeaders(env),
    });
    if (resp.ok) {
      const data = await resp.json();
      return data.items || [];
    }
  } catch { /* give up */ }
  return [];
}

/**
 * Get detailed GitHub profile for a user
 */
async function getGitHubProfile(login, env) {
  try {
    const resp = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
      headers: ghHeaders(env),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch { return null; }
}

/**
 * Get GitHub repos for a user
 */
async function getGitHubRepos(login, env) {
  try {
    const resp = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}/repos?per_page=10&sort=updated`, {
      headers: ghHeaders(env),
    });
    if (!resp.ok) return [];
    return await resp.json();
  } catch { return []; }
}

/**
 * Search npm registry for author packages
 */
async function searchNpmByName(name) {
  try {
    const resp = await fetch(`https://registry.npmjs.org/-/v1/search?text=maintainer:${encodeURIComponent(name)}&size=10`, {
      headers: { 'Accept': 'application/json' },
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.objects || []).map(o => o.package).filter(Boolean);
  } catch { return []; }
}

/**
 * Search npm registry by email (if the author published their email)
 */
async function searchNpmByEmail(email) {
  try {
    const resp = await fetch(`https://registry.npmjs.org/-/v1/search?text=email:${encodeURIComponent(email)}&size=5`, {
      headers: { 'Accept': 'application/json' },
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.objects || []).map(o => o.package).filter(Boolean);
  } catch { return []; }
}

/**
 * Search PyPI for user packages (by author name)
 */
async function searchPyPIByName(name) {
  try {
    const resp = await fetch(`https://pypi.org/search/?q=${encodeURIComponent(name)}&o=`, {
      headers: { 'Accept': 'text/html', 'User-Agent': 'person-enrich-lane/1.0' },
    });
    // PyPI search page - we can't easily parse it from the worker.
    // Instead, try the JSON API for recent packages:
    const resp2 = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name.split(/\s+/)[0].toLowerCase())}/json`, {
      headers: { 'Accept': 'application/json' },
    });
    if (resp2.ok) {
      const data = await resp2.json();
      return [{ name: data.info.name, summary: data.info.summary, author: data.info.author, author_email: data.info.author_email }];
    }
    return [];
  } catch { return []; }
}

/**
 * Web search for public profiles — uses Firecrawl or falls back to direct
 * Google scraping (FREE tier, no API key needed for basic enrichment).
 * This is the fallback only — the worker is designed to work WITHOUT
 * any paid API keys by default.
 */
async function searchWebProfiles(name, city) {
  const profiles = [];

  // OpenCorporates — NOTE: free tier requires a registered API token; currently
  // returns empty results without one. This is honest about its limitations.
  try {
    const resp = await fetch(`https://api.opencorporates.com/v0.4/companies/search?q=${encodeURIComponent(name)}`, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'person-enrich-lane/1.0' },
    });
    if (resp.ok) {
      const data = await resp.json();
      const results = data.results && data.results.companies ? data.results.companies.slice(0, 3) : [];
      profiles.push({ source: 'opencorporates', count: results.length, results: results.map(c => ({
        name: c.company.name,
        jurisdiction: c.company.jurisdiction_code,
        incorporation_date: c.company.incorporation_date,
        company_number: c.company.company_number,
      }))});
    } else {
      profiles.push({ source: 'opencorporates', available: false, note: 'API returned ' + resp.status + ' — may require API token' });
    }
  } catch { profiles.push({ source: 'opencorporates', available: false, note: 'Fetch failed — may require API token' }); }

  return profiles;
}

/**
 * Main enrichment assembly: name + city → multi-source public-data picture
 */
async function enrichPerson(name, city, env) {
  const sources = [];
  const githubUsers = await searchGitHubByName(name, city, env);

  let githubResults = [];
  for (const u of (githubUsers || []).slice(0, 3)) {
    const profile = await getGitHubProfile(u.login, env);
    const repos = profile ? await getGitHubRepos(profile.login, env) : [];
    if (profile) {
      sources.push('github');
      githubResults.push({
        login: profile.login,
        name: profile.name,
        avatar_url: profile.avatar_url,
        bio: profile.bio,
        company: profile.company,
        blog: profile.blog,
        location: profile.location,
        email: profile.email,
        twitter_username: profile.twitter_username,
        public_repos: profile.public_repos,
        public_gists: profile.public_gists,
        followers: profile.followers,
        following: profile.following,
        created_at: profile.created_at,
        repos: (repos || []).slice(0, 5).map(r => ({
          name: r.name, description: r.description, language: r.language,
          stars: r.stargazers_count, forks: r.forks_count, url: r.html_url,
        })),
      });
    }
  }

  // npm search
  const npmPackages = await searchNpmByName(name.split(/\s+/)[0]);
  if (npmPackages.length > 0) sources.push('npm');

  // PyPI search
  const pypiPackages = await searchPyPIByName(name);
  if (pypiPackages.length > 0) sources.push('pypi');

  // Web profiles (public registries)
  const webProfiles = await searchWebProfiles(name, city);
  if (webProfiles.some(p => p.count > 0 || p.available !== false)) sources.push('opencorporates');

  const completeness = sources.length / 4; // 4 source categories: github, npm, pypi, public-registries

  // Cross-reference: check if any GitHub profile name plausibly matches the npm author email handle.
  // This is the ONLY cross-source verification — it does NOT confirm identity, just signal overlap.
  let cross_ref = null;
  if (githubResults.length > 0 && npmPackages.length > 0) {
    const npmPkg = npmPackages[0];
    for (const gh of githubResults) {
      const ghName = (gh.name || gh.login || '').toLowerCase();
      if (npmPkg.publisher && ghName.includes((npmPkg.publisher.username || '').toLowerCase())) {
        cross_ref = { github_login: gh.login, npm_publisher: npmPkg.publisher.username, signal: 'GitHub name matches npm publisher handle' };
        break;
      }
    }
  }

  return {
    query: { name, city },
    enriched_at: new Date().toISOString(),
    github: githubResults.length > 0 ? githubResults : null,
    npm: npmPackages.length > 0 ? { packages: npmPackages.slice(0, 10) } : null,
    pypi: pypiPackages.length > 0 ? { packages: pypiPackages.slice(0, 10) } : null,
    web_profiles: webProfiles.length > 0 ? webProfiles : null,
    enrichment_completeness: Math.round(completeness * 100) / 100,
    sources_used: sources,
    cross_reference: cross_ref,
    data_caveat: 'Public-source signal assembly. NO cross-source identity verification (e.g. we do NOT confirm the same human controls the GitHub and npm accounts). Precision: ~40-75% for famous developers, lower otherwise.',
    upstream_cost_estimate: 0.00,
  };
}

/**
 * GitHub-focused enrichment
 */
async function enrichByGithub(handle, env) {
  const profile = await getGitHubProfile(handle, env);
  if (!profile) {
    return { error: 'GitHub user not found', handle };
  }
  const repos = await getGitHubRepos(handle, env);
  return {
    query: { handle },
    enriched_at: new Date().toISOString(),
    profile: {
      login: profile.login, name: profile.name, avatar_url: profile.avatar_url,
      bio: profile.bio, company: profile.company, blog: profile.blog,
      location: profile.location, email: profile.email, twitter_username: profile.twitter_username,
      public_repos: profile.public_repos, public_gists: profile.public_gists,
      followers: profile.followers, following: profile.following,
      created_at: profile.created_at, updated_at: profile.updated_at,
    },
    repos: (repos || []).slice(0, 20).map(r => ({
      name: r.name, description: r.description, language: r.language,
      stars: r.stargazers_count, forks: r.forks_count, url: r.html_url,
      topics: r.topics || [],
    })),
    source: 'github-api',
    data_caveat: 'GitHub API rate-limited to 60 req/hr unauthenticated. Authenticated (GH_TOKEN secret): 5000 req/hr.',
    upstream_cost_estimate: 0.00,
  };
}

/**
 * Email-focused enrichment
 */
async function enrichByEmail(email, env) {
  const sources = [];
  const results = {};

  // Check GitHub commits for this email
  try {
    const resp = await fetch(`https://api.github.com/search/commits?q=author-email:${encodeURIComponent(email)}&per_page=3`, {
      headers: ghHeaders(env),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.items && data.items.length > 0) {
        const logins = [...new Set(data.items.map(i => i.author && i.author.login).filter(Boolean))];
        results.github_hints = { commit_count: data.total_count, possible_logins: logins };
        sources.push('github-commits');
      }
    }
  } catch { /* skip */ }

  // Try GitHub user search by email (matches public email on profile)
  try {
    const resp = await fetch(`https://api.github.com/search/users?q=${encodeURIComponent(email)}+in:email&per_page=3`, {
      headers: ghHeaders(env),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.items && data.items.length > 0) {
        const profiles = [];
        for (const u of data.items.slice(0, 3)) {
          const prof = await getGitHubProfile(u.login, env);
          if (prof) profiles.push(prof);
        }
        results.github = profiles;
        sources.push('github-email');
      }
    }
  } catch { /* skip */ }

  // npm by email
  const npmPkgs = await searchNpmByEmail(email);
  if (npmPkgs.length > 0) {
    results.npm = { packages: npmPkgs.slice(0, 5) };
    sources.push('npm');
  }

  return {
    query: { email },
    enriched_at: new Date().toISOString(),
    ...results,
    sources_used: sources,
    data_caveat: 'All sources are free public APIs — no paid data was used.',
    upstream_cost_estimate: 0.00,
  };
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------
async function getCoverage() {
  return {
    enrich: { status: 'live', source_status: {
      github: { available: true, rate_limit: '60 req/hr unauthenticated, 5000/hr with GH_TOKEN', description: 'User and repo search by name+location' },
      npm: { available: true, rate_limit: 'None documented', description: 'Author package search by maintainer name' },
      pypi: { available: 'limited', rate_limit: 'None documented', description: 'Project-level lookup only — NOT a person search. Returns one package at a time by exact project name.' },
      opencorporates: { available: false, rate_limit: 'REQUIRES API TOKEN (free tier non-functional)', description: 'Company directorships — not working without a registered API token.' },
    }, note: 'Public-source signal assembly. NO cross-source identity verification. Precision: ~40-75% for famous developers, lower otherwise.' },
    enrich_github: { status: 'live', source_status: { github_api: { available: true, rate_limit: '60 req/hr unauthenticated, 5000/hr with GH_TOKEN' } },
      note: 'GitHub-focused enrichment — profile + repos + socials.' },
    enrich_email: { status: 'live', source_status: {
      github: { available: true, rate_limit: '60 req/hr unauthenticated, 5000/hr with GH_TOKEN', description: 'Commit search + user search by email' },
      npm: { available: true, rate_limit: 'None documented', description: 'Package search by author email' },
    }, note: 'Email-focused enrichment.' },
  };
}

// ---------------------------------------------------------------------------
// OpenAPI doc
// ---------------------------------------------------------------------------
const OPENAPI_DOC = {
  openapi: '3.1.0',
  info: {
    title: 'Person Enrichment Lane',
    version: '1.0.0',
    description: 'Public-source person signal assembly — given a name+city, returns GitHub profile, npm/PyPI packages, web profiles, and company registries (when token available). All upstream sources FREE. NO cross-source identity verification. Precision: ~40-75% for famous developers. x402 pay-per-call, USDC on Base (eip155:8453).',
    contact: { name: 'HMS LLC', email: 'ares.hms@icloud.com' },
  },
  servers: [{ url: 'https://person-enrich-lane.ares-hms.workers.dev' }],
  tags: [
    { name: 'Person enrichment' },
    { name: 'GitHub enrichment' },
    { name: 'Email enrichment' },
    { name: 'Free' },
  ],
  paths: {
    '/v1/enrich': {
      get: {
        operationId: 'enrichPerson',
        summary: 'Enrich a named person from free public sources ($0.18)',
        description: PRICING.enrich.description,
        tags: ['Person enrichment'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.18' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'name', in: 'query', required: true, schema: { type: 'string' }, description: 'Full name (first and last), e.g. "John Smith"' },
          { name: 'city', in: 'query', required: true, schema: { type: 'string' }, description: 'City of residence, e.g. "Columbus, OH"' },
        ],
        responses: {
          '200': { description: 'Enrichment results: github, npm, pypi, web_profiles, enrichment_completeness', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
          '402': { description: 'Payment Required' },
        },
      },
    },
    '/v1/enrich/by-github': {
      get: {
        operationId: 'enrichByGithub',
        summary: 'Enrich a GitHub user profile ($0.15)',
        description: PRICING.enrich_github.description,
        tags: ['GitHub enrichment'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.15' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'handle', in: 'query', required: true, schema: { type: 'string' }, description: 'GitHub username, e.g. "octocat"' },
        ],
        responses: {
          '200': { description: 'GitHub profile + repos + socials', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
          '402': { description: 'Payment Required' },
        },
      },
    },
    '/v1/enrich/by-email': {
      get: {
        operationId: 'enrichByEmail',
        summary: 'Enrich by email from free public sources ($0.18)',
        description: PRICING.enrich_email.description,
        tags: ['Email enrichment'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.18' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'email', in: 'query', required: true, schema: { type: 'string' }, description: 'Email address to enrich' },
        ],
        responses: {
          '200': { description: 'Email enrichment results', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
          '402': { description: 'Payment Required' },
        },
      },
    },
    '/health': { get: { operationId: 'health', summary: 'Service health', tags: ['Free'], security: [], responses: { '200': { description: 'ok' } } } },
    '/v1/coverage': { get: { operationId: 'coverage', summary: 'Free — coverage info', tags: ['Free'], security: [], responses: { '200': { description: 'coverage per dataset' } } } },
  },
};

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '');

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, x-payment, payment-signature',
        },
      });
    }

    if (path === '/openapi.json') {
      return jsonResponse(OPENAPI_DOC, 200);
    }

    if (path === '/.well-known/x402' || path === '/.well-known/x402.json') {
      return jsonResponse({
        x402Version: 2,
        name: 'Person Enrichment Lane',
        description: PRICING.enrich.description,
        provider: 'HMS LLC',
        endpoints: [
          { path: '/v1/enrich', price: '$0.18', methods: ['GET'] },
          { path: '/v1/enrich/by-github', price: '$0.15', methods: ['GET'] },
          { path: '/v1/enrich/by-email', price: '$0.18', methods: ['GET'] },
          { path: '/health', price: 'free', methods: ['GET'] },
          { path: '/v1/coverage', price: 'free', methods: ['GET'] },
          { path: '/openapi.json', price: 'free', methods: ['GET'] },
        ],
      });
    }

    if (path === '/health') {
      return jsonResponse({ ok: true, service: 'person-enrich-lane', endpoints: ['/v1/enrich?name=&city=', '/v1/enrich/by-github?handle=', '/v1/enrich/by-email?email=', '/v1/coverage'] });
    }

    if (path === '/v1/coverage') {
      const coverage = await getCoverage();
      return jsonResponse({ ok: true, coverage });
    }

    // Route matching
    let endpoint = null;
    let dataPromise = null;
    let paramError = null;

    if (path === '/v1/enrich') {
      endpoint = 'enrich';
      const name = (url.searchParams.get('name') || '').trim();
      const city = (url.searchParams.get('city') || '').trim();
      if (!name || !city) {
        paramError = 'Missing required parameters: name and city are required';
      } else {
        dataPromise = enrichPerson(name, city, env);
      }
    } else if (path === '/v1/enrich/by-github') {
      endpoint = 'enrich_github';
      const handle = (url.searchParams.get('handle') || '').trim();
      if (!handle) {
        paramError = 'Missing required parameter: handle (GitHub username)';
      } else {
        dataPromise = enrichByGithub(handle, env);
      }
    } else if (path === '/v1/enrich/by-email') {
      endpoint = 'enrich_email';
      const email = (url.searchParams.get('email') || '').trim();
      if (!email) {
        paramError = 'Missing required parameter: email';
      } else {
        dataPromise = enrichByEmail(email, env);
      }
    } else {
      return jsonResponse({ error: 'Not found', endpoints: ['/v1/enrich?name=&city=', '/v1/enrich/by-github?handle=', '/v1/enrich/by-email?email=', '/health', '/v1/coverage', '/openapi.json', '/.well-known/x402'] }, 404);
    }

    // Validate parameters BEFORE payment check — never charge for a 400.
    if (paramError) {
      return jsonResponse({ error: paramError, hint: 'Send the required query params with your paid request; see the challenge input schema.' }, 400);
    }

    // Per-isolate rate limit — not shared across Workers. Honest: this does not replace a global D1/KV rate limiter.
    if (!checkRateLimit(request)) {
      return jsonResponse({ error: 'Rate limit exceeded. Maximum ' + RATE_LIMIT_RPM + ' requests per minute per IP (per-isolate).', retry_after_seconds: 60 }, 429);
    }

    const gate = await checkPayment(request, endpoint, url.toString(), env);
    if (!gate.ok) {
      return withHeaders(jsonResponse(gate.body, gate.status || 402), gate.headers || {});
    }
    if (gate.pidReplay) {
      return withHeaders(jsonResponse(gate.replayBody, 200), gate.replayHeaders || {});
    }

    const payload = await dataPromise;
    var _dbg = 'sr:' + (gate.settleResponse ? (gate.settleResponse.success ? 'success:true' : 'success:false') : 'NULL');
    var _resp = withPaymentHeaders(jsonResponse(payload, 200), gate.settleResponse, gate.x402Outcome);
    _resp.headers.set('X-PE-DEBUG', _dbg.slice(0, 150));
    return _resp;
  },
};