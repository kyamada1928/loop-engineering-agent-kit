# M-14 Telegram GitHub Writeback Implementation Plan

Goal: safely write Telegram human replies back to the correlated GitHub Issue comment without approval semantics.

Plan:
1. Add failing targeted tests for pending interaction creation, inbound response validation, GitHub comment wrapper/marker, idempotency, and approval boundary.
2. Add a response interaction module under `scripts/telegram-response/` for state pathing, schema validation, response normalization, marker generation, comment body building, and bridge orchestration.
3. Extend M-13 delivery to create a pending response interaction for reply-capable delivered notifications while keeping delivery dedupe behavior.
4. Add a narrow CLI entrypoint that accepts only trusted reply metadata and bounded text, never arbitrary repo/issue/path/gh args.
5. Update docs and package metadata, run targeted tests, live PoC if transport metadata permits, then `npm run verify`, commit, push, PR.
