# M-15 Telegram Actions Implementation Plan

Goal: add safe Telegram inline action cards, one-tap approval, decline, stop, answer capture, dispatch requests, tests, runtime PoC docs.

Architecture: extend notification delivery with action-card metadata and opaque action interactions under state root. Add callback handler modules for GitHub canonical label transitions and durable dispatch/cancel/session state; update OpenClaw plugin to route callbacks and answer-mode messages before normal agent dispatch.

Constraints: no subagents; TDD first; no force/rebase/reset/clean; npm run verify once at end; no auto merge; no arbitrary shell; Telegram is UI, GitHub is canonical.

Tasks:
- [ ] Add failing M-15 targeted tests for cards, approval, decline, stop, answer mode, callback safety, dedupe, regressions.
- [ ] Implement action-card builder and opaque token state.
- [ ] Implement callback bridge with approval/decline/stop/answer session operations.
- [ ] Integrate OpenClaw plugin callback and answer-message capture.
- [ ] Add cancellation checkpoints to write pipeline.
- [ ] Update docs/WBS and runtime installer metadata.
- [ ] Run targeted tests, install runtime, live PoC, npm run verify, commit, push, PR.

