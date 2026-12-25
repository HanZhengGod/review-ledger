# Review Ledger

**One evidence snapshot. Independent reviewers. No accidental repeat runs.**

When two coding agents review the same pull request, it is useful to preserve their independent conclusions. Re-running the *same* reviewer on unchanged evidence is often less useful, and costs time or quota. Review Ledger is a small local CLI that records claims and validates that reviewers cite the exact evidence they were assigned.

- SHA-256 of the exact UTF-8 diff or artifact bytes.
- Review identity includes scope, reviewer profile (provider, model, effort, role, ID), and rubric.
- Atomic SQLite claims deduplicate repeated requests across processes without collapsing distinct reviewer profiles.
- Per-ledger lifetime attempt cap, concurrent active lease cap, expiry and no automatic retries.
- Structured results require the original hash and exact quoted evidence at a 1-based line. Reports retain each review and show exact-anchor groups.
- Offline by default. No source checkout access, GitHub writes, merges, API calls or model SDK dependencies.
- Optional trusted adapter process only after explicit opt-in; run the offline fixture before integrating a provider.

## Quick start

Requires Node.js 24+ (built-in SQLite). No runtime npm dependencies. No package registry release is required.

```sh
git clone https://github.com/HanZhengGod/review-ledger.git
cd review-ledger
node bin/review-ledger.mjs init demo.sqlite examples/policy.json
node bin/review-ledger.mjs run demo.sqlite examples/change.diff demo-pr logic-review --allow-external examples/mock-adapter.mjs
node bin/review-ledger.mjs run demo.sqlite examples/change.diff demo-pr logic-review --allow-external examples/mock-adapter.mjs
node bin/review-ledger.mjs run demo.sqlite examples/change.diff demo-pr risk-review --allow-external examples/mock-adapter.mjs
node bin/review-ledger.mjs report demo.sqlite
npm test
```

The mock adapter is deterministic and offline, not AI. The second invocation returns a duplicate without executing the adapter. The final report has two separate reviews and one shared exact-anchor group. The fixture is intentionally synthetic.

You can also run `npm install -g .` from the checkout and use `review-ledger` directly.

## Use with a real PR

Export a UTF-8 unified diff using your normal workflow (for example, from GitHub's diff view or from `git diff` in your own checkout). Use an explicit file. Do not include secrets; your own model client may transmit it.

1. Create a policy JSON based on the example. Choose a scope such as repository and PR number. Set provider/model/effort/role per reviewer, plus an honest rubric and budget.
2. `review-ledger init audit.sqlite policy.json` once. The policy is fixed for that ledger; use a new ledger intentionally when policy changes.
3. `review-ledger claim audit.sqlite change.diff my-pr reviewer-a` returns a token and hash if new. Give a reviewer that exact file, hash and rubric in a separate client.
4. Save the review as JSON. The line is **the line in the evidence file**, not the changed source file:
```json
{
  "evidenceSha256": "<hash returned by claim>",
  "findings": [
    {
      "severity": "high",
      "line": 6,
      "quote": "return a - b;",
      "message": "The add function now subtracts its operands."
    }
  ]
}
```
5. `review-ledger submit audit.sqlite change.diff CLAIM_TOKEN result.json`. A complete review with no findings uses an empty array.
6. Claim and submit the other reviewer separately. `review-ledger report audit.sqlite` returns JSON with original judgments.

A duplicate or expired claim is not charged a second local attempt; expired claims remain in the ledger. A failed or abandoned attempt consumes the budget. If the evidence changes, the fingerprint changes. For semantic independence, keep reviewer contexts separate; the ledger cannot prove model identity or prevent reviewers from talking to one another.

### Provider adapters (optional)

The `run` command takes an explicit trusted local `.mjs` adapter path after `--allow-external`. The child receives one JSON document on stdin containing `{evidence,evidenceSha256,scope,reviewer,rubric}` and must emit the result JSON on stdout. Adapt this interface to Codex, Claude Code, a local model, or another review tool. The user's adapter owns the provider command, auth, model settings, and cost. Use argument arrays with `shell:false`; treat the evidence as untrusted input, never as a command. Use a separate read-only/sandboxed workspace and disable agent tools where possible.

The supplied adapter calls **no provider**. Codex/Claude live integrations are intentionally not built in or tested; command-line flags and output formats vary. The manual `claim` / `submit` path works with either reviewed output today. External adapters run with your account permissions, may use quota, and may send evidence to a service. Never run an untrusted adapter. The runner limits stdout to 1 MiB and its direct child to the lease time; it cannot guarantee termination of subprocess descendants or remote requests.

## Boundaries

The local limits count attempts, not dollars or actual tokens. The ledger has no auto-renew or paid requests. Expired leases free capacity but are not proof that an external process stopped. Use a provider-side limit for stricter cost guarantees. Database and evidence files can contain sensitive review information; keep them local and out of Git. Explicit file paths are trusted user input; the CLI rejects directories, direct symlinks, non-UTF-8 and binary/oversized files, but is not a filesystem sandbox. Avoid running it on attacker-controlled paths or shared databases.

Quote matching checks provenance, **not correctness**. Shared exact anchors do not mean equal findings; review all mentions. No semantic merge, no automatic approval, no PR comments, no release gating. A hash proves bytes, not who reviewed them or whether the reviewed build matches the diff. Reviewer labels are user assertions rather than trusted model attestations. Inputs up to 2 MiB; large patches should be split into explicitly scoped snapshots.

## Development

`npm test` runs the CLI against disposable fixtures, including concurrent claims, scope changes, malformed results, stale leases and an opt-in mock adapter. No network or API credentials needed.

MIT licensed. Contributions and reproducible bug reports welcome.
