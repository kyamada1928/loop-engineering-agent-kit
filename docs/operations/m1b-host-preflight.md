# M1-B Host Preflight

Run this capability only from a native, unsandboxed Mac session on the target host. A restricted Codex/sandbox probe is diagnostic only; it must not be substituted for the signed host receipt.

```sh
node scripts/host-preflight/m1b-host-preflight.mjs
node scripts/host-preflight/m1b-host-preflight.mjs --verify /absolute/path/to/receipt.json
```

The default run records a machine-local HMAC-signed receipt under:

```text
~/.local/state/koki-agent-kit/host-preflight/receipts/
```

The receipt contains check outcomes, source command names/statuses, script hashes, repository ID/default branch, and runtime PID bindings. It does not store command stdout, credentials, or tokens. The signing key and receipt directories are created with mode `0600` and `0700` respectively. A receipt is valid for five minutes and only on the host that generated it.

If sandbox-side observation is unavailable, set only the diagnostic field when invoking the host capability:

```sh
SANDBOX_OBSERVATION=SANDBOX_OBSERVATION_UNAVAILABLE node scripts/host-preflight/m1b-host-preflight.mjs
```

The host checks remain authoritative; this diagnostic does not change their result.

For a maintenance-window receipt, first capture and verify the fresh running-state receipt. After stopping the Product supervisor and OpenClaw gateway, pass that receipt to the same host capability:

```sh
node scripts/host-preflight/m1b-host-preflight.mjs --after-quiesce /absolute/path/to/running-receipt.json
```

The post-quiescence run accepts only a fresh prior receipt proving authenticated OpenClaw RPC while running, then independently requires launchd, listener, and prior-PID evidence that both services are stopped. On macOS, a successful `launchctl list` may omit booted-out jobs entirely, and `ps -p <missing-pid>` returns exit status 1 with empty output; these are accepted as stopped evidence only alongside the successful launchctl query, absent listener, and bound pre-stop PIDs. A failed or stale receipt is not a readiness pass. Do not reuse receipts across maintenance windows or code revisions.

Terminal reconciliation considers both PR closing references and same-repository Issue timeline cross-references. A timeline reference is accepted only for the exact PR and when GitHub recorded it no later than the PR merge; this preserves explicit `Related to #N` links without treating unrelated or post-merge references as terminal evidence.
