# Media Library API

The media library exposes canonical content-addressed media rows with append-only provenance, favorites, usage checks, audited deletion, and streaming byte-range delivery.

## Data Model

- `media` (`packages/db/src/schema/memories-and-system.ts`): canonical row per stored media item, deduplicated by `sha256` with bytes stored at `<dataDir>/blobs/<sha256>`. Adds `favorite` (`0`/`1`) and indexes on `(created_at, id)`, `(kind, created_at, id)`, `(favorite, created_at, id)`, and `sha256`.
- `media_origins` (`packages/db/src/schema/memories-and-system.ts`): append-only provenance rows referencing `media.id` with `ON DELETE CASCADE`. Records `origin` (`generated`, `received`, `uploaded`, `device_screenshot`, `avatar`, `outbound_file`), `conversation_id`, `message_id`, `run_id`, `prompt`, `model`, `provider`, `parameters_json`, and `created_at`.

Re-storing identical bytes keeps the single `media` row and blob while appending each newly supplied origin row. Sensitive keys (tokens, API keys, passwords, signatures, signed/source URLs) and URLs with query strings are stripped from `parameters_json` before persistence.

## Legacy Rows

Migration `0036_elite_arachne.sql` sets `favorite = 0` on existing rows and does not backfill `media_origins`. For pre-migration rows, provenance (`origin`, `conversationId`, `prompt`, `model`, `provider`, `parameters`) remains unknown (`origins: []`, `originCount: 0`, `latestOrigin: null`). The existing `media.source` column is preserved as-is, even where historical `source = "generated"` covered avatars or outbound files.

## Retention and Deletion

- Favorites (`favorite = 1`) never expire. Both `MediaService.listExpired` and the locked `DELETE` predicate in `MediaService.deleteExpired` exclude `favorite = 1`, while leaving `expires_at` untouched so un-favoriting restores normal retention.
- `media_origins` is listed in `HISTORY_TABLES` in `apps/server/src/services/media-references.ts` so provenance rows never keep unused media alive.
- Automatic expiry always keeps any media referenced by `messages`, stickers, avatars, memories, plugin databases, or other durable domain tables.
- `admin.media.delete` checks `findReferencedMedia` across the domain database and all plugin SQLite databases once per batch. Each blocked item returns `status: "referenced"` with a machine-readable `referenceKind`: `"messages"` when only `messages` rows reference the media, or `"other"` when any other durable table or plugin database references it.
- Passing `allowMessageReferences: true` (default `false`) permits deleting items whose only references are rows in `messages` (the transcript renders its existing missing-media placeholder). Any non-message reference (stickers, avatars, memories, plugin databases, or other domain tables) still blocks deletion.
- Unreferenced rows (or message-only rows when `allowMessageReferences: true`) are removed inside the per-`sha256` lock in `MediaService.deleteUnreferenced`; `media_origins` cascades automatically, and the on-disk blob is unlinked only when no remaining `media` row shares the `sha256`.
- Deletions emit an audit record with action `media.delete`, `allowMessageReferences`, and per-item summary counts (`deleted`, `referenced`, `notFound`, `failed`, `freedBytes`).

## RPC Surface

Mounted under `admin.media` (`packages/contracts/src/media.ts`, `packages/contracts/src/api/contract-admin-media.ts`, `apps/server/src/rpc/media.ts`) with admin session authentication (`adminBase`):

- `list`: keyset pagination on `(createdAt, id)` descending, filtered by `kind`, `origin`, `conversationId`, `model`, `favorite`, and case-insensitive prompt substring `query`. Uses `EXISTS` over `media_origins` so multi-origin rows are never duplicated.
- `facets`: totals (`totalCount`, `totalBytes`, `favoriteCount`), `byKind`, distinct-media `byOrigin`, and top `models`.
- `get`: full item detail, all `originRecords`, `referenced`, and truthful `usages` derived from matching `messages`, domain tables, and plugin databases.
- `setFavorite`: updates `media.favorite` (`audit: true`). Note: American spelling `favorite`/`setFavorite` matches existing repository conventions.
- `delete`: batch delete up to 100 IDs with explicit per-item outcomes (`deleted`, `referenced`, `not_found`, `failed`) and audit logging (`audit: true`).

## HTTP Delivery and Thumbnails

`GET /media/:mediaId` (`apps/server/src/http/media-route.ts`) streams from disk with `Bun.file(...)` instead of reading whole blobs into memory. It keeps existing auth, `safeMediaMime`, `nosniff`, `immutable` cache headers, and `default-src 'none'; sandbox` CSP, and adds single-range byte serving (`Accept-Ranges: bytes`, `206 Partial Content`, `416 Range Not Satisfiable`). Unknown range units and multi-range headers are ignored and served as `200 OK`.

**Thumbnails omitted:** no image-resizing library is installed in `apps/server` or the workspace root (`canvas` is only a dependency of `plugins/sticker-meme` and marked external in the server build). `?w=` thumbnail generation is intentionally omitted until a shared image library is added to the server runtime.
