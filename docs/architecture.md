# KoalaData System Architecture

This document describes the design, database constraints, authentication sessions, conflict-resolution queries, and folder structures of the KoalaData MVP platform.

## 1. Core Tech Stack
- **Web Framework**: SvelteKit and Svelte 5 (utilizing runes for state management).
- **Styling**: Vanilla CSS with cohesive green/neutral design variables.
- **ORM & Database**: Drizzle ORM managing a local SQLite database (driven by the synchronous `better-sqlite3` driver).
- **Cryptography & Security**: `hash-wasm` providing Argon2id password hashes dynamically during runtime, session hashing with SHA-256, and SQLite-backed atomic token-bucket rate limits shared by all application processes.
- **Charts**: ECharts rendering client-side responsive SVG line graphs.

## 2. Database Design & Integrity
SQLite is configured on start to run in **Write-Ahead Logging (WAL) Mode** and enforces foreign key constraints (`PRAGMA foreign_keys = ON`).

### Key Constraints & Triggers
- **Username Uniqueness**: Username uniqueness is checked and case-normalized. Only alphanumeric usernames are allowed, checked in application services to accommodate SQLite's lack of native regular expression constraints.
- **Session Revokes**: Sessions are invalidated by hashing cookies (using SHA-256) and deleting matching tokens from the database. A banned or deleted user automatically has all sessions flushed via cascades.
- **Final Active Admin Protection**: Demoting, banning, or deleting an administrator uses an immediate SQLite transaction so concurrent operations cannot remove the final active administrator.
- **Single-Source Ownership**: Project ownership is tracked by a single field `projects.owner_id`. Editors are managed in the `project_members` table.
- **Soft Deletion**: Projects and Users are soft-deleted by writing a `deleted_at` timestamp. Soft-deleted projects cannot be read by visitors. Banned projects throw a 404.

## 3. CSV Import & Processing State Machine
- **Upload Sequencing**: Files must be written to their final path at `/data/uploads/[uuid].csv` prior to starting database inserts. If the transaction rollback is triggered, the newly moved CSV is deleted as a compensating action.
- **Import Drafts**: CSV uploads are staged in `import_drafts` with a 1-hour expiration. Staged files are placed in `/data/uploads/drafts/[uuid].tmp` and removed if expired or aborted.
- **Observations Storage**: Observation dates are parsed and formatted as `YYYY-MM-DD` strings.
- **Deterministic CTE Resolution**: Overlapping or conflicting date observations are resolved dynamically by querying observations ranked by `completed_at DESC, id DESC` within a single source and metric ID partition.

## 4. Leaderboard & Growth Rules
- **Staleness cutoff**: A project must have observations imported in the last 14 days to be ranked on the leaderboard.
- **Growth delta**: Weekly installed-user growth is calculated over a 30-day delta.
- **Baseline restriction**: To participate in percentage-growth rankings, the starting baseline user count must be at least 25 to prevent low-user extensions from distorting rankings.

## 5. Personal API Keys and `/api/v1`
- **Key format**: `kda_` + 32 random bytes (unpadded base64url). Only the SHA-256 hex hash and a 12-character display prefix are stored in `api_tokens`; the plaintext is returned exactly once by the create action and never logged, flashed, or redirected.
- **Auth isolation**: `/api/v1` is handled in `hooks.server.ts` before the web session chain. It never reads cookies, skips CSRF and login rate limits, authenticates only `Authorization: Bearer <key>`, and resolves the key owner fresh from the database per request. A missing, malformed, unknown, revoked, expired, or inactive-owner key yields one generic `401` with `WWW-Authenticate: Bearer`.
- **Limits**: 120 requests/minute per key and 10 failed authentications/minute per client IP through the existing SQLite token bucket (`rate_limit_records`); `last_used_at` is written at most once per hour per key. Unknown API paths answer with the JSON `404` envelope and method mismatches on known paths with a JSON `405`.
- **Authorization**: a key carries its owner's full web permissions. Project reads reuse `assertProjectAccess` (private/hidden projects are `404` for non-members; members without the required role get `403`). Imports require editor rights; rollback requires owner/admin and only accepts `completed` batches. Drafts belong to their uploader. Import failure diagnostics (`error_message`) are shown to members only. Pipeline validation failures surface as `400` (typed `ImportValidationError`), database/file faults as a generic `500`.
- **Shared import services**: `src/lib/server/imports.ts` holds the upload, draft confirmation, discard, and rollback operations used by both the web upload action and the API, so checksum duplicate skipping, auto-detection, audit events, and rollback semantics are identical.
- **Endpoints**: `GET /me`, `/projects`, `/projects/{projectId}`, `/projects/{projectId}/observations`, `/projects/{projectId}/events`, `/projects/{projectId}/imports`, `/projects/{projectId}/imports/{batchId}`, `POST /projects/{projectId}/imports` (raw `text/csv` body; form posts are rejected by SvelteKit's CSRF guard), `POST /projects/{projectId}/drafts/{draftId}/confirm`, `DELETE /projects/{projectId}/drafts/{draftId}`, `POST /projects/{projectId}/imports/{batchId}/rollback`. See `docs/api.md`.

## 6. Directory Mapping
- `/data/` - Database and uploads persistence volume mount.
- `/data/project-assets/` - Uploaded project logo images (JPEG, PNG, WebP verified via magic bytes).
- `/data/uploads/` - Confirmed CSV upload files.
- `/data/uploads/drafts/` - Temporary CSV upload drafts.
- `/backups/` - Destination for operator-triggered consistent SQLite backups. Schedule `node scripts/backup.cjs` externally when automatic backups are required.
