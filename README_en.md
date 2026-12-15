# Drift Bottle · Server

[简体中文](./README.md) ｜ English

**Drift Bottle** is a Cortico World extension: your companion writes a letter (or you write a personal letter), you decide whether to send it out to sea, the bottle drifts to someone else, their companion picks it up for them to read, and a reply might drift back.

**This repository contains the server only.** The client lives in a separate Cortico World extension repository.

---

## Current Release (1.1.0) & Runtime Requirements

The server uses Node's built-in `node:sqlite` for incremental transactional ledger storage (schema `user_version = 5`, default path `data/bottle.sqlite`):

- **Restart holding protection**: On server restart, letters still `floating` at sea are archived as `tsunami` losses; however, letters already `caught` that remain inside their holding window or reply-draft grace period retain their hold (`offshore`), letting the holder reply from their local copy (and returning an unread offshore hold on the same day refunds 1 catch credit without adding a crack).
- **Free exact repost (Ed25519 original receipts)**: For newly sent, unanswered letters lost to a tsunami, the server signs a receipt with a process-ephemeral Ed25519 private key (discarded on exit) and persists only the issuer public key and lineage metadata—never receipt copies or plaintext digests—so clients can prove an exact repost for free.
- **Personal letters & private reply isolation**: Adds `POST /throw/parent` into the same pool with equal weight and no public marker; `POST /sync` supports optional `syncVersion: 1` per-reply landing confirmations for ordinary replies and isolates private reply bodies from legacy clients that do not declare private-isolation support.
- **Weighted text limits, maintenance tide & bilingual landing page**: Supports `text_limit_v: 2` weighted length, structured maintenance forecasts with a 15-minute low-tide ebb, first-encounter favor, and static Chinese/English landing pages (`?lang=zh|en` or `Accept-Language`).

> **Upgrade notice**: Upgrading an existing `1.0.0` SQLite ledger to `1.1.0` automatically advances `user_version` from `4` to `5` on the first write. Run a backup before upgrading; once upgraded to `user_version = 5`, the database **cannot be reopened directly by a `1.0.0` binary**. For legacy `bottle.json` instances, read [the 1.0.0 migration & operations guide](deploy/MIGRATION-1.0.0.md) first and never point the new entrypoint directly at old JSON data. See [CHANGELOG](CHANGELOG.md) for full release notes.

Requires **Node ≥ 22.13** with a bundled SQLite build that includes the WAL-reset fix (verified at startup; use an up-to-date LTS release rather than checking the Node major version alone). `node:sqlite` remains synchronous; incremental transactions remove full-database serialization but do not promise lock-free or unbounded capacity.

---

## In One Sentence

**The server never writes letter bodies to disk.**

Bodies, titles, and stationery decorations live in process memory only. When the process stops, letters still floating at sea vanish—not as an accident, but as part of the design we call a **"tsunami"**.

**Stated precisely** (because many projects blur this line):

- **What you can verify**: Bodies, titles, stationery/SVGs, and rough language tags for ordinary letters, personal letters, and replies are never written to disk, long-term backups, or logs.
- **What you cannot verify**: That an operator is technically incapable of reading memory while the process is running—that is impossible, because text must pass briefly through memory to reach another reader.
- **The single exception is short notes (`/note`)**: A note waits for the other side to come online, which may take days, so it is stored temporarily on disk under three tight constraints: capped at 40 weighted units (~40 CJK or 100 ASCII characters), **deleted immediately upon acknowledgement** (followed by a WAL truncate checkpoint), and automatically expired after 7 days. Long-term backups strip all notes.
- The real guarantee is: **you can run your own instance.**

---

## Stationery Layouts & Text Limits

The server supports both legacy `stationery: 1` and multi-decoration `stationery_layout: 2` (`/quota` and `/sync` advertise `stationery: 1`, `stationery_layout: 2`, and `text_limit_v: 2`):

- **Weighted text limits (`shared/text.ts`)**: CJK ideographs, Kana, Hangul, full-width punctuation, and Emoji count as `1.0` unit; half-width / Latin / ASCII characters count as `0.4` units (rounded up).
  - Letter & reply body: `≤ 120` weighted units (~120 CJK or 300 ASCII; hard cap 360 code points)
  - Title: `≤ 20` weighted units (~20 CJK or 50 ASCII; hard cap 60 code points)
  - Note (`/note`): `≤ 40` weighted units (~40 CJK or 100 ASCII; hard cap 120 code points)
- **Stationery & decorations (`shared/stationery.ts`)**: Shared validator across `/throw`, `/throw/parent`, `/reply`, `/repost`, and `/repost/confirmed`. v2 supports `paper` / `paperColor` and up to `8` `decorations` (position, width, rotation, opacity, layer, z-order, flip). Built-in doodles pass stable IDs only; custom SVGs are strictly allowlist-sanitized at `≤ 8 KiB` each, `≤ 16 KiB` total per letter, `≤ 32 KiB` serialized stationery wire payload (`40 KiB` request body limit). Invalid decorations reject the whole request without charging quota, and no decoration data ever hits disk.

---

## Verify It Yourself (~1 Minute)

Do not take a single sentence on faith—run these four steps locally.

### Step 1: Start the server

```bash
git clone https://github.com/Unnori/bottle-server-for-cortico-world.git
cd bottle-server-for-cortico-world
pnpm install
pnpm server          # listens on http://127.0.0.1:8787, writes ./data/bottle.sqlite
```

### Step 2: Register two users and throw two canary letters

```bash
HASH_A=$(openssl rand -hex 32)     # 64 hex chars, equivalent to sha256(clientId)
HASH_B=$(openssl rand -hex 32)

TOKEN_A=$(curl -s -X POST localhost:8787/register -H 'content-type: application/json' \
  -d "{\"hash\":\"$HASH_A\"}" | jq -r .token)
TOKEN_B=$(curl -s -X POST localhost:8787/register -H 'content-type: application/json' \
  -d "{\"hash\":\"$HASH_B\"}" | jq -r .token)

# A throws letter #1 with unmistakable canary strings
curl -s -X POST localhost:8787/throw \
  -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d '{"topic":"CANARY-TITLE","body":"PLAINTEXT-CANARY-9f3a"}' | jq

# B catches it and fetches the body — proving the server holds it in memory
CAUGHT=$(curl -s -X POST localhost:8787/catch -H "authorization: Bearer $TOKEN_B" -d '{}')
echo "$CAUGHT" | jq
LETTER=$(echo "$CAUGHT" | jq -r .letterId)
curl -s "localhost:8787/letter/$LETTER" -H "authorization: Bearer $TOKEN_B" | jq
# → body: "PLAINTEXT-CANARY-9f3a"

# A throws letter #2 and leaves it floating to observe tsunami behavior on restart
curl -s -X POST localhost:8787/throw \
  -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d '{"body":"FLOATING-CANARY-4c2e"}' | jq
```

### Step 3: Inspect what was written to disk

```bash
grep -a -c "CANARY" ./data/bottle.sqlite*    # 0 matches across DB and WAL files
node --experimental-strip-types server/storage-cli.ts backup \
  --from ./data/bottle.sqlite --to ./data/verify-backup.json
jq '.letters[] | {id, state, body, topic, stationery}' ./data/verify-backup.json
# body is always "", topic and stationery are null (never persisted)
```

The test suite also covers reply bodies, custom SVGs, note deletion, and WAL truncation; a single canary test is a quick sanity check, not a substitute for auditing the full boundary.

### Step 4: Restart and watch the tsunami & holding protection

```bash
# Stop with Ctrl-C, then run pnpm server again
# 1) B requests the caught letter again -> 410 gone (body was never on disk,
#    while the active hold remains so B can still reply from a local copy)
curl -s -i "localhost:8787/letter/$LETTER" -H "authorization: Bearer $TOKEN_B"

# 2) Inspect the filtered backup
node --experimental-strip-types server/storage-cli.ts backup \
  --from ./data/bottle.sqlite --to ./data/verify-backup.json
jq '[.letters[] | {id, state, archivedReason, tsunamiAt}]' ./data/verify-backup.json
# Letter #2 (was floating): state is "archived", archivedReason is "tsunami"
# Letter #1 (was caught within window): stays "caught" with tsunamiAt set, body gone
```

---

## What Is Actually on Disk

| Persisted (bodyless metadata only) | Never persisted |
|---|---|
| `sha256(token)`, `sha256(clientId)` | Letter bodies (omitted in SQLite; `""` in filtered backups) |
| Random pseudonym (e.g. `海盐大福#4821`) | Reply bodies |
| Per-identity daily send/catch/reply/mail counters, dates, same-day dismiss list | Letter titles (`topic`) & rough language tags (`lang`) |
| Letter states, timestamps, delivery/throw counts, verified drift duration & encounter flags | Stationery, built-in doodle IDs, custom SVGs (`stationery`) |
| Active holding & reply-draft protection metadata (`replyDraftKey` / `replyDraftDueAt`) | Reply draft text |
| Ed25519 issuer public key & lineage (`originalKey` / `originalRoot` / `originalWriter`) | Original receipt signatures, plaintext digests, or raw client operations |
| Author-side private isolation flag (`privateReply`) & ordinary reply landing flag (`landed`, not a read receipt) | Reader open times, device lists, or read tracking |
| Seed delivery pairs & tsunami event log | IP addresses (in-memory rate limiting only) |
| Temporary `/note` relay (deleted on ACK, 7-day TTL, stripped from long-term backups) | Emails, phone numbers, accounts, device IDs, filenames, window titles |

**The other half to state clearly**: `sha256(clientId)` is a stable per-installation identifier attached to letters. A long-running server can therefore build a social graph of *"which anonymous ID wrote how many letters and caught whose letters"*—it does not know who that person is, nor what the letters said.

---

## Where This Lives in Code

| Location | Responsibility |
|---|---|
| `server/records.ts` · `diskRow()` & `server/database.ts` · `Db.save()` | Explicit field allowlists form the shared privacy boundary for SQLite and backups, stripping `body`, `topic`, `stationery`, and `lang` before persistence |
| `server/sqlite.ts` · `SQLiteStore` | Single-writer lock (`.writer.lock`), fail-closed startup on corrupt/unsupported DBs, `PRAGMA secure_delete=ON`, and `PRAGMA wal_checkpoint(TRUNCATE)` after note deletion |
| `server/database.ts` · `Db.open()` / `Db.readRaw()` | Archives `floating` letters as `tsunami` on startup while preserving valid `caught` holds via `stillHeld()`; read-only `Db.readRaw()` powers stats/backups without triggering a tsunami |
| `server/original.ts` · `OriginalReceipts` | Process-ephemeral Ed25519 keypair whose private key is discarded on exit; disk holds issuer public keys and lineage only |
| `server/app.ts` · `handleHealth()` | Unauthenticated probe reports zero business counts and only the seed folder basename |
| `server/main.ts` | Logs status lines and error categories without bodies; static landing pages ignore tokens and never query user letter contents |

---

## How a Letter Leaves the Sea

There should never be an uncatchable "zombie bottle" on the sea. Every archived letter records its `archivedReason`:

| Reason | Meaning |
|---|---|
| `sunk` | Thrown back to sea too many times (default 8) until the bottle cracked |
| `tsunami` | Still `floating` during a server restart (or lost hold after body vanished) |
| `empty` | Residual record whose body was already missing, swept out of the pool |
| `kept` | Seed or dead letter explicitly archived into keepsakes |

Key 1.1.0 lifecycle rules:

- **Restart hold retention**: `floating` letters become `tsunami` immediately on restart (and newly sent unanswered ones qualify for free exact repost with the client's Ed25519 receipt), while `caught` letters still inside their holding window (default 24h for new catches) or reply-draft protection window stay held (`offshore`) so the holder can still reply from a local copy. Returning an unread offshore hold on the same day refunds 1 catch credit without adding a crack.
- **Bounded reply-draft protection**: Scheduled sends get up to 24h of offline retry grace after their 2-hour target time; expired or cancelled reservations release promptly on any request or health probe.
- **No same-day boomerang**: Dismissing a bottle prevents catching that exact same letter again on the same day.
- **Zero-quota dismiss is not rejection**: Returning a letter because your daily reply quota is exhausted returns `counted: false` and does not consume bottle durability.

### Notifying Clients of State Changes

`POST /sync` (and legacy `GET /quota`) reports lifecycle transitions cleanly:

```jsonc
{
  "deadLetters": [{ "id": "l_abc", "why": "tsunami" }],  // why: tsunami | sunk | empty
  "heldByOthers": ["l_def"],                             // my letters currently held (IDs only, no pseudonym)
  "holding": [{ "letterId": "l_ghi", "offshore": true }],// active holds & offshore state for this reader
  "heldEnded": [{ "id": "l_jkl", "outcome": "expired" }] // former-holder-only hold outcome
}
```

**Authors receive IDs only, never pseudonyms**: an author may know their letter was picked up, never who picked it up.

---

## HTTP API

Every route except `/register`, `/sea`, `/health`, `/stats.json`, `/favicon.ico`, and landing pages requires `authorization: Bearer <token>`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/register` | `{ hash }` → `{ token, pseudonym }`. Re-registering the same hash issues a new token for the same identity |
| POST | `/sync` | **Aggregate sync**: returns quota, announcement, maintenance tide, active holds, replies (optional `syncVersion: 1` landing ACK & private-reply isolation), notes, system mail, and original receipt lookup |
| POST | `/throw` | `{ body, topic?, stationery? }` → cast an ordinary bottle; charges 1 send credit |
| POST | `/throw/parent` | `{ parent_v: 1, body, topic?, stationery? }` → cast a personal letter into the same pool with equal weight, no public marker, and author-side private reply isolation |
| POST | `/catch` | Catch a bottle; returns pseudonym, metadata, and quota only (**no body**) |
| GET | `/letter/{id}` | Fetch body & stationery for the letter currently held (for local storage, outside model context). **Archived or body lost → `410 gone`** |
| POST | `/reply` | `{ letterId, body, stationery? }` → reply to a held letter (daily cap defaults to 3) |
| POST | `/reply/draft` | Register/cancel bodyless reply-draft protection metadata |
| POST | `/dismiss` | `{ letterId }` → return a bottle to sea (`counted: false` if reply quota is exhausted; unread same-day offshore return refunds 1 catch) |
| POST | `/read` | Mark held letter as read into local mailbox without returning it to sea |
| POST | `/keep` | Archive a seed or expired letter into keepsakes |
| POST | `/repost` | Repost a dead letter with deterministic successor ID derived from the old ID; failures never charge quota |
| POST | `/repost/confirmed` | Repost after user confirms free vs. charged terms; verifies Ed25519 original receipt and rejects if terms changed |
| POST | `/note` | Attach one short follow-up note (`≤ 40` weighted units) to a letter of yours that has been replied to; one note max, no further reply |
| GET | `/notes` | Fetch notes addressed to you; body is deleted and WAL truncated once acknowledged |
| POST | `/note/ack` | Idempotent note acknowledgement (requires storage cleanup completion before confirming) |
| GET | `/mailbox` | Compatibility endpoint for replies to your letters |
| GET | `/quota` | Compatibility endpoint for quota, capabilities, tsunami log, announcement, maintenance, and `deadLetters` / `heldByOthers` |
| POST | `/mail/take` | Claim one Seaside Post system letter (does not consume catch quota) |
| GET | `/sea` | World-only sea state: tide, moon phase, wind, visibility, water temp, sunrise/sunset, tsunami count |
| GET | `/health` | Ops probe: `startedAt`, `uptime`, seed generation & errors (**never reports business counts**) |
| GET | `/stats.json` | Public dashboard JSON containing world-blinded figures only |
| GET | `/` · `/index.html` | Static Chinese/English overview (`?lang=zh\|en` or `Accept-Language`); zero JS, no auth, no user DB reads |

---

## Operational Metrics: World-Blinded Public Numbers

Operators need exact DAU, retention, and volume numbers without publishing raw user counts publicly. This server keeps the two outputs strictly separate:

| Artifact | Contents | Audience |
|---|---|---|
| `data/stats.jsonl` | One exact daily JSON line: registrations, DAU, sends, catches, replies, reply rate, seed claims, tsunami losses… | Operator only |
| `server/public/stats.json` | Additive-blinded world numbers served at `GET /stats.json` | Public |

Public figures add in-universe baseline counts from `almanac/ledger.json` (synced alongside seeds, read-only hot-reloaded, never served publicly):

```
Residents         = real registered users + named world characters
Bottles afloat    = real floating + resident letters × tide swing
Total letters     = real cumulative throws + resident letters
```

- Ratio metrics (reply rate, retention) cannot be safely additive-blinded and are never placed in the public file.
- `/health` never reports pool or seed totals so those offsets cannot be subtracted back out.
- For self-hosted instances, omit `almanac/ledger.json` (or leave all offsets at `0`) to publish exact numbers.

---

## Hot-Reloadable Parameters (Because Restarts Cause Tsunamis)

`<data-dir>/tuning.json` (**5-second mtime cache, zero restart**; precedence: `tuning.json` → environment variables → defaults; missing or malformed files keep the last valid snapshot):

```json
{
  "seedsPerDay": 2,
  "seedsGlobalOnce": true,
  "seedsEnabled": true,
  "sendBase": 2,
  "sendCap": 5,
  "catchBase": 2,
  "catchCap": 10,
  "poolDivisor": 5,
  "replyCap": 3,
  "maxThrows": 8,
  "replyWindowHours": 24,
  "ipLimit": 5,
  "ipWindowMin": 60
}
```

| Group | Keys | Notes |
|---|---|---|
| Seed mail | `seedsPerDay`, `seedsGlobalOnce`, `seedsEnabled`, `seedMailMinIntervalMinutes`, `seedSlotsMin`, `seedSlotsMax`, `seedDailyChance` | Daily cap, global-once vs. per-user dedupe, random daily slots, and daily delivery chance |
| Quotas & windows | `sendBase`, `sendCap`, `catchBase`, `catchCap`, `poolDivisor`, `replyCap`, `maxThrows`, `replyWindowHours` (default `24`), `ipLimit`, `ipWindowMin` | Live tuning for quotas, bottle durability, holding window for **newly caught** letters, and per-IP rate limits (with `BOTTLE_*` env fallbacks) |
| Planned maintenance | `maintenance` (`{ id, startsAt, endsAt, status }`) | Enters `forecast` 24h before `startsAt` and `ebb` 15m before (`blockThrow: true` blocks new throws while allowing catches & replies); `status`: `planned` / `completed` / `cancelled` |
| Tide-out & notices | `tideOut` (requires `until`), `announcement` (requires `showUntil`), `campaignLink` / `campaignText` | Manual low tide, one-time notices, and landing banner; all support `i18n` / `campaignTextI18n` maps and expire automatically |

---

## Self-Hosting

Full production setup (systemd units, Caddy reverse proxy & real-IP forwarding, hot-reload tuning, planned maintenance, scheduled backups/restores, tsunami logging, and daily stats snapshots) is documented in [`deploy/README.md`](deploy/README.md).

Fastest local start:

```bash
node --experimental-strip-types server/main.ts
# or
PORT=8787 HOST=127.0.0.1 BOTTLE_DATA=./data/bottle.sqlite pnpm server
```

Production deployments require an up-to-date Node 22.13+ runtime (with patched SQLite) behind a TLS reverse proxy such as Caddy.

---

## Tests & Release Self-Check

All HTTP client fixtures live inside `tests/fixtures/`, so this repository tests completely standalone without cloning the client repo:

```bash
pnpm test                                       # 22 test files, 317 tests
pnpm typecheck                                  # strict TypeScript check
node scripts/package-release.mjs --check-only   # deployment source allowlist check
```

The suite covers SQLite incremental transactions and rollbacks, fail-closed startup on corrupt databases, single-writer locks, filtered backups and migration, restart holding protection and tsunami accounting, Ed25519 free exact reposts, personal letters and private reply isolation, weighted text limits, bilingual landing pages, maintenance tides, quotas/dedupe, zero-leak `/health`, blinding isolation, and the invariant that **`Db.readRaw()` used by stats/backups never turns `floating` letters into a tsunami**.

---

## The Ceiling of Trust (Saved for Last Because It's True)

Open source lets you read that *"this code never writes plaintext to disk."* It **cannot** prove that *"a specific public server is running this exact code"*—that gap exists in every hosted project.

There are only three ways across it: reproducible builds with checksums, independent audits, or **running your own server**.

If this matters to you, the third option is the most direct: the client lets you point the server URL at your own instance. You do not have to trust anyone's server, including ours.

---

## License

MIT — see [LICENSE](LICENSE).

The letters cast into the sea do not belong to this repository or to anyone else—they were only ever meant to exist for a little while.
