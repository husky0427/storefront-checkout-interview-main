# Solution notes

## How to run

```bash
npm run dev      # starts payment-service :4242, backend :4000, frontend :3000
npm test         # in another terminal
```

Node.js 20.10+ only. No `npm install`: every service uses only the Node standard library.

## Stack and design

- Plain Node.js (`node:http`, `node:crypto`), no frameworks or dependencies. All three services keep their data in memory.
- `services/payment-service/server.mjs`: the fake processor. It handles API-key auth, `Idempotency-Key`, the test
  cards, and webhook delivery with signing and retries (1 attempt plus 4 retries with backoff, re-signed on every
  attempt). It stores only `card_last4`, never the full card number.
- `services/backend/`
  - `lib/csv.mjs`: an RFC 4180 parser that handles quotes, `""` and newlines inside fields, and records the file line
    where each record starts, so the report can point at it.
  - `lib/catalog.mjs`: the product and plan rules plus the startup import, which produces the import report.
  - `lib/store.mjs`: orders, subscriptions and the event rules.
  - `lib/webhook.mjs`: HMAC verification over the raw body bytes with `timingSafeEqual`, and the 300 s tolerance.
  - `lib/migration.mjs`: the Level 3 migration.
- `services/frontend/`: a static vanilla JS single-page app. The browser calls the backend directly (CORS) and sends
  the card number straight to the payment service. `/config.js` injects `BACKEND_URL` and `PAYMENT_URL`.

### Webhooks: at least once, in any order

- **Dedupe by event id.** An event is applied once; repeats get `200` with `duplicate`.
- **Replay, not mutate.** Each order or subscription keeps the events applied to it, and its status is recomputed by
  replaying them sorted by `created`. A late, older event therefore gives the same result as in-order delivery.
- **Inventory goes down exactly once**, the first time an order becomes `paid` (an `inventory_applied` flag).
- **Find the target by `payment_id` in our own index**, not by trusting `metadata`. Unknown payments get `2xx` and are
  ignored.
- **A `payment.succeeded` whose amount or currency differs from what we charged is ignored.** The order or
  subscription does not become paid or active.
- **Idempotent payment creation.** The backend sends `Idempotency-Key = order_id / subscription_id` when it creates a
  payment, so its own retries cannot create double charges.

## Decisions and assumptions

**Import policy:** reject anything whose meaning we would have to guess (units, stock, currency). Normalize harmless
formatting (case, whitespace, encoding) and record a warning. Every row shows up in the report.

| Row | Decision | Why |
| --- | --- | --- |
| `TRAIL-*` with prices `24.99` / `39.50` / `89.00` | **Rejected** | Probably dollars from the supplier feed, but guessing the unit wrongly would sell at 1/100 or 100× the price. **Question for the owner:** are these dollars? If so, we convert them. |
| `CHAIR-CAMP-FOLD` with inventory `-5` | Rejected | We cannot know the real stock. |
| `HAMMOCK-NYLON` with inventory `TBD` | Rejected | Same reason. |
| `KNIFE-FOLD-EU` priced in EUR | Rejected | The store sells in USD only. |
| `BAG-STUFF-SET` with price 0 | Rejected | The price must be greater than 0. |
| `BOTTLE-KIDS-350` with no name | Rejected | Customers would see a blank product. |
| ` mug-ceramic-01` (duplicate) | Rejected | Of the two rows, we keep the one with the newer `updated_at` (2026-10-30, $18, 40 in stock). The other is from 2025. |
| `ACTIVE`, `active `, `usd` | Normalized + warning | The meaning is clear. |
| `CafÃ© Latte Mug` | Repaired to `Café` + warning | UTF-8 that was decoded as Latin-1. |
| `STICKER-PACK-10` at $2,499.00 | Imported + warning | Valid by the rules but suspicious (likely 2499 = $24.99). It needs a person to check it. |
| `pro-annual` at 1900 | **Corrected to 19000** + warning | Finance's rule says annual = 10 × monthly. The old provider also charged Carmen 19000. |
| `team-monthly` at `49.00` | **Rejected** | Same policy as product prices. The legacy log shows 4900 was charged, so it is very likely $49. **Question for the owner.** |
| `starter-2024` | Imported, inactive | Not shown in `/plans`. |

- Archived products load but are not sold (`404` from `/products/{sku}`). They can still be restocked.
- `POST /products` defaults `currency` to USD, `inventory` to 0 and `status` to active when they are left out.
- If an order is paid but the stock has run out in the meantime (two carts racing), inventory stays at 0 and the order
  is flagged `needs_attention` so a person can refund or backorder it. Stock is not reserved at order creation; the spec
  says to decrement when paid.

- `GIFTBOX-SAMPLER` has a quoted, multi-line description with `""` escapes. It is valid CSV, which is why the parser
  follows RFC 4180 instead of splitting on newlines: 53 physical lines, 49 records.
- Result: products 49 read / 40 imported / 9 rejected / 5 warnings (38 for sale, 2 archived); plans 5 read / 4
  imported / 1 rejected / 1 warning.

**Level 3:** the payment log decides each customer's status, not the old store's `legacy_subscription_status` field.
Every disagreement appears as a warning in the report.

Customer rows:

| Row | Decision | Why |
| --- | --- | --- |
| `cust_016` `pat.lee@` | Rejected | Invalid email. |
| `cust_019` `priya.shah@example.com ` | Rejected as a duplicate of `cust_007` | Emails are not case-sensitive; trimmed and lowercased they are the same person. Her paid event still applies to the merged customer. |
| `cust_012` plan `pro-montly` | Imported + warning | A typo; the plan comes from the payment log (`pro-monthly`), not this column. |
| `cust_013` created_at `05/06/2026` | Imported + warning, `created_at` left empty | Could be 5 May or 6 June; nothing depends on it, so we don't guess. |

Event deliveries (24 read, 16 applied, 8 skipped):

- Deduplicated by event id: `dlv_0008` (repeat of `dlv_0007`) and `dlv_0024` (same refund sent again a month later).
- Bad signature: `dlv_0012` and `dlv_0021`. Skipped, never trusted.
- Amount or currency mismatch: `dlv_0013` (900 for a 1900 plan) and `dlv_0014` (EUR).
- Unknown plan: `dlv_0019` (`team-monthly` was rejected at import).
- Unknown customer: `dlv_0020` (`unknown.buyer@example.net` is not in the export). Skipped, not auto-created.
- The rest are applied in `created` order, not delivery order. A refund applies only to the customer's current
  subscription payment.

Final status of every legacy customer (checked against `GET /customers/{email}/subscription`):

| Customer | Old store said | Result | Why |
| --- | --- | --- | --- |
| Avery, Blake, Devon, Nora | active | `active` | Paid the plan price. Devon's duplicate delivery is ignored. |
| Carmen | active | `active` (pro-annual) | Paid 19000, which matches the corrected annual price. |
| Emery | active | `active` | Paid, refunded, then paid again with a new payment. The late duplicate refund is deduplicated. |
| Farah | active | `canceled` | The refund arrived before the payment, but by `created` it comes after it. |
| Priya | none / active (2 rows) | `active` | One customer; paid pro-monthly. |
| Gabriel | past_due | `payment_failed` | Failed payment; the later "success" has a forged signature. |
| Hana | active | `none` | Paid 900 for pro-monthly (1900). |
| Isaac | active | `none` | Paid in EUR. |
| Jules | active | `none` | No payment in the log at all. |
| Kai | active | `active` | Paid pro-monthly; the CSV plan typo doesn't matter. |
| Lena | active | `active` (basic-monthly) | The pro-annual upgrade for 900 has a bad signature and is skipped. |
| Milo | canceled | `canceled` | Paid, then refunded. |
| Quinn | active | `none` | `team-monthly` is rejected, so the payment can't be matched to a plan. |
| Rae | none | `none` | Never subscribed. |
| Pat | none | (rejected) | Invalid email. |

**Provisional decisions to confirm with the owner.** I went with the conservative option for each of these so that
nothing is sold or activated on a guess. Each is a small rule change if the owner answers differently.

1. `TRAIL-*` prices and `team-monthly` `49.00`: are they dollars? If yes, convert to cents. That also makes Quinn
   `active`.
2. `pro-annual`: corrected to 19000 under the finance rule. Confirm that it was only an export error.
3. `CHAIR-CAMP-FOLD` stock `-5`: rejected. What is the real stock?
4. `STICKER-PACK-10` at $2,499.00: imported with a warning. Is it really $24.99?
5. Hana, Isaac and Jules: the old store says `active`, but there is no valid matching payment. Should they be contacted,
   or given access anyway?
6. `unknown.buyer@example.net`: paid but isn't a customer. Find the account, or refund?
- Each run rebuilds the legacy subscriptions from scratch, so running it twice gives the same state and the same
  report. Legacy subscriptions always count as older than ones created in the new store.

## How I checked the work

- `npm test`: 54/54 pass (L1, L2, L3).
- Read the import report and the migration report line by line against the data files, and checked every legacy
  customer's final status by hand (the Level 3 table above).
- Re-verified every legacy `x-legacy-signature` independently with `LEGACY_WEBHOOK_SECRET`: exactly `dlv_0012` and
  `dlv_0021` fail, and every `t` equals the body's `created`.
- Sent webhooks out of order by hand: a late, older `failed` after `succeeded` leaves the subscription `active`; a
  `refunded` that arrives before the older `succeeded` ends `canceled`.

## Known gaps and next steps

- Everything is in memory, so a restart loses orders and subscriptions. Next step: SQLite or Postgres, with event
  dedupe enforced by a unique key.
- No admin authentication (the spec allows this).
- An order `payment.refunded` is recorded but does not change the status or return stock (the spec defines no order
  status for it).
- The backend does not call `GET /payments/{id}` to double-check. It relies on the signature plus the amount check.
- No subscription renewals or intervals; only the first payment is handled.
- The answers to the six owner questions above may change the import rules.

## Working with the agent

- Before writing code, I had the agent read the spec, all the tests, and every row of the data, including decoding and
  verifying every legacy webhook signature, so the rules came from the data rather than guesses.
- I chose the "reject what we'd have to guess" import policy and the replay-by-`created` event model; the agent
  implemented them.
- _(Add your own notes: where you corrected the agent, what you would ask differently.)_
