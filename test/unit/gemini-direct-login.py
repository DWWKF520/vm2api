#!/usr/bin/env python3
"""DirectLogin: OAuth for Antigravity without the agy TUI.

Covers the three things that can silently break:
  1. the sign-in URL agy would produce (client, scope order, PKCE, redirect),
  2. the state/proxy guards that stop a stranger's callback from spending a code,
  3. the code-for-token exchange, including the multi-client retry ladder.

A network call never happens here: `exchange_authorization_code` and
`post_form_json` are stubbed.
"""

import base64
import hashlib
import importlib.util
import json
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[2]


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    module = importlib.util.module_from_spec(spec)
    sys.argv = [name]
    try:
        spec.loader.exec_module(module)
    except SystemExit:
        pass
    return module


host = load("gh", "scripts/gemini-host.py")
account = load("gha", "scripts/gemini_host_account.py")


class FakeHost:
    uid_base = 29000
    environments = {}

    def __init__(self, outcome=None):
        self.outcome = outcome or {
            "state": "ok",
            "token_doc": {
                "token": {
                    "access_token": "ya29.fixture",
                    "token_type": "Bearer",
                    "refresh_token": "1//06FixtureRefreshToken_abc123",
                    "expiry": "2035-01-01T00:00:00Z",
                },
                "auth_method": "consumer",
            },
        }
        self.calls = []

    def exchange_authorization_code(self, proxy_url, code, verifier, *, egress_options=None):
        self.calls.append({"proxy_url": proxy_url, "code": code, "verifier": verifier})
        return self.outcome


ENV = {"id": "gemini-fixture", "slot": 0}
PROXY = "socks5://127.0.0.1:1080"


def new_login(outcome=None):
    fake = FakeHost(outcome)
    return fake, host.DirectLogin(fake, dict(ENV), PROXY)


# --- 1. The challenge is exactly what agy sends -----------------------------

fake, login = new_login()
challenge = login.challenge()
assert sorted(challenge) == ["attempt_id", "url"], challenge
assert host.ATTEMPT.fullmatch(challenge["attempt_id"]), "attempt id must be 32 hex"

url = urlsplit(challenge["url"])
assert url.scheme == "https" and url.netloc == "accounts.google.com", url
assert url.path == "/o/oauth2/auth", url
query = parse_qs(url.query)

assert query["client_id"] == [host.DIRECT_LOGIN_CLIENT_ID], query["client_id"]
assert query["redirect_uri"] == [host.ANTIGRAVITY_OAUTH_REDIRECT], query["redirect_uri"]
assert query["response_type"] == ["code"], query["response_type"]
assert query["code_challenge_method"] == ["S256"], query["code_challenge_method"]
# offline + consent is what makes Google hand back a refresh_token.
assert query["access_type"] == ["offline"], query["access_type"]
assert query["prompt"] == ["consent"], query["prompt"]
assert query["state"] == [login.state], "state must round-trip through the URL"

scope = query["scope"][0].split(" ")
assert scope[-1] == "openid", "openid sorts last in agy's scope list"
assert scope[:6] == [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
    "https://www.googleapis.com/auth/aicode",
], scope

# PKCE: S256(verifier) must be the challenge we published.
expected_challenge = (
    base64.urlsafe_b64encode(hashlib.sha256(login.verifier.encode("ascii")).digest())
    .decode("ascii")
    .rstrip("=")
)
assert query["code_challenge"] == [expected_challenge], "code_challenge must be S256(verifier)"
assert 43 <= len(login.verifier) <= 128, len(login.verifier)
assert 43 <= len(expected_challenge) == 43

# --- 2. Guards: a foreign state or proxy must not spend the code ------------

fake, login = new_login()
try:
    login.submit("4/0FixtureCode", "someone-elses-state", PROXY)
    raise AssertionError("mismatched state must be rejected")
except host.Failure as err:
    assert err.status == 409, err.status
assert login.sent is False and fake.calls == [], "rejected submit must not exchange"

fake, login = new_login()
try:
    login.submit("4/0FixtureCode", None, "socks5://10.0.0.9:1080")
    raise AssertionError("proxy swap must be rejected")
except host.Failure as err:
    assert err.status == 409, err.status
assert fake.calls == []

# The happy path: matching state, then the callback can never be replayed.
fake, login = new_login()
login.submit("4/0FixtureCode", login.state, PROXY)
assert login.finished() is True
assert len(fake.calls) == 1, fake.calls
call = fake.calls[0]
assert call["code"] == "4/0FixtureCode"
assert call["verifier"] == login.verifier, "the exchange must reuse the same verifier"
assert call["proxy_url"] == PROXY
assert login.token_doc["token"]["refresh_token"].startswith("1//")
try:
    login.submit("4/0FixtureCode", login.state, PROXY)
    raise AssertionError("a consumed login must not accept a second code")
except host.Failure as err:
    assert err.status == 409, err.status
assert len(fake.calls) == 1, "replay must not reach the token endpoint"

# A rejected code surfaces as a failure, never as success. The status is 400 and
# not 401 on purpose: the panel signs the operator out on any 401 from a panel
# API, and a dead authorization code says nothing about their panel session.
fake, login = new_login({"state": "reauth_required", "error": "invalid_grant"})
try:
    login.submit("4/0FixtureCode", login.state, PROXY)
    raise AssertionError("invalid_grant must fail")
except host.Failure as err:
    assert err.status == 400, err.status
    assert err.code == "gemini_authorization_rejected", err.code
assert login.finished() is False
assert login.error_code == "invalid_grant"

# A host without OAuth client credentials is a distinct, actionable failure.
fake, login = new_login({"state": "error", "error": "oauth_client_not_configured"})
try:
    login.submit("4/0FixtureCode", login.state, PROXY)
    raise AssertionError("missing client must fail")
except host.Failure as err:
    assert err.status == 409, err.status
    assert err.code == "gemini_oauth_client_not_configured", err.code

# A transport failure is reported as bad gateway, not as a rejected code.
fake, login = new_login({"state": "error", "error": "code_exchange_transport_error"})
try:
    login.submit("4/0FixtureCode", login.state, PROXY)
    raise AssertionError("transport failure must fail")
except host.Failure as err:
    assert err.status == 502, err.status
    assert err.code == "gemini_authorization_transport_error", err.code

# --- 3. Code exchange: form shape, client ladder, failure mapping -----------

captured = []


def fake_post(proxy_url, url, form, *, timeout=10):
    captured.append({"url": url, "form": dict(form)})
    if form["client_id"].startswith("1071006060591"):
        # First registered client did not mint this code.
        return 400, {"error": "unauthorized_client"}
    return 200, {
        "access_token": "ya29.exchanged",
        "token_type": "Bearer",
        "refresh_token": "1//06ExchangedRefreshToken_abc123",
        "expires_in": 3599,
        "id_token": None,
    }


original_post = account.post_form_json
account.post_form_json = fake_post
try:
    clients = {
        "KIN_GEMINI_OAUTH_CONSUMER_CLIENT_ID": "1071006060591-fixture.apps.googleusercontent.com",
        "KIN_GEMINI_OAUTH_CONSUMER_CLIENT_SECRET": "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12",
        "KIN_GEMINI_OAUTH_CLOUD_CLIENT_ID": "884354919052-fixture.apps.googleusercontent.com",
        "KIN_GEMINI_OAUTH_CLOUD_CLIENT_SECRET": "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u",
    }
    result = account.exchange_oauth_authorization_code(
        PROXY, "4/0FixtureCode", "v" * 64, oauth_clients=clients
    )
finally:
    account.post_form_json = original_post

assert result["state"] == "ok", result
token = result["token_doc"]["token"]
assert token["access_token"] == "ya29.exchanged"
assert token["refresh_token"] == "1//06ExchangedRefreshToken_abc123"
assert token["expiry"].endswith("Z"), token["expiry"]
assert result["token_doc"]["oauth_client_key"] == "cloud", (
    "the ladder must advance to the client that actually minted the code"
)

# Both registered clients were tried, in the consumer-first order.
assert [c["form"]["client_id"] for c in captured] == [
    "1071006060591-fixture.apps.googleusercontent.com",
    "884354919052-fixture.apps.googleusercontent.com",
], [c["form"]["client_id"] for c in captured]

form = captured[0]["form"]
assert form["grant_type"] == "authorization_code", form
assert form["code"] == "4/0FixtureCode"
assert form["code_verifier"] == "v" * 64
assert form["redirect_uri"] == account.ANTIGRAVITY_OAUTH_REDIRECT
assert captured[0]["url"] == account.GOOGLE_OAUTH_TOKEN_URL

# invalid_grant is terminal: the code is dead, so no other client is burned.
captured.clear()


def fake_post_dead_code(proxy_url, url, form, *, timeout=10):
    captured.append(form)
    return 400, {"error": "invalid_grant", "error_description": "Bad Request"}


account.post_form_json = fake_post_dead_code
try:
    result = account.exchange_oauth_authorization_code(
        PROXY, "4/0DeadCode", "v" * 64, oauth_clients=clients
    )
finally:
    account.post_form_json = original_post
assert result["state"] == "reauth_required", result
assert result["error"] == "invalid_grant", result
assert len(captured) == 1, "invalid_grant must not retry other clients"

# Malformed input never reaches the network.
for bad_code, bad_verifier in (("", "v" * 64), ("4/0Ok", "short"), ("4/0Ok", "v" * 200)):
    result = account.exchange_oauth_authorization_code(
        PROXY, bad_code, bad_verifier, oauth_clients=clients
    )
    assert result["state"] == "error", (bad_code, len(bad_verifier), result)

# No configured clients is a distinct, actionable error.
result = account.exchange_oauth_authorization_code(PROXY, "4/0Ok", "v" * 64, oauth_clients={})
assert result["error"] == "oauth_client_not_configured", result

# A missing refresh_token must not leave a null key behind for the refresh path.
captured.clear()


def fake_post_no_rt(proxy_url, url, form, *, timeout=10):
    captured.append(form)
    return 200, {"access_token": "ya29.norefresh", "token_type": "Bearer", "expires_in": 3599}


account.post_form_json = fake_post_no_rt
try:
    result = account.exchange_oauth_authorization_code(
        PROXY, "4/0NoRt", "v" * 64, oauth_clients=clients
    )
finally:
    account.post_form_json = original_post
assert result["state"] == "ok", result
assert "refresh_token" not in result["token_doc"]["token"], result["token_doc"]["token"]

# --- 4. Code Assist envelope and the payload gate ---------------------------

# The envelope mirrors the official Antigravity client: five fields, the plain
# Gemini body nested under `request`, and requestType only when tools are in play.
plain = {"contents": [{"role": "user", "parts": [{"text": "hi"}]}],
         "generationConfig": {"maxOutputTokens": 16}}
envelope = account.wrap_craggemini_request(
    plain,
    project_id="aicode-consumers",
    model="gemini-3-pro",
    user_agent=account.ANTIGRAVITY_USER_AGENT,
    request_id="agent/abc/1790410048596/deadbeef/1",
)
assert envelope == {
    "project": "aicode-consumers",
    "requestId": "agent/abc/1790410048596/deadbeef/1",
    "request": plain,
    "model": "gemini-3-pro",
    "userAgent": account.ANTIGRAVITY_USER_AGENT,
}, envelope
assert "requestType" not in envelope, "tool-free turns are not agent requests"

with_tools = {
    "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
    "tools": [{"functionDeclarations": [{"name": "f"}]}],
}
assert account.wrap_craggemini_request(
    with_tools,
    project_id="p",
    model="m",
    user_agent="ua",
    request_id="agent/a/1790410048596/b/1",
)["requestType"] == "agent"

# A caller that already sent an envelope must not get it double-wrapped.
already = {"request": plain, "model": "ignored"}
assert account.wrap_craggemini_request(
    already, project_id="p", model="m", user_agent="ua", request_id="agent/a/1790048596/b/1"
)["request"] is plain

# The official requestId shape is enforced; a caller cannot smuggle anything else.
for bad in ("nope", "agent/x/123/b/1", "agent/x/1790410048596/b", "../etc/passwd"):
    assert not account.OFFICIAL_REQUEST_ID_RE.fullmatch(bad), bad
assert account.OFFICIAL_REQUEST_ID_RE.fullmatch("agent/abc/1790410048596/deadbeef/14")


# --- 5. Host-side payload gate --------------------------------------------


class Gate:
    """Minimal stand-in for Host: only the payload decision under test."""

    def __init__(self, payload_state, egress=None, runtime_issue=None):
        self.payload_state = payload_state
        self.egress = egress
        self._runtime_issue = runtime_issue
        self.ensure_payload_calls = 0

    _direct_oauth = host.Host._direct_oauth

    def ensure_payload(self, **_kw):
        self.ensure_payload_calls += 1

    def oauth_runtime_issue(self):
        return self._runtime_issue


OAUTH_ENV = {"id": "gemini-x", "slot": 0, "auth_method": "oauth",
             "auth_state": "authorized", "profile": "p1"}
APIKEY_ENV = {"id": "gemini-y", "slot": 1, "auth_method": "api_key",
              "auth_state": "authorized"}

# No payload any more: the direct paths must skip ensure_payload, the agy path
# must still hit it.
assert Gate("not_configured")._direct_oauth(OAUTH_ENV) is True
assert Gate("awaiting_redemption")._direct_oauth(OAUTH_ENV) is True
assert Gate("installed")._direct_oauth(OAUTH_ENV) is False
assert Gate(None)._direct_oauth(OAUTH_ENV) is False, "unresolved state keeps agy behaviour"
assert Gate("not_configured")._direct_oauth(APIKEY_ENV) is False, "api_key is not oauth"
assert Gate("not_configured")._direct_oauth({**OAUTH_ENV, "oauth_imported": True}) is False, (
    "imported tokens have no refresh and cannot serve inference"
)

# install_on_create is likewise "no usable payload".
assert Gate("install_on_create")._direct_oauth(OAUTH_ENV) is True

print(json.dumps({"ok": True, "cases": "direct-login"}))
