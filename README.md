[![selftest](https://github.com/minia2auk/x402-check/actions/workflows/selftest.yml/badge.svg)](https://github.com/minia2auk/x402-check/actions/workflows/selftest.yml)

# x402-check

Inspect a live x402 endpoint **before you pay it**.

A 402 can be structurally valid and still mislead the buyer. This tool sends one
unpaid request (two when the static-offer check runs), reads the challenge the
endpoint actually serves, and reports the defects that cost money or clients:

- the body and the `PAYMENT-REQUIRED` header carry different `accepts[]`
- an EIP-712 `exact` offer with no `extra.name` / `extra.version` (unbuildable domain)
- a float or otherwise non-integer `amount` (cannot be signed losslessly)
- a non-CAIP-2 `network`, or a `payTo` / `asset` that is not a 20-byte address
- `x402Version: 2` with `resource` as a string instead of an object
- a discoverable listing whose advertised `input.example` is empty, or violates
  its own `input.schema.required`
- `output.example` that echoes none of the input example's values and carries no
  `answerBasis` — nothing ties the response to the request. Services with no
  input example are not flagged (there is no pair to check)
- a price above the reference client's **$1 per-call default spend cap** that the
  402 does not disclose — that client will refuse the payment
- a `PAYMENT-REQUIRED` value over **aiohttp's 8,190-byte default per-line limit**
  — a Python aiohttp buyer gets `Got more than 8190 bytes when reading` and never
  sees the 402 (WARN; the Node block limit below is a FAIL because it is fatal)
- response headers over **Node/undici's 16,384-byte default block limit**. This
  tool runs on that same client, so it cannot read such a response either — it
  reports `header-node` instead of a network error. If you call an endpoint with
  `x402-check` and get `UND_ERR_HEADERS_OVERFLOW`, that is the finding: a buyer
  on `@x402/fetch` fails identically, before the challenge is visible
- the same cached offer on two reads with no nonce/expiry (a document, not a quote;
  INFO by default, FAIL under `--require-binding`)
- a declared quote expiry that is already past (WARN by default, FAIL under
  `--min-quote-seconds`), or that leaves less than `--min-quote-seconds` to sign
  (FAIL; no declared expiry is FAIL `quote-lifetime-unmeasured` under that flag)
  — the clock is surfaced, the minimum is the buyer's policy. Only `accepts[]`
  and its `extra` are in scope: a date inside an advertised output example
  (a certificate's or domain's expiry) is a payload value, not the offer's clock

It does **not** test whether the endpoint enforces payment (accepts a forged
txHash, replays a receipt, etc.). That needs a signed payment and is a different
check — black-box payment-enforcement auditing is a paid service, not something
this CLI can do safely.

Nothing is signed and nothing is paid. Only run it against endpoints you are
allowed to call.

## Usage

The package is scoped, so the one-shot invocation names the scope:

```bash
npx @minia2a/x402-check https://minia2a.uk/x402/x402-format-bytes
npx @minia2a/x402-check https://example.com/paid/api --json
npx @minia2a/x402-check "$URL" --max-price 0.05 --header "authorization: Bearer $TOKEN"
```

After `npm i -g @minia2a/x402-check` (or a local install) the command is simply
`x402-check`. The bare name is not a package on npm: `npx x402-check` fails with
`E404`.

```
x402-check 0.1.7  https://minia2a.uk/x402/x402-format-bytes
status 402  verdict PASS  (0 fail, 0 warn, 2 info)
  INFO static-offer           two requests 1.2s apart return an identical offer ...
  INFO unpaired-examples      output.example is advertised without answerBasis ...
```

Flags:

| flag | meaning |
| --- | --- |
| `--json` | machine-readable report (`verdict`, `findings[]`) |
| `--timeout <s>` | per-request timeout, default 20 |
| `--max-price <usd>` | FAIL when the cheapest offer is above this, default 1.00 |
| `--header "k: v"` | extra request header, repeatable |
| `--no-static` | skip the second read |
| `--require-binding` | promote a static offer (identical re-read, no `nonce`/`expiry`) from INFO to FAIL — for buyers who require the signed offer to be one the seller is bound to settle. Needs the second read; `--no-static` turns it into a `binding-unmeasured` WARN |
| `--min-quote-seconds <n>` | FAIL when a declared quote expiry (`expiresAt` / `validUntil` / `deadline` anywhere in `accepts[]` or `extra`) is already past or leaves fewer than `n` seconds, and FAIL as `quote-lifetime-unmeasured` when the challenge declares no expiry at all. Off by default: a missing expiry is not a defect, but a buyer can make it a gate |

Exit codes: `0` no failures, `1` at least one FAIL, `2` usage or network error.

## Scope

- Reads `PAYMENT-REQUIRED` (base64 JSON) and, when present, the 402 body. A body
  document is accepted when the header is absent, but a *discoverable* listing
  without the header is flagged: at least one indexer reads only the header.
- USD conversion assumes 6-decimal USDC on `eip155:*`. Anything else is reported
  as unmeasured rather than converted.
- Discovery checks read the `bazaar` extension shape; other extensions are
  reported only when they break the base challenge.

MIT.
