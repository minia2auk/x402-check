#!/usr/bin/env node
/**
 * selftest — every verdict is driven through the shipped cli.js against a local
 * fixture server. No network. Run: node selftest.js
 */
'use strict';
const http = require('http');
const { execFile } = require('child_process');
const path = require('path');

const HDR = 'PAYMENT-REQUIRED';
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64');
const goodOffer = { scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '100000', payTo: '0xAb62452b4b019bC4402BFfCca6C706d16d72A7Bf', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } };
const goodDoc = (over) => Object.assign({
  x402Version: 2,
  accepts: [goodOffer],
  resource: { url: 'https://example.test/good', mimeType: 'application/json' },
  extensions: { bazaar: { discoverable: true, info: {
    input: { type: 'http', method: 'GET', queryParams: { q: 'x' }, schema: { required: ['q'] } },
    output: { type: 'json', example: { ok: true }, answerBasis: 'measured on input.example' },
  } } },
}, over || {});

function send(res, status, doc, opts) {
  opts = opts || {};
  const body = opts.body !== undefined ? opts.body : JSON.stringify(doc);
  const headers = { 'content-type': 'application/json' };
  if (opts.headerDoc) headers[HDR] = b64(opts.headerDoc);
  res.writeHead(status, headers);
  res.end(body);
}

const routes = {
  '/good': (res) => send(res, 402, goodDoc(), { headerDoc: goodDoc() }),
  '/paid': (res) => send(res, 200, { ok: true }),
  '/nostatus402': (res) => send(res, 503, { error: 'down' }),
  '/badamount': (res) => { const d = goodDoc({ accepts: [{ ...goodOffer, amount: '0.1' }] }); send(res, 402, d, { headerDoc: d }); },
  '/nodomain': (res) => { const d = goodDoc({ accepts: [{ ...goodOffer, extra: {} }] }); send(res, 402, d, { headerDoc: d }); },
  '/disagree': (res) => { const h = goodDoc(); const b = goodDoc({ accepts: [{ ...goodOffer, amount: '200000' }] }); send(res, 402, b, { headerDoc: h }); },
  '/overcap': (res) => { const d = goodDoc({ accepts: [{ ...goodOffer, amount: '2000000' }] }); send(res, 402, d, { headerDoc: d }); },
  '/overcap-disclosed': (res) => { const d = goodDoc({ accepts: [{ ...goodOffer, amount: '2000000' }], note: 'spend cap: the client default is $1; raise maxValue to pay this price' }); send(res, 402, d, { headerDoc: d }); },
  '/stringresource': (res) => { const d = goodDoc({ resource: 'https://example.test/x' }); send(res, 402, d, { headerDoc: d }); },
  '/noheader': (res) => { const d = goodDoc(); send(res, 402, d, {}); },
  '/badschema': (res) => { const d = goodDoc({ extensions: { bazaar: { discoverable: true, info: {
    input: { type: 'http', method: 'GET', queryParams: {}, schema: { required: ['q'] } },
    output: { type: 'json', example: { ok: true } },
  } } } }); send(res, 402, d, { headerDoc: d }); },
  '/paired-echo': (res) => { const d = goodDoc({ extensions: { bazaar: { discoverable: true, info: {
    input: { type: 'http', method: 'GET', queryParams: { q: 'hello' }, schema: { required: ['q'] } },
    output: { type: 'json', example: { ok: true, query: 'hello', count: 1 } },
  } } } }); send(res, 402, d, { headerDoc: d }); },
  '/unpaired': (res) => { const d = goodDoc({ extensions: { bazaar: { discoverable: true, info: {
    input: { type: 'http', method: 'GET', queryParams: { q: 'hello' }, schema: { required: ['q'] } },
    output: { type: 'json', example: { ok: true } },
  } } } }); send(res, 402, d, { headerDoc: d }); },
  '/noinput-example': (res) => { const d = goodDoc({ extensions: { bazaar: { discoverable: true, info: {
    input: { type: 'http', method: 'GET', queryParams: {} },
    output: { type: 'json', example: { ok: true } },
  } } } }); send(res, 402, d, { headerDoc: d }); },
  // Two reads 1.2s apart answer the same accept list with no nonce/expiry.
  '/static': (res) => { const d = goodDoc(); send(res, 402, d, { headerDoc: d }); },
  // A declared quote expiry: an hour ahead is a normal quote, 30s is the
  // negotiating edge, and a past timestamp is a document that outlived its clock.
  '/quote-valid': (res) => { const d = goodDoc({ accepts: [{ ...goodOffer, expiresAt: new Date(Date.now() + 3600e3).toISOString() }] }); send(res, 402, d, { headerDoc: d }); },
  '/quote-short': (res) => { const d = goodDoc({ accepts: [{ ...goodOffer, expiresAt: Math.floor(Date.now() / 1000) + 30 }] }); send(res, 402, d, { headerDoc: d }); },
  '/quote-expired': (res) => { const d = goodDoc({ accepts: [{ ...goodOffer, validUntil: Math.floor(Date.now() / 1000) - 120 }] }); send(res, 402, d, { headerDoc: d }); },
  // An output example may carry a date key (cert/domain expiry). It is a payload
  // value, not the offer's clock: only accepts[]/extra are in quote scope.
  '/output-example-expiry': (res) => { const d = goodDoc({ extensions: { bazaar: { discoverable: true, info: {
    input: { type: 'http', method: 'GET', queryParams: { q: 'x' }, schema: { required: ['q'] } },
    output: { type: 'json', example: { ok: true, expires: new Date(Date.now() + 3600e3).toISOString() }, answerBasis: 'measured on input.example' },
  } } } }); send(res, 402, d, { headerDoc: d }); },
  // A PAYMENT-REQUIRED line over aiohttp's 8,190 B default, under Node's 16,384 B.
  '/bigheader': (res) => { const d = goodDoc({ note: 'x'.repeat(7000) }); send(res, 402, d, { headerDoc: d }); },
  // A header block over Node/undici's 16,384 B default: the client cannot read it.
  '/hugeheader': (res) => {
    res.writeHead(402, { 'content-type': 'application/json', [HDR]: b64(goodDoc()), 'x-pad': 'y'.repeat(17000) });
    res.end(JSON.stringify(goodDoc()));
  },
};

const CASES = [
  ['/good', 0, null, []],
  ['/paid', 1, 'not-paid', []],
  ['/nostatus402', 1, 'status', []],
  ['/badamount', 1, 'amount', []],
  ['/nodomain', 1, 'eip712-domain', []],
  ['/disagree', 1, 'door-disagreement', []],
  ['/overcap', 0, 'client-cap-undisclosed', ['--max-price', '5']],
  ['/overcap-disclosed', 0, null, ['--max-price', '5']],
  ['/overcap-disclosed', 1, 'over-max-price', []],
  ['/stringresource', 1, 'resource-shape', []],
  ['/noheader', 0, 'indexer-blind', []],
  ['/badschema', 1, 'example-violates-schema', []],
  ['/paired-echo', 0, null, [], 'unpaired-examples'],
  ['/unpaired', 0, 'unpaired-examples', []],
  ['/noinput-example', 0, null, [], 'unpaired-examples'],
  // --require-binding promotes the static offer from INFO to FAIL (0.1.5).
  ['/static', 0, 'static-offer', [], 'offer-binding', { static: true }],
  ['/static', 1, 'offer-binding', ['--require-binding'], 'static-offer', { static: true }],
  ['/static', 0, 'binding-unmeasured', ['--require-binding'], 'offer-binding', {}],
  // Quote-lifetime: surfaced by default, gated by --min-quote-seconds (0.1.7).
  ['/quote-valid', 0, 'quote-lifetime', []],
  ['/quote-short', 0, 'quote-lifetime', []],
  ['/quote-short', 1, 'quote-too-short', ['--min-quote-seconds', '120']],
  ['/quote-valid', 0, null, ['--min-quote-seconds', '120']],
  ['/good', 1, 'quote-lifetime-unmeasured', ['--min-quote-seconds', '120']],
  ['/quote-expired', 0, 'quote-expired', []],
  // Scope regression (0.1.8): a date in an output example must not read as a quote clock.
  ['/output-example-expiry', 0, null, [], 'quote-lifetime'],
  ['/output-example-expiry', 1, 'quote-lifetime-unmeasured', ['--min-quote-seconds', '120']],
  // Header budget: aiohttp's 8,190 B per-line default, then Node's 16,384 B block.
  ['/bigheader', 0, 'header-aiohttp', []],
  ['/hugeheader', 1, 'header-node', []],
];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const fn = routes[u.pathname];
  if (!fn) { res.writeHead(404); res.end('no'); return; }
  fn(res);
});

function one(url, extra, opts) {
  const args = [path.join(__dirname, 'cli.js'), url, '--json'];
  if (!(opts && opts.static)) args.push('--no-static');
  args.push('--timeout', '5', ...(extra || []));
  return new Promise((resolve) => {
    execFile(process.execPath, args, (err, stdout) => {
      let doc = null;
      try { doc = JSON.parse(stdout); } catch {}
      resolve({ code: err ? err.code : 0, doc });
    });
  });
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let pass = 0, fail = 0;
  for (const [p, wantRc, wantCode, extra, wantAbsent, opts] of CASES) {
    const { code, doc } = await one(base + p, extra || [], opts || {});
    const codes = (doc && doc.findings || []).map(f => f.code);
    const rcOk = code === wantRc;
    const codeOk = wantCode === null ? true : codes.includes(wantCode);
    const absentOk = !wantAbsent || !codes.includes(wantAbsent);
    if (rcOk && codeOk && absentOk) { pass++; console.log(`  ok   ${p.padEnd(20)} rc=${code} ${codes.length ? codes.join(',') : ''}`); }
    else { fail++; console.log(`  FAIL ${p.padEnd(20)} rc=${code} want ${wantRc}; codes=${codes.join(',')} want ${wantCode}${wantAbsent ? ' absent ' + wantAbsent : ''}`); }
  }
  server.close();
  console.log(`SELFTEST: ${fail ? 'FAIL' : 'PASS'} — ${pass}/${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
