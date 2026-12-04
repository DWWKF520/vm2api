# Antigravity OAuth and Code Assist without the CRAGGemini kernel

Gemini inference normally runs inside the host service because it drives the `agy` CLI in a bwrap sandbox. That path needs the signed CRAGGemini payload, which needs a `CRAGR1` voucher. This document records the second path added here: an OAuth account is authorized over plain PKCE and its turns are served straight from Code Assist, with no kernel, no `agy`, and no voucher.

It also records every failure encountered while bringing that path up on a real host, because most of them were invisible from the client: the control plane rewrites internal 503s to a generic 429, so a broken request looked identical to upstream overload.

## Two independent credential kinds

| | OAuth via Code Assist | API key via Gemini API |
|---|---|---|
| Upstream | `cloudcode-pa.googleapis.com/v1internal:` | `generativelanguage.googleapis.com/v1beta` |
| Auth header | `Authorization: Bearer <token>` | `x-goog-api-key: <key>` |
| Billed against | the account's Google plan | per-token, or the free tier |
| Requires a kernel | no | no |
| Requires `agy` | no | no |

Both are served from the Node process (`src/lib/gemini/code-assist.mjs`), so they use the same `makeProxyFetch` → `createProxyAgent` path as Claude and Codex. The host service still owns the OAuth credential because it lives in a root-only profile; the control plane asks for it per turn over the control socket and never persists it.

The native path is unchanged: when a payload *is* installed, turns go to `agy` as before.

## Wire format

The envelope and the field set were taken from the official Antigravity client (the `agy` binary itself, and cross-checked against the open-source relay implementations the repo already aligns with: Antigravity Manager, CLIProxyAPI, sub2api).

```json
{
  "project": "<project id, e.g. aicode-consumers>",
  "requestId": "agent/<conversation>/<unixMs>/<trajectory>/<step>",
  "request": { "contents": [...], "generationConfig": {...} },
  "model": "<upstream model>",
  "userAgent": "antigravity/hub/2.35.2 linux/amd64",
  "requestType": "agent"   // only when tools are present
}
```

Headers: `Authorization: Bearer`, `User-Agent`, `X-Goog-Api-Client`. **Do not** send `x-goog-user-project` for a consumer account (`aicode-consumers`): a content request carrying it answers 403.

Response frames are SSE, each wrapped in an envelope:

```
data: {"response": {"candidates": [...], "usageMetadata": {...}}, "traceId": "...", "metadata": {}}
```

## OAuth flow

`DirectLogin` (`scripts/gemini-host.py`) speaks the same PKCE request `agy` sends — same client id, same scope order (ending in `openid`), same `https://antigravity.google/oauth-callback` redirect, `access_type=offline`, `prompt=consent`, `S256` — but talks to `oauth2.googleapis.com` directly. It implements exactly the interface `HOST.pending` consumes, so the panel's `authorize`/`complete` operations and the frontend did not change.

The redirect target is not a real page; the browser shows 404 and the operator copies the `code` out of the address bar. `AUTH_TTL` is 900 seconds for that reason.

On a payload-less host there is no `agy` binary to extract the OAuth client from, so the unit supplies it through the documented `KIN_GEMINI_OAUTH_*` environment variables. A normal install extracts it from `agy` automatically and needs nothing.

## Failures found while bringing this up

Each of these was reachable only after fixing the one before it.

### Host side

1. **Cleanup cancelled live sign-ins.** `_cleanup_locked` required the payload whenever *any* pending session existed, and cancelled them all otherwise. `DirectLogin` never needs one. Now only non-`DirectLogin` sessions trigger that check.
2. **A daemon crash from a missing key.** The same block did `self.environments[identifier]`, which raises `KeyError` for an entry that vanished mid-loop; the caller treats any escape as fatal, so the whole host restarted and lost every pending session. Now `.get()`.
3. **TLS verification failed under the dropped UID.** `curl: (60) SSL certificate ... unspecified certificate verification error`, and `--cacert` pointing at a readable bundle did not help. Cause: the account helper runs as a UID with no passwd entry and curl's OpenSSL backend gives up on the trust store when `HOME` is unset. Any `HOME` restores it. Note there are **two** environments to fix — the parent passes one to the subprocess, and `gemini_host_account.py` builds its own for curl.
4. **Post-login finalization destroyed the token.** `DirectLogin` has no agy-created profile directory, but the finalizer wrote the installation id into `…/<attempt>/home` first; the `OSError` became a 503 *after* the code had already been redeemed, so a successful exchange was thrown away. That step now runs only on the agy path.
5. **Payload gate blocked environment creation.** `create` required the payload unconditionally, so no environment could be made on a kernel-less host at all. Now only when a payload is actually installed.
6. **Model list always empty in the panel.** `view()` returned `models` but not `call_models`, and the control plane's collapse and policy filtering read only `call_models`. Added.
7. **Empty payload directory read as a damaged one.** `payload_config` reported `gemini_payload_incomplete` when the directory existed but held no members. An empty directory is "not installed"; only a partial set is damage. Now reports `gemini_payload_source_missing`.

### Control-plane side

8. **agy-private fields were forwarded.** The gateway builds the outbound body for `agy`, which includes `conversation_id` and `system_prompt_mode` — craggemini kernel conventions. Code Assist rejects both: `Unknown name "conversation_id" at 'request': Cannot find field.` They are stripped when wrapping; session continuity comes from `requestId`.
9. **The stream object had the wrong shape.** The stream consumers iterate the response object itself (`for await (const chunk of response)`), which is how a Node `IncomingMessage` behaves. A body obtained through a proxy agent has no `getReader`, so the iteration threw `TypeError` and surfaced as `gemini_host_unavailable` even though Code Assist had answered 200. The adapter now handles both shapes and supplies `destroy()` for cancellation.
10. **Missing `passthroughProtocol`.** Without it the turn never reached the parser that understands the `{"response": ...}` envelope.
11. **Envelope unwrapping was too broad.** A first fix unwrapped any `response` key, but `openai-responses` frames also carry one with different semantics; that broke two existing Responses/Codex tests. Unwrapping is now limited to envelopes that have `traceId`/`metadata` and no `type`.
12. **Scheduling silently excluded OAuth accounts.** Admission skipped any OAuth environment whenever `oauth_runtime_issue` was set. Those prerequisites (bwrap, `openvt`, egress) gate only the `agy` sandbox; a direct turn needs none of them. Gated on `payload_state === 'installed'` now.
13. **A working host looked broken.** Both the panel banner and the detail view treated `payload_state === 'not_configured'` as a fault, and `release_activated === false` demanded a voucher even when no kernel existed. `not_configured` is the supported direct mode; the voucher requirement now applies only to an installed-but-inactive kernel.

### Why this was hard to see

The control plane rewrites internal 503s to `429 负载过高稍后重试` at client-facing boundaries (`rewriteClient503To429`), so every one of the failures above looked like upstream overload. Two things made the real cause visible:

- a master key plus a pinned environment header (`x-kin-pin-vm: <env id>`) sets `panelDiagnostics`, which skips the rewrite and returns the original 503 with its code;
- temporary logging at the dispatch site, printing the outbound body and the raw upstream error.

## Verified behaviour

Real account, real proxy, real upstream:

```
non-streaming  gemini-4-hydrogen-low  → 200, text "FINAL"
               usage: prompt 39 / candidates 2 / thoughts 30 / total 71
streaming      gemini-3-flash         → 200, 4 data frames, content split correctly
OAuth          wkf77757@gmail.com, project aicode-consumers,
               plan "Antigravity Starter Quota", 21 models discovered
```

Panels show 7 selectable models; the `-low`/`-high`/`-xhigh` variants collapse into their family.

## What still needs the kernel

The interactive Gemini terminal in the panel renders `agy` in a browser PTY. It needs the payload, and on this host also an AppArmor profile (`apparmor_restrict_unprivileged_userns=1` blocks the unprivileged user namespace `bwrap` needs, hence `prepare-gemini`). The detail view states this plainly instead of reporting a fault.

API inference, OAuth, model discovery, quota display and the request log are unaffected.

## Local setup notes

Not part of the code; the deployment path differs.

- The host unit pointed `--payload` at an empty directory to avoid installing the 613 MB payload. `payload_state` then reports `not_configured`, which is exactly the direct mode.
- `KIN_GEMINI_OAUTH_CONSUMER_CLIENT_ID` / `_SECRET` are set in the systemd unit because there is no `agy` to extract them from. These are the values embedded in the official `agy` binary; they belong in local deployment config, not in the repository.
- The control-plane process runs as an ordinary user here, so the host socket needs `setfacl -m u:<user>:rw` after every host restart (the unit recreates it as `root:vm2api 0660`). A containerised deployment joins the `vm2api` group and does not need this.
