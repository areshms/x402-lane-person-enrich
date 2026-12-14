# BUYER STORY — Person Enrichment Lane (person-enrich-lane.ares-hms.workers.dev)

## WHAT THIS DOES
An agent building a prospect, outreach, or research flow needs public signal about a person: give a GitHub handle (or name+city, or an email) and buy back assembled public data — profile, repos, social accounts, organizations, contribution counts. Three routes: `/v1/enrich/by-github` ($0.15), `/v1/enrich` name+city ($0.18), `/v1/enrich/by-email` ($0.18). All sources are free public data; the lane charges for assembly, and its precision band (~40–75% depending on how famous the person is) is disclosed on the challenge card itself — no false "identity verification" claims.

## BEFORE / AFTER
| | Before | After (this lane) |
|---|---|---|
| Account | Clearbit-class seats (contract + monthly minimums), Apollo.io accounts ($49+/seat/mo with credits), data-broker accounts with compliance checks | **None** — $0.15 per call |
| Data quality | Vendor claims "identity verified" (often just cross-DB joins) | Honest precision band, source-listed JSON, no token-walled or 403 upstreams (removed from coverage when they dead-ended) |
| Integration | Vendor SDK + key + schema glue | One challenge → one USDC transfer → JSON. Verified live: settle txs recorded in the auto-clone ledger; body returned real profile/repos/orgs data |
| Unit price | Enrichment-family comps ~$0.02 median on Bazaar; enterprise seats 1000× that | $0.15/$0.18 — above comp median, justified by cross-source assembly + verified live output (recorded) |

## PRICE DECISION (recorded)
$0.15/$0.18 premium vs the $0.02 comp median is justified by real-data assembly (multiple free sources joined per call) — recorded per the playbook rule. If 2nd-payer volume stalls, the by-github entry price drops first (recorded in ledger before redeploy).

## KNOWN GAP (fixer queued)
Paid responses historically lacked the `PAYMENT-RESPONSE` settlement-proof header (4/4 settles txid-null) — challenge/price/verification all correct, CDP settle succeeds; instrumented `wrangler tail` diagnosis queued (single-child rule: after the TikTok push).
