# Person Enrichment Lane — x402 data rail

**Public-source person signal assembly.** Given a name+city (or GitHub handle, or email), assembles signals from free public APIs into a best-effort person profile. NO cross-source identity verification — this is signal assembly, not verified identity.

**Precision varies**: ~40-75% for famous developers with a strong public footprint; lower for less-public individuals. See [Limitations](#limitations-honest) below.

## Pricing

| Route | Price | Description |
|-------|-------|-------------|
| `/v1/enrich?name=&city=` | **$0.18** | Full person signal assembly from public sources |
| `/v1/enrich/by-github?handle=` | **$0.15** | GitHub-focused profile + repos |
| `/v1/enrich/by-email?email=` | **$0.18** | Email-focused enrichment (GitHub commits + npm) |
| `/v1/coverage` | Free | Source status & limitations per endpoint |
| `/health` | Free | Health check |

## Data Sources

### GitHub Users API ([docs](https://docs.github.com/en/rest/users/users))
- **Cost**: FREE (60 req/hr unauthenticated, 5000 req/hr with `GH_TOKEN`)
- **Lookup**: `GET /search/users?q=name+location:city` and `GET /users/{login}`
- **Data returned**: login, name, avatar, bio, company, blog, location, email, twitter, repo counts, follower counts, profile creation date
- **Notes**: Rate-limited heavily without a token. The `location:` qualifier does case-insensitive substring match against the user's profile location field.

### npm Registry ([docs](https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md))
- **Cost**: FREE (no authentication required)
- **Lookup**: `GET /-/v1/search?text=maintainer:name` or `text=email:address`
- **Data returned**: Package names, descriptions, publisher metadata
- **Coverage**: Good for JavaScript/Node.js developers who publish packages with a public maintainer field

### PyPI JSON API ([docs](https://warehouse.pypa.io/api-reference/json.html))
- **Cost**: FREE
- **Lookup**: `GET /pypi/{project}/json` (project-level only — NOT a person search API)
- **Coverage**: **Limited.** There is no person-search endpoint on PyPI. The current implementation does a project-name lookup only (first-name-as-project heuristics), not a person search. This source is included for exact-project-name enrichment only.

### OpenCorporates API ([docs](https://api.opencorporates.com/documentation/API-Reference))
- **Cost**: FREE tier is **non-functional** — requires a registered API token.
- **Status**: Currently returns empty/simulated results. **Not a working source** without a registered token.
- **Coverage**: Best for the UK, Ireland, and jurisdictions with open registries — when a token is available.

### Blocked / Not Working
| Source | Status | Reason |
|--------|--------|--------|
| **Crunchbase** | ❌ Blocked | Returns 403 on all headless requests |
| **LinkedIn** | ❌ Blocked | Blocks all automated access |
| **SEC EDGAR** | ❌ Not implemented | No endpoint exists |
| **PyPI as person search** | ❌ Not supported | PyPI has no user/person search API |

## Limitations (honest)

| Limitation | Detail |
|------------|--------|
| **GitHub rate limit** | 60 req/hr without `GH_TOKEN` — will 403 after ~2-3 enrichments per IP/minute |
| **npm requires maintainer match** | Search by first-name-only; may return false positives |
| **PyPI no person search** | PyPI doesn't expose a user search API; only project-by-name lookup |
| **OpenCorporates non-functional** | Free API tier requires a registered token; no token = no results |
| **LinkedIn / Crunchbase blocked** | Both block headless scraping — not data sources |
| **No cross-source verification** | We do NOT confirm the same human controls multiple accounts — this is signal assembly only |
| **Precision range** | ~40-75% for famous developers with strong public footprint; lower for less-public individuals |
| **Rate limiting** | Per-isolate in-memory Map (20 RPM per IP) — NOT shared across Workers. Proper global rate limiting would require D1 or KV. |

## Environment Variables (wrangler secrets)

| Secret | Required | Description |
|--------|----------|-------------|
| `MERCHANT_ADDRESS` | Yes | EVM address for USDC payments (Base mainnet) |
| `CDP_API_KEY_ID` | Yes | Coinbase CDP API key ID for facilitator auth |
| `CDP_API_KEY_SECRET` | Yes | Coinbase CDP API key secret for JWT signing |
| `SOLANA_PAYTO` | No | Solana USDC SPL token account for cross-chain payments |
| `GH_TOKEN` | No | GitHub personal access token (increases rate limit to 5000/hr; Authorization: Bearer header) |

## Deploy

```bash
cd worker
npx wrangler deploy
npx wrangler secret put MERCHANT_ADDRESS
npx wrangler secret put CDP_API_KEY_ID
npx wrangler secret put CDP_API_KEY_SECRET
# Optional:
npx wrangler secret put GH_TOKEN
npx wrangler secret put SOLANA_PAYTO
```

## Live Test

```bash
# Expect 402 (payment required)
curl -si https://person-enrich-lane.ares-hms.workers.dev/v1/enrich?name=John%20Smith&city=Columbus,%20OH

# Coverage (free — describes source status)
curl -s https://person-enrich-lane.ares-hms.workers.dev/v1/coverage | jq .

# OpenAPI schema
curl -s https://person-enrich-lane.ares-hms.workers.dev/openapi.json | jq .
```

## Bazaar Listing (draft)

See `data/bazaar-listing.json` for the Bazaar submission.