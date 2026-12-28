# JSON API (`/api/v1`)

KoalaData exposes a JSON API for personal agents and scripts. Requests authenticate
exclusively with a personal API key sent as `Authorization: Bearer <key>`; session
cookies are never read. A key acts as its owner with the owner's full web
permissions.

## Creating and revoking keys

Signed-in users manage keys under **Account → API Keys** (`/app/account/tokens`).

- Format: `kda_` followed by 32 random bytes in unpadded base64url (47 characters).
- The plaintext key is shown exactly once at creation. Only its SHA-256 hash and a
  12-character display prefix are stored.
- Optional expiry: 30, 90, or 365 days (default) or never.
- Up to 20 non-revoked keys per account.
- Revocation takes effect immediately. Audit events `api_token_created` and
  `api_token_revoked` record only the key name and expiry.
- Changing the account password revokes web sessions but not API keys; revoke keys
  explicitly under Account → API Keys.
- Import validation problems (bad mapping, unusable CSV rows, quota) answer
  `400 invalid_request` with the reason; database or file-system failures answer a
  generic `500 internal` and stay in the server log.

## Conventions

- Base URL: `https://<your-instance>/api/v1`
- Headers: `Authorization: Bearer <key>`; responses use `Cache-Control: no-store`.
- Timestamps are ISO 8601 UTC strings; metric dates are `YYYY-MM-DD`.
- Errors use one envelope: `{"error": {"code": "...", "message": "..."}}` with codes
  `unauthorized`, `forbidden`, `not_found`, `method_not_allowed`, `invalid_request`,
  `conflict`, `payload_too_large`, `rate_limited`, and `internal`. Unknown paths
  answer `404` and unsupported methods on a known path answer `405`, both as this
  JSON envelope.
- `401` responses carry `WWW-Authenticate: Bearer`. Missing, malformed, unknown,
  revoked, expired keys, and keys of non-active users all produce the same generic
  `401`.
- Rate limits: 120 requests per minute per key and 10 failed authentications per
  minute per client IP; `429` responses carry `Retry-After: 60`. `last_used_at` is
  written at most once per hour per key.
- Authorization mirrors the web app: project owners, editors, and admins can import;
  only owners and admins can roll back; non-members receive `404` for private or
  hidden projects and `403` for actions their role does not allow.

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/me` | Key owner, key metadata, server time |
| `GET` | `/projects` | Projects the owner can access, with role |
| `POST` | `/projects` | Create a project owned by the key owner |
| `GET` | `/projects/{projectId}` | Project, data sources, metrics with observation coverage |
| `GET` | `/projects/{projectId}/observations?metric=` | Effective time series of one metric (`from`, `to` optional) |
| `GET` | `/projects/{projectId}/imports` | Import history, newest first (`limit`, `cursor`) |
| `GET` | `/projects/{projectId}/imports/{batchId}` | One import batch with its mapping config |
| `POST` | `/projects/{projectId}/imports?source=&filename=` | Upload a CSV as the raw request body |
| `POST` | `/projects/{projectId}/drafts/{draftId}/confirm` | Confirm a draft with a JSON column mapping |
| `DELETE` | `/projects/{projectId}/drafts/{draftId}` | Discard a pending draft |
| `POST` | `/projects/{projectId}/imports/{batchId}/rollback` | Revert a completed import (owner/admin) |
| `GET` | `/projects/{projectId}/events` | Dated project events; drafts only for members |

### `GET /me`

```bash
curl -H "Authorization: Bearer $KOALADATA_KEY" https://data.example.com/api/v1/me
```

```json
{
  "user": { "id": "…", "username": "shik3i", "role": "user", "status": "active" },
  "token": { "id": "…", "name": "Hermes agent", "prefix": "kda_ab12CD34" },
  "server_time": "2026-12-28T09:00:00.000Z"
}
```

### `GET /projects` and `GET /projects/{projectId}`

`/projects` returns `{ "projects": [...] }` with `id`, `slug`, `name`, `category`,
`visibility`, `moderation_status`, `role`, and timestamps.

`/projects/{projectId}` adds `short_description`, `full_description`, URLs, pricing,
open-source and verification flags plus:

- `sources`: `id`, `name`, `source_type` (`chrome_web_store`, `firefox_amo`,
  `edge_add_ons`, `generic_csv`), `external_url`, `granularity`
- `metrics`: `id`, `source_id`, `metric_type`, `name`, `unit`, `aggregation`,
  `is_cumulative`, `participates_in_leaderboard`, `first_date`, `last_date`,
  `observation_count` (coverage over completed, non-reverted imports)

### `POST /projects`

Creates a project owned by the key owner. The body is JSON (max 64 KB) with
snake_case keys; validation, the per-owner project limit, slug handling, the
initial Chrome Web Store source, and the `create_project` audit event match the
web form at `/app/projects/new`.

| Field | Required | Notes |
| --- | --- | --- |
| `name` | yes | 3–100 characters; slug is derived from it |
| `short_description` | yes | 5–200 characters |
| `full_description` | no | up to 2000 characters |
| `category` | yes | `productivity`, `entertainment`, `developer-tools`, `accessibility`, `privacy`, `social`, `shopping`, `education`, `other` |
| `pricing_model` | yes | `free`, `freemium`, `paid` |
| `visibility` | yes | `public`, `unlisted`, `private` |
| `is_open_source` | no | boolean, default `false`; requires `repository_url` |
| `repository_url` | no | HTTPS URL |
| `website_url` | no | HTTPS URL |
| `store_url` | no | Chrome Web Store detail URL; creates the `chrome_web_store` source |

Returns `201` with `{ "project": { … } }` (same shape as `/projects/{projectId}`
minus `sources`/`metrics`). New projects start with `moderation_status: "hidden"`
and are listed publicly only after an admin approves them. A reached project
limit answers `409 conflict`.

```bash
curl -s -X POST -H "Authorization: Bearer $KOALADATA_API_KEY" \
  -H "Content-Type: application/json" -d '{
    "name": "KoalaShot",
    "short_description": "Privacy-first full-page screenshots",
    "category": "productivity", "pricing_model": "free", "visibility": "public",
    "is_open_source": true, "repository_url": "https://github.com/Shik3i/KoalaShot"
  }' "$BASE/projects"
```

### `GET /projects/{projectId}/observations`

Required query parameter `metric` (a metric id from the project detail). Optional
`from` and `to` are inclusive `YYYY-MM-DD` bounds. Observations are the effective,
conflict-resolved values (latest completed import wins per date and dimensions).

```json
{
  "metric": { "id": "…", "metric_type": "installs", "name": "Installs", "…": "…" },
  "from": "2026-01-01",
  "to": null,
  "observations": [{ "date": "2026-01-01", "value": 12, "dimensions": {} }]
}
```

### `GET /projects/{projectId}/imports`

Newest first. `limit` defaults to 50 (maximum 200); pass the returned `next_cursor`
as `cursor` to page backwards.

```json
{
  "imports": [
    {
      "id": "…", "project_id": "…", "source_id": "…", "filename": "installations.csv",
      "status": "completed", "row_count": 365, "warning_count": 0, "error_count": 0,
      "duplicate_count": 0, "overlap_count": 12, "start_date": "2026-01-01",
      "end_date": "2026-12-31", "detected_importer": "chrome_auto",
      "error_message": null, "created_at": "…", "completed_at": "…", "reverted_at": null
    }
  ],
  "has_more": false,
  "next_cursor": null
}
```

`error_message` is only included for project owners, editors, and admins; other
viewers of a public project see the batch status without failure diagnostics.

### `POST /projects/{projectId}/imports`

Uploads one CSV file for a data source of the project.

- `source` (required): data source id from the project detail.
- `filename` (optional, default `upload.csv`): original file name; used for
  duplicate detection messages and store-export auto-detection.
- Body: the raw CSV bytes with `Content-Type: text/csv` (`application/octet-stream`
  works too). Do **not** send `multipart/form-data`, `application/x-www-form-urlencoded`,
  or `text/plain`: SvelteKit's cross-site form protection rejects those with a plain
  `403` before the API sees them.
- The uploader's CSV size, row-count, and storage limits apply.

Three outcomes:

| Status | Body | Meaning |
| --- | --- | --- |
| `201` | `{"status":"imported","batch_id":"…","row_count":365,"duplicate_count":0,"overlap_count":12,"warning_count":0,"detected_importer":"chrome_auto"}` | Recognized Chrome Web Store / Firefox AMO export was imported immediately |
| `201` | `{"status":"needs_mapping","draft_id":"…","row_count":365,"headers":["Date","Users"],"expires_at":"…","confirm":"/api/v1/projects/…/drafts/…/confirm"}` | Generic CSV staged as a draft; confirm it with a mapping |
| `200` | `{"status":"duplicate"}` | An identical completed import (same source, same SHA-256 checksum) already exists |

Drafts expire after one hour and belong to the user who uploaded them.

### `POST /projects/{projectId}/drafts/{draftId}/confirm`

Confirms a draft with an explicit column mapping. `metric_type`, `unit`,
`aggregation`, `name`, and `is_cumulative` default to `custom`, `count`, `sum`, the
column name, and `false`.

```bash
curl -X POST -H "Authorization: Bearer $KOALADATA_KEY" -H "Content-Type: application/json" \
  -d '{
    "date_column": "Date",
    "date_format": "YYYY-MM-DD",
    "metrics": [
      { "column": "Users", "metric_type": "active_users", "name": "Active Users", "aggregation": "latest" }
    ]
  }' \
  https://data.example.com/api/v1/projects/$PROJECT/drafts/$DRAFT/confirm
```

- `date_format`: `YYYY-MM-DD` (default), `DD.MM.YYYY`, `MM/DD/YYYY`, `DD/MM/YYYY`
- `metric_type`: `active_users`, `installs`, `uninstalls`, `net_growth`,
  `store_impressions`, `store_page_views`, `downloads`, `custom`
- `aggregation`: `latest`, `sum`, `average`, `minimum`, `maximum`
- `dimensions`: optional object of up to 20 string key/value pairs (e.g.
  `{"version": "1.4.2"}`), stored alphabetically sorted

Response: `201` with `{"status":"imported","batch_id":"…","row_count":365,"duplicate_count":0,"overlap_count":0,"warning_count":0}`.
Invalid mappings return `400 invalid_request`; unknown, expired, or foreign drafts
return `404 not_found`.

### `DELETE /projects/{projectId}/drafts/{draftId}`

Discards a pending draft and its temporary file. Returns
`{"status":"discarded","draft_id":"…"}` or `404`.

### `POST /projects/{projectId}/imports/{batchId}/rollback`

Reverts a completed import: marks the batch `reverted`, deletes its observations,
removes the stored raw CSV, and refreshes public stats. Owner/admin only. Failed or
already reverted batches answer `404`.

```json
{ "status": "reverted", "batch_id": "…", "raw_file_deleted": true }
```

### `GET /projects/{projectId}/events`

Returns `{ "events": [...] }` ordered by date: `id`, `date`, `title`, `description`,
`category`, `icon`, `is_published`, timestamps. Owners, editors, and admins see
drafts; other viewers of public projects only see published events.

## Agent workflow example

```bash
BASE=https://data.example.com
KEY="kda_…"   # from /app/account/tokens

# 1. Find the project and a CSV-generic source
curl -s -H "Authorization: Bearer $KEY" "$BASE/api/v1/projects"
curl -s -H "Authorization: Bearer $KEY" "$BASE/api/v1/projects/$PROJECT"   # → sources[], metrics[]

# 2. Upload the export as the raw request body
curl -s -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: text/csv" \
  --data-binary @export.csv \
  "$BASE/api/v1/projects/$PROJECT/imports?source=$SOURCE&filename=export.csv"

# 3. If the response says "needs_mapping", confirm with a mapping (see above)

# 4. Verify history, coverage, and the imported series
curl -s -H "Authorization: Bearer $KEY" "$BASE/api/v1/projects/$PROJECT/imports?limit=5"
curl -s -H "Authorization: Bearer $KEY" "$BASE/api/v1/projects/$PROJECT"
curl -s -H "Authorization: Bearer $KEY" "$BASE/api/v1/projects/$PROJECT/observations?metric=$METRIC"
```
