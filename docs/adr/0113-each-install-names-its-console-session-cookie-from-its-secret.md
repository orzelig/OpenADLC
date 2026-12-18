# 0113. Each install names its console session cookie from its secret

- **Status:** accepted
- **Date:** 2026-12-18

## Context

A local console signs a browser in with a session cookie, an HMAC under the
install's console secret (`apps/console/src/lib/sign-in.ts`). Every install
named that cookie `openadlc_session`. Browsers keep cookies by host name and
ignore the port, so two installs on one machine, with consoles on
127.0.0.1:47300 and 127.0.0.1:48300, shared the one cookie: signing in to one
replaced the other's with a value the other refused, and each signed the other
out. The console does not know the port it is served on, and a cookie's name
shows in logs and in the browser's tools.

## Decision

The session cookie's name is the install's own: `openadlc_session_` plus the
first 8 hex of HMAC-SHA256(console secret, `COOKIE_NAME_LABEL`), computed by
`sessionCookieName` with Web Crypto. The label differs from the sign-in and
session labels, so no value signed under one is valid as another, and it signs
no expiry, so the name stays the same for the install's whole life.

`sessionRefusal` owns the name: it computes it after the IAP and no-secret
answers and hands it to the function that reads the cookie, so neither the
middleware nor `identity.ts` names the cookie. The sign-in route takes the name
from `sessionCookieName`. The cookie keeps its other attributes: host-only,
`Path=/`, thirty days, HttpOnly, SameSite=Lax.

After the update every browser signs in once with `openadlc console-link`. A
request carrying only the old `openadlc_session` cookie is signed out like any
other. The route does not clear the old cookie: on a host two installs share it
may be the other install's, and clearing it would be the interference this
ends. It is ignored, and expires on its own within thirty days.

## What this rules out

- **The port in the name.** The console does not read its port, a proxy or a
  tunnel changes it, and moving an install to another port would sign it out.
- **A bare hash of the secret in the name.** The name is visible; nothing
  computed from the secret alone goes in it.
- **A path-scoped cookie or a `Domain`.** Both installs serve `/`, and cookies
  ignore the port either way.
- **A read-once fallback for the old name.** A person declined it at intake: one
  sign-in after the update is the cost, and no old cookie is honoured.

## What would make this worth revisiting

Browsers keying cookies by port, or the console learning a stable address of
its own (#451) that could separate installs without a secret-derived name.
