#!/usr/bin/env node
/**
 * x402-check — inspect a live x402 endpoint before you pay it.
 *
 * Why: a 402 can be structurally valid and still mislead a buyer — the body can
 * disagree with PAYMENT-REQUIRED, an offer can be an EIP-712 domain that cannot
 * sign, the advertised example can be from a different call than the output
 * example, and an over-$1 price can silently trip the reference client's default
 * spend cap. This tool measures the response, it does not guess.
 *
 * It sends ONE unpaid request (two with --static-check). Nothing is signed and
 * nothing is paid. Only run it against endpoints you are allowed to call.
 *
 * usage: x402-check <url> [--json] [--timeout 20] [--max-price 1.00]
 *                    [--header "k: v"]... [--no-static] [--require-binding]
 *                    [--min-quote-seconds N]
 *
 * exit: 0 no failures (warnings may exist) · 1 at least one FAIL · 2 usage/network
 */
'use strict';

const VERSION = require('./package.json').version;

const V2_NETWORK_RE = /^[a-z0-9-]+:[A-Za-z0-9-]+$/;
const HEX40_RE = /^0x[0-9a-fA-F]{40}$/;

function parseArgs(argv) {
  const out = { url: null, json: false, timeout: 20, maxPrice: 1, headers: [], staticCheck: true, requireBinding: false, minQuoteSeconds: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--timeout') out.timeout = Number(argv[++i]);
    else if (a === '--max-price') out.maxPrice = Number(argv[++i]);
    else if (a === '--header') out.headers.push(argv[++i]);
    else if (a === '--no-static') out.staticCheck = false;
    else if (a === '--require-binding') out.requireBinding = true;
    else if (a === '--min-quote-seconds') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) throw new Error('--min-quote-seconds needs a non-negative number');
      out.minQuoteSeconds = n;
    }
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '-v' || a === '--version') out.version = true;
    else if (!a.startsWith('-')) out.url = a;
    else throw new Error(`unknown flag ${a}`);
  }
  return out;
}

// The PAYMENT-REQUIRED value is base64 of the whole challenge, so a
// catalog-heavy 402 can outgrow the client's header buffer. aiohttp caps a
// single header line at 8,190 bytes by default; past that, a Python buyer fails
// before it can read the 402. (Node's 16,384 B limit is on the whole header
// block, so this tool hits it itself first — see the fetch() catch below.)
const AIOHTTP_LINE_MAX = 8190;

function checkHeaderBudget(headerInfo) {
  if (!headerInfo || !headerInfo.raw) return [];
  const findings = [];
  const line = Buffer.byteLength(headerInfo.raw, 'utf8');
  if (line > AIOHTTP_LINE_MAX) {
    findings.push({ level: 'WARN', code: 'header-aiohttp', msg: `PAYMENT-REQUIRED is ${line} B; aiohttp's default per-line limit is ${AIOHTTP_LINE_MAX} B, so Python aiohttp buyers fail with "Got more than 8190 bytes when reading" before they can read the 402` });
  }
  return findings;
}

function decodePaymentRequired(res) {
  const h = res.headers.get('payment-required') || res.headers.get('x-payment-required');
  let fromHeader = null, headerError = null;
  if (h) {
    try { fromHeader = JSON.parse(Buffer.from(h.trim(), 'base64').toString('utf8')); }
    catch (e) { headerError = e.message; }
  }
  return { raw: h, fromHeader, headerError };
}

async function fetchOne(url, headers, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'manual', headers });
    const text = await res.text();
    return { res, text };
  } finally { clearTimeout(t); }
}

// USD conversion is honest only for a 6-decimal stablecoin we can name. An
// arbitrary eip155 token may have 18 decimals, so converting it by network alone
// would inflate the price by 1e12 — report unmeasured instead.
const SIX_DEC_USD = {
  'eip155:8453|0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': true,  // USDC on Base
  'eip155:84532|0x036cbd53842c5426634e7929541ec2318f3dcf7e': true, // USDC on Base Sepolia
  'eip155:1|0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': true,     // USDC on Ethereum
  'eip155:137|0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': true,    // USDC on Polygon
  'eip155:42161|0xaf88d065e77c8cc2239327c5edb3a432268e5831': true,  // USDC on Arbitrum
};
function offerAmountToUsd(amount, network, asset) {
  if (!/^\d+$/.test(String(amount))) return null;
  const key = `${String(network || '').toLowerCase()}|${String(asset || '').toLowerCase()}`;
  if (!SIX_DEC_USD[key]) return null;
  return Number(amount) / 1e6;
}

// Scalar values a listing documents as its input example. `queryParams` and
// `body` are what sellers actually publish; `example` is the formal slot. Only
// strings of length >= 2 count as pairing evidence: single characters and bare
// numbers collide with unrelated fields and would hide a real mismatch.
function exampleValues(input) {
  const src = [input && input.example, input && input.queryParams, input && input.body].filter(v => v && typeof v === 'object');
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node === 'object') return Object.values(node).forEach(walk);
    if (typeof node === 'string' && node.length >= 2) out.push(node.toLowerCase());
  };
  src.forEach(walk);
  return out;
}

function echoes(values, node) {
  if (node === null || node === undefined || typeof node !== 'object') {
    return typeof node === 'string' && values.includes(node.toLowerCase());
  }
  return Object.values(node).some(v => echoes(values, v));
}

function checkChallenge(doc, headerInfo, bodyDoc) {
  const findings = [];
  const add = (level, code, msg) => findings.push({ level, code, msg });

  if (!doc || typeof doc !== 'object') { add('FAIL', 'no-challenge', 'no JSON 402 challenge could be built'); return findings; }
  const ver = doc.x402Version;
  if (ver !== 1 && ver !== 2) add('FAIL', 'version', `x402Version is ${JSON.stringify(ver)}; expected 1 or 2`);
  if (!Array.isArray(doc.accepts) || doc.accepts.length === 0) {
    add('FAIL', 'accepts', 'accepts[] is missing or empty: the 402 names no way to pay');
    return findings;
  }

  const seen = new Set();
  doc.accepts.forEach((o, i) => {
    const at = `accepts[${i}]`;
    if (!o || typeof o !== 'object') { add('FAIL', 'offer-shape', `${at} is not an object`); return; }
    for (const k of ['scheme', 'network', 'asset', 'amount', 'payTo', 'maxTimeoutSeconds']) {
      if (o[k] === undefined || o[k] === null || o[k] === '') add('FAIL', 'offer-field', `${at}.${k} is missing`);
    }
    if (o.network && !V2_NETWORK_RE.test(String(o.network))) add('FAIL', 'network', `${at}.network ${JSON.stringify(o.network)} is not CAIP-2`);
    if (o.payTo && String(o.network || '').startsWith('eip155:') && !HEX40_RE.test(String(o.payTo))) add('FAIL', 'payTo', `${at}.payTo ${JSON.stringify(o.payTo)} is not a 20-byte hex address`);
    if (o.asset && String(o.network || '').startsWith('eip155:') && !HEX40_RE.test(String(o.asset))) add('FAIL', 'asset', `${at}.asset ${JSON.stringify(o.asset)} is not a 20-byte hex address`);
    if (o.amount !== undefined && !/^\d+$/.test(String(o.amount))) add('FAIL', 'amount', `${at}.amount ${JSON.stringify(o.amount)} is not an integer string (floats cannot be signed losslessly)`);
    if (String(o.network || '').startsWith('eip155:') && o.scheme === 'exact') {
      const ex = o.extra || {};
      if (!ex.name || !ex.version) add('FAIL', 'eip712-domain', `${at} is EIP-712 exact but extra.name/extra.version are missing: a client cannot build the signing domain`);
    }
    if (o.maxTimeoutSeconds !== undefined && !(Number(o.maxTimeoutSeconds) > 0)) add('FAIL', 'timeout', `${at}.maxTimeoutSeconds must be > 0`);
    const key = `${o.scheme}|${o.network}|${o.asset}|${o.amount}|${o.payTo}`;
    if (seen.has(key)) add('WARN', 'duplicate-offer', `${at} duplicates ${key}`);
    seen.add(key);
  });

  if (ver === 2 && doc.resource !== undefined && (doc.resource === null || typeof doc.resource !== 'object' || Array.isArray(doc.resource))) {
    add('FAIL', 'resource-shape', 'x402Version 2 resource must be an object with at least {url}');
  }
  if (ver === 2 && doc.resource && typeof doc.resource === 'object' && !doc.resource.url) {
    add('WARN', 'resource-url', 'x402Version 2 resource has no url');
  }

  // body/header parity: if both doors carry a document, they must say the same thing.
  if (headerInfo.fromHeader && bodyDoc) {
    const a = JSON.stringify(headerInfo.fromHeader.accepts || null);
    const b = JSON.stringify(bodyDoc.accepts || null);
    if (a !== b && bodyDoc.accepts !== undefined) add('FAIL', 'door-disagreement', 'the body challenge and the PAYMENT-REQUIRED header disagree on accepts[]');
  }
  return findings;
}

function checkDiscovery(doc) {
  const findings = [];
  const add = (level, code, msg) => findings.push({ level, code, msg });
  const bz = doc && doc.extensions && doc.extensions.bazaar;
  if (!bz) return findings; // discovery is optional
  if (bz.discoverable !== true) { add('INFO', 'not-discoverable', 'bazaar extension present but discoverable !== true'); return findings; }

  const info = bz.info || {};
  const input = info.input || null;
  const output = info.output || null;
  if (!input) add('WARN', 'no-input-example', 'discoverable listing has no info.input: an indexer cannot build a call from it');
  else {
    if (!input.method) add('WARN', 'no-method', 'info.input.method is missing');
    const params = input.queryParams || input.body;
    const required = Array.isArray(input.schema && input.schema.required) ? input.schema.required : [];
    if ((!params || (typeof params === 'object' && Object.keys(params).length === 0)) && required.length === 0) {
      // A service that takes no input legitimately has no example params. From
      // outside we cannot tell that apart from an omitted example, so say so.
      add('INFO', 'no-example-params', 'info.input carries no example params (fine if the service takes no input)');
    }
    if (input.schema && Array.isArray(input.schema.required) && params && typeof params === 'object') {
      const missing = input.schema.required.filter(k => !(k in params));
      if (missing.length) add('FAIL', 'example-violates-schema', `info.input.example is missing required key(s) ${missing.join(', ')} from its own schema`);
    }
  }
  if (output) {
    if (output.example === undefined && !output.schema) add('WARN', 'no-output-example', 'info.output has neither example nor schema');
    if (output.example !== undefined && !output.answerBasis) {
      // 0.1.4: only fire when there IS an input example the output could be a
      // response to. 0.1.3 fired on every output example without answerBasis,
      // including services with no input example at all and services whose
      // output example visibly echoes the input values (minia2a's own 402s echo
      // `query`/`text`), which reported 36 of 40 sampled endpoints as unpaired.
      const inputExample = exampleValues(input);
      if (inputExample.length && !echoes(inputExample, output.example)) {
        add('INFO', 'unpaired-examples', 'output.example echoes none of the input example\'s values and there is no answerBasis: nothing ties the two together');
      }
    }
  }
  return findings;
}

// A quote's clock is not in the x402 core schema: some sellers put an expiry in
// accepts[].expiresAt / extra.validUntil / a nonce object, others publish none.
// Presence is measurable from outside; whether the window is long enough for a
// buyer's signing flow is a policy the buyer has to set. So: surface the
// remaining seconds as INFO, and let --min-quote-seconds turn "none declared" or
// "shorter than N" into a FAIL. No declared expiry is not a defect by itself.
const EXPIRY_KEY_RE = /^(expires?|expires?at|expires_at|expiry|validuntil|valid_until|validbefore|valid_before|deadline)$/i;

function toEpoch(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    if (v > 1e11) return Math.floor(v / 1000);          // milliseconds
    if (v > 1e9) return Math.floor(v);                   // seconds since 2001
    return null;
  }
  if (typeof v === 'string') {
    if (/^\d{10,13}$/.test(v.trim())) return toEpoch(Number(v.trim()));
    const t = Date.parse(v);
    if (Number.isFinite(t)) return Math.floor(t / 1000);
  }
  return null;
}

function findExpiries(node, path, out, depth) {
  if (!node || typeof node !== 'object' || depth > 6 || out.length >= 8) return out;
  if (Array.isArray(node)) {
    node.forEach((v, i) => findExpiries(v, `${path}[${i}]`, out, depth + 1));
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    const p = path ? `${path}.${k}` : k;
    if (EXPIRY_KEY_RE.test(k)) {
      const epoch = toEpoch(v);
      if (epoch !== null) out.push({ path: p, epoch, raw: v });
    }
    if (v && typeof v === 'object') findExpiries(v, p, out, depth + 1);
  }
  return out;
}

function checkQuoteLifetime(doc, minQuoteSeconds) {
  const findings = [];
  // Scope is the offer, not the whole document: an advertised output example can
  // legitimately carry an "expires" field (a certificate's or a domain's expiry)
  // and that is a payload value, not the offer's clock. Scanning the whole doc
  // made those services read as if they published a quote (found 2026-12-11 on
  // x402-cert-expiry, whose example says "Dec 25 22:56:35 2026 GMT").
  const expiries = [];
  const accepts = Array.isArray(doc.accepts) ? doc.accepts : [];
  for (let i = 0; i < accepts.length; i++) findExpiries(accepts[i], `accepts[${i}]`, expiries, 0);
  if (doc.extra && typeof doc.extra === 'object') findExpiries(doc.extra, 'extra', expiries, 0);
  if (!expiries.length) {
    if (minQuoteSeconds > 0) {
      findings.push({ level: 'FAIL', code: 'quote-lifetime-unmeasured', msg: `--min-quote-seconds ${minQuoteSeconds} cannot be checked: the challenge declares no expiry timestamp (expiresAt/validUntil/deadline) in accepts[] or extra` });
    }
    return findings;
  }
  // The binding constraint is the nearest expiry.
  expiries.sort((a, b) => a.epoch - b.epoch);
  const first = expiries[0];
  const remaining = first.epoch - Math.floor(Date.now() / 1000);
  const when = remaining <= 0
    ? `expired ${-remaining}s ago`
    : `${remaining}s left`;
  const field = `${first.path} (${JSON.stringify(first.raw)})`;
  if (remaining <= 0) {
    findings.push({ level: minQuoteSeconds > 0 ? 'FAIL' : 'WARN', code: 'quote-expired', msg: `declared expiry already passed: ${field} — ${when}` });
    return findings;
  }
  if (minQuoteSeconds > 0 && remaining < minQuoteSeconds) {
    findings.push({ level: 'FAIL', code: 'quote-too-short', msg: `${field} — ${when}, below --min-quote-seconds ${minQuoteSeconds}: a signing flow slower than the window fails after it pays` });
  } else {
    findings.push({ level: 'INFO', code: 'quote-lifetime', msg: `declared expiry ${field} — ${when}` });
  }
  return findings;
}

function checkClientCap(doc, maxPrice) {
  const findings = [];
  const offers = (doc && doc.accepts) || [];
  const prices = offers.map(o => offerAmountToUsd(o.amount, o.network, o.asset)).filter(v => v !== null);
  if (!prices.length) {
    if (offers.length) findings.push({ level: 'INFO', code: 'price-unmeasured', msg: 'no offer names a 6-decimal USD stablecoin I can convert; the price was not measured (not "0")' });
    return findings;
  }
  const cheapest = Math.min(...prices);
  if (cheapest > maxPrice) {
    findings.push({ level: 'FAIL', code: 'over-max-price', msg: `cheapest offer is $${cheapest} > --max-price $${maxPrice}` });
  }
  // The reference x402 client defaults to a $1 per-call spend cap. A listing
  // above it that does not disclose the cap will be refused by that client.
  if (cheapest > 1) {
    // Disclosures in the wild name the cap in different ways: the SDK field is
    // maxAmountPerPayment, some sellers say "spend cap", some "spendControls".
    const blob = JSON.stringify(doc);
    const discloses = /spend\s*cap|spendcontrols|maxamountperpayment|max\s*value|cap\s*of\s*\$?1|>\s*\$?1/i.test(blob);
    if (!discloses) {
      findings.push({ level: 'WARN', code: 'client-cap-undisclosed', msg: `cheapest offer $${cheapest} exceeds the reference client's $1 default cap and the 402 does not disclose it` });
    }
  }
  return findings;
}

async function run(argv) {
  const args = parseArgs(argv);
  if (args.help) { console.log(require('fs').readFileSync(__dirname + '/README.md', 'utf8').split('\n').slice(0, 40).join('\n')); return 0; }
  if (args.version) { console.log(VERSION); return 0; }
  if (!args.url) { console.error('usage: x402-check <url> [--json] [--timeout 20] [--max-price 1.00] [--header "k: v"]... [--no-static] [--require-binding] [--min-quote-seconds N]'); return 2; }
  if (!/^https?:\/\//i.test(args.url)) { console.error('x402-check: url must be http(s)'); return 2; }

  const headers = { 'user-agent': `x402-check/${VERSION}` };
  for (const h of args.headers) {
    const i = h.indexOf(':');
    if (i > 0) headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
  }

  const findings = [];
  let doc = null, headerRaw = null, status = null, bodyText = '';
  try {
    const { res, text } = await fetchOne(args.url, headers, args.timeout * 1000);
    status = res.status;
    bodyText = text;
    if (status === 200) findings.push({ level: 'FAIL', code: 'not-paid', msg: 'endpoint answered 200 without a payment header: it is not (or no longer) paywalled' });
    else if (status !== 402) findings.push({ level: 'FAIL', code: 'status', msg: `unpaid request answered HTTP ${status}, not 402` });

    if (status === 402) {
      const headerInfo = decodePaymentRequired(res);
      headerRaw = headerInfo.fromHeader;
      if (headerInfo.headerError) findings.push({ level: 'FAIL', code: 'header-base64', msg: `PAYMENT-REQUIRED is not base64 JSON: ${headerInfo.headerError}` });
      let fromBody = null;
      try { fromBody = JSON.parse(bodyText); } catch { /* body may be empty or non-JSON */ }
      if (fromBody && fromBody.accepts === undefined && fromBody.x402Version === undefined) fromBody = null;
      const headerUsable = headerInfo.fromHeader && Array.isArray(headerInfo.fromHeader.accepts) && headerInfo.fromHeader.accepts.length;
      doc = headerUsable ? headerInfo.fromHeader : (fromBody || headerInfo.fromHeader);
      if (!doc && fromBody) doc = fromBody;
      if (!headerInfo.raw) findings.push({ level: 'WARN', code: 'no-header', msg: 'no PAYMENT-REQUIRED header; only the body carries the challenge' });
      findings.push(...checkChallenge(doc, headerInfo, fromBody));
      findings.push(...checkHeaderBudget(headerInfo));
      findings.push(...checkDiscovery(doc));
      findings.push(...checkClientCap(doc, args.maxPrice));
      findings.push(...checkQuoteLifetime(doc, args.minQuoteSeconds));
      if (doc && doc.extensions && doc.extensions.bazaar && doc.extensions.bazaar.discoverable === true && !headerInfo.raw) {
        findings.push({ level: 'WARN', code: 'indexer-blind', msg: 'discoverable listing with no PAYMENT-REQUIRED header: at least one indexer reads only the header' });
      }
    }
  } catch (e) {
    // A response whose header block exceeds Node's default 16,384 B cannot be
    // read by this tool for the same reason it cannot be read by a buyer on
    // @x402/fetch: undici refuses it before the 402 is visible. That is a
    // finding about the endpoint, not a network error — report it as one.
    const cause = e && e.cause;
    const overflow = (cause && cause.code === 'UND_ERR_HEADERS_OVERFLOW')
      || /header(s)?[- ]?(overflow|too large)|maxheader/i.test(`${e && e.message || ''} ${cause && cause.message || ''}`);
    if (overflow) {
      const f = { level: 'FAIL', code: 'header-node', msg: `this Node client could not read the 402: the response headers exceed Node/undici's default 16,384 B max (${cause && cause.code ? cause.code : e.message}), so buyers on @x402/fetch get "fetch failed" before seeing the challenge` };
      if (args.json) console.log(JSON.stringify({ url: args.url, version: VERSION, status: null, verdict: 'FAIL', findings: [f] }, null, 2));
      else {
        console.log(`x402-check ${VERSION}  ${args.url}`);
        console.log('status unread  verdict FAIL  (1 fail, 0 warn, 0 info)');
        console.log(`  FAIL ${f.code.padEnd(24)} ${f.msg}`);
      }
      return 1;
    }
    console.error(`x402-check: request failed: ${e.message}`);
    return 2;
  }

  if (status === 402 && !args.staticCheck && args.requireBinding) {
    findings.push({ level: 'WARN', code: 'binding-unmeasured', msg: '--require-binding needs the second read; --no-static suppressed it' });
  }
  if (args.staticCheck && status === 402) {
    try {
      const h2 = { ...headers };
      await new Promise(r => setTimeout(r, 1200));
      const { res: r2 } = await fetchOne(args.url, h2, args.timeout * 1000);
      const second = decodePaymentRequired(r2).fromHeader;
      if (second && headerRaw) {
        const same = JSON.stringify(second.accepts) === JSON.stringify(headerRaw.accepts);
        const hasNonce = /nonce|expiresAt|expires_at/i.test(JSON.stringify(headerRaw));
        if (same && !hasNonce) {
          if (args.requireBinding) findings.push({ level: 'FAIL', code: 'offer-binding', msg: 'two requests 1.2s apart return an identical offer with no nonce/expiry: the offer you sign is a cached document, not a quote the seller is bound to (--require-binding)' });
          else findings.push({ level: 'INFO', code: 'static-offer', msg: 'two requests 1.2s apart return an identical offer with no nonce/expiry: this 402 is a cached document, not a per-request quote' });
        }
      }
    } catch { /* second read is best-effort */ }
  }

  const fails = findings.filter(f => f.level === 'FAIL');
  const warns = findings.filter(f => f.level === 'WARN');
  const infos = findings.filter(f => f.level === 'INFO');

  if (args.json) {
    console.log(JSON.stringify({ url: args.url, version: VERSION, status, verdict: fails.length ? 'FAIL' : 'PASS', findings }, null, 2));
  } else {
    console.log(`x402-check ${VERSION}  ${args.url}`);
    console.log(`status ${status}  verdict ${fails.length ? 'FAIL' : 'PASS'}  (${fails.length} fail, ${warns.length} warn, ${infos.length} info)`);
    if (!findings.length) console.log('  no structural problem found in the unpaid 402 challenge');
    for (const f of [...fails, ...warns, ...infos]) console.log(`  ${f.level.padEnd(4)} ${f.code.padEnd(24)} ${f.msg}`);
  }
  return fails.length ? 1 : 0;
}

if (require.main === module) {
  run(process.argv.slice(2)).then(code => process.exit(code)).catch(e => { console.error('x402-check:', e.message); process.exit(2); });
}

module.exports = { checkChallenge, checkDiscovery, checkClientCap, checkHeaderBudget, decodePaymentRequired, parseArgs };
