# Login and refresh-token flow

This guide explains the login and rotating refresh-token implementation in the
User Service, including what happens in the code, how to run it locally, and
how to describe the design in an interview.

Relevant code:

- `user-service/src/routes/auth.route.js` maps `POST /login` and `GET /refresh`.
- `user-service/src/controllers/auth.controller.js` validates request fields
  and writes the tokens to cookies.
- `user-service/src/services/auth.service.js` performs credential checks and
  refresh-token rotation.
- `user-service/src/utils/auth.js` signs and verifies JWTs.
- `user-service/src/utils/deviceFingerPrint.js` derives the Redis session key.
- `user-service/src/config/index.js` contains token lifetimes and secrets.

## What the flow is designed to do

The user signs in with an email and password. The service checks the password
against its bcrypt hash, then issues:

1. A short-lived access JWT, configured as 15 minutes by default.
2. A longer-lived refresh JWT, configured as 7 days by default.

Both are returned as `HttpOnly` cookies rather than as JSON response fields.
The refresh token has a unique `jti` (JWT ID). Redis stores the current `jti`
for the user's device fingerprint. When the client refreshes, the service
validates the JWT and checks that its `jti` is still the one stored in Redis.
It then issues a new access token and a new refresh token, replacing the Redis
`jti`. This is refresh-token rotation: a successfully used refresh token is no
longer accepted.

The access token is stateless: this login flow does not store or revoke it in
Redis. Its expiry limits how long it remains usable. The refresh token is
state-checked through Redis so it can be rotated or invalidated before its
expiration.

## Request-by-request walkthrough

### 1. Login request

Route: `POST /api/v1/auth/login`

The route calls the controller, which:

1. Requires `email` and `password`.
2. Computes a device identifier from the request's user-agent, IP address, and
   `Accept` header.
3. Calls `authService.login(email, password, deviceId)`.

The service:

1. Looks up the account by email in PostgreSQL through Prisma.
2. Rejects an unknown account and accounts without a password (for example,
   OAuth-only accounts).
3. Uses `bcrypt.compare` to compare the submitted password with the stored
   bcrypt hash. Passwords are hashed with bcrypt cost factor 12 during the
   existing account-registration flow; the plaintext password is not what
   should be stored in PostgreSQL.
4. Signs the access JWT with `JWT_ACCESS_SECRET`. Its payload contains the user
   ID (`id`), and its expiration is `ACCESS_TOKEN_EXP`.
5. Signs the refresh JWT with the separate `JWT_REFRESH_SECRET`. Its payload
   contains the user ID and a fresh random `jti`, and its expiration is
   `REFRESH_TOKEN_EXP`.
6. Stores the refresh token's `jti` in Redis at
   `refresh:<userId>:<deviceId>`, with a TTL matching the refresh-token
   lifetime.
7. Removes the password field from the user object before caching and returning
   the user.

The controller sets `accessToken` and `refreshToken` cookies. Both are
`HttpOnly`; in production they are `Secure` and use `SameSite=Strict`, while
development uses `SameSite=Lax`. The HTTP response contains a success message
and the user object without its password.

### 2. Refresh request

Route: `GET /api/v1/auth/refresh`

The browser sends the `refreshToken` cookie. The controller recomputes the
device identifier and calls `authService.rotateRefreshToken`.

The service:

1. Verifies the token signature and expiry with `JWT_REFRESH_SECRET`.
2. Reads the corresponding current `jti` from Redis.
3. Rejects the request if Redis has no session entry.
4. Compares the token's `jti` with Redis. If they differ, it deletes that
   device's Redis entry and rejects the request as a reused/stale refresh
   token.
5. If the `jti` matches, generates a new access JWT and a new refresh JWT.
6. Saves the new refresh JWT's `jti` in Redis with a fresh refresh-token TTL.

The controller replaces both cookies and returns a success response. The
client should use the new cookies for later requests; it should not continue
using the previous refresh token.

### 3. Logging out / revoking sessions

There is no logout route in the current `auth.route.js`. A production logout
flow should clear the cookies and delete the matching Redis session key. If
the product supports logging out all devices, it needs a way to enumerate or
otherwise invalidate all session keys for the user.

## Local setup

This repository uses PostgreSQL and Redis for the User Service. Start those
dependencies from the repository root with Docker Desktop running:

```powershell
docker compose up -d postgres redis
```

Configure `user-service/.env` (do not commit this file). `user-service/.env.example`
currently only shows a subset of the settings needed by the complete service.
At minimum, configure:

```dotenv
NODE_ENV=development
PORT=3001
DATABASE_URL=<your PostgreSQL connection string>
REDIS_URL=<your Redis connection string, including password if configured>
JWT_ACCESS_SECRET=<unique random secret>
JWT_REFRESH_SECRET=<different unique random secret>
ACCESS_TOKEN_EXP=15m
REFRESH_TOKEN_EXP=7d
ACCESS_TOKEN_EXP_SEC=900
REFRESH_TOKEN_EXP_SEC=604800
```

The token duration strings are used when signing JWTs; the numeric duration
settings are used for cookie max-age and the Redis TTL. Keep each pair
consistent. Generate independent, high-entropy secrets for each JWT purpose;
never use the development fallback secrets from `user-service/src/config/index.js`
in a deployed environment.

Install dependencies and run the User Service:

```powershell
npm install --prefix user-service
npm run dev --prefix user-service
```

The auth endpoints are mounted under `/api/v1/auth`. Login requires an existing
account, so first complete the repository's registration/OTP flow or use a
test account already present in the database. For browser clients, configure
the allowed frontend origin and send requests with credentials enabled so the
browser stores and sends cookies.

## Security and design points to explain

- **Why two tokens?** Access tokens are short-lived and suitable for ordinary
  authenticated requests. Refresh tokens last longer but are only used to
  obtain a replacement pair.
- **Why separate signing secrets?** Compromise or rotation of one token type's
  secret need not automatically affect the other token type.
- **Why `HttpOnly` cookies?** Client-side JavaScript cannot read them, reducing
  exposure to token theft through many XSS scenarios. Cookies still require
  appropriate CSRF defenses, especially when cross-site cookie settings are
  used.
- **Why `Secure` and `SameSite`?** `Secure` restricts cookies to HTTPS.
  `SameSite` helps reduce cross-site request risks. Production deployments
  should use HTTPS and review the chosen cookie policy alongside their
  frontend origins and CSRF strategy.
- **What does rotation add?** Redis tracks the only currently valid refresh
  `jti` for a device. A token used once is replaced; presenting a stale token
  can trigger session invalidation.
- **What are the tradeoffs?** Redis is an availability dependency for refresh
  and login. The current device fingerprint includes IP and request headers,
  so a legitimate IP or header change can make a session appear to be from a
  different device. Fingerprints are heuristics, not strong device identity.

## Important implementation caveats

These are worth being transparent about in an interview and should be fixed
before treating the flow as production-ready:

- `auth.controller.js` uses `UnauthorizedError` but does not import it.
  `auth.service.js` uses both `UnauthorizedError` and `ForbiddenError` without
  importing them. Those error paths can fail with a `ReferenceError` instead
  of returning the intended HTTP error.
- The controller logs the raw refresh token, and the auth/OTP code contains
  logging of OTP values and OTP session IDs. Remove these logs; credentials,
  bearer tokens, and verification codes must not be written to logs.
- `user-service/src/config/index.js` provides fallback JWT secrets. Require
  secrets at startup in production rather than permitting predictable or
  source-controlled defaults.
- The current refresh storage is one `jti` per `(userId, deviceId)`. A new
  login from a request producing the same fingerprint replaces the existing
  refresh session for that key. Define explicitly whether that is the intended
  session policy.
- Refresh-token rotation is not a complete concurrent-request/reuse-detection
  design by itself. Two simultaneous refresh requests can race. A production
  implementation should make the Redis compare-and-replace atomic (for
  example with a Lua script) and define how reuse revokes one session versus
  all user sessions.
- The helper `hashToken` exists, but this flow stores the JWT `jti`, not a hash
  of the complete refresh token. The JWT signature protects token integrity;
  storing only a token hash or identifier is a separate storage-hardening
  decision.
- Cookie authentication must be paired with CSRF protection appropriate to
  the deployment. CORS alone is not a CSRF defense.

## Interview-ready summary

> “On login, the User Service loads the account from PostgreSQL, validates the
> password with bcrypt, and issues a short-lived access JWT plus a longer-lived
> refresh JWT. They are placed in HttpOnly cookies. The refresh JWT has a
> unique `jti`; Redis stores the current `jti` under a user-and-device key with
> a TTL equal to the refresh lifetime. On refresh, we verify the JWT, compare
> its `jti` with Redis, and rotate both tokens by replacing the stored `jti`.
> That lets us reject expired, revoked, or previously rotated refresh tokens
> while keeping normal access-token checks stateless. For production I would
> also fix the missing error imports and sensitive logging, require secrets
> from the environment, add CSRF defenses, and make rotation atomic to handle
> concurrent refresh requests.”

## Common follow-up questions

**What happens if Redis is unavailable?** Login cannot persist the refresh
session and refresh cannot validate/rotate it. The current design should fail
the operation rather than issue a refresh session that cannot be checked.

**Can an access token be revoked immediately?** Not by this flow: access JWTs
are stateless until they expire. If immediate revocation is required, add a
denylist/version check or use a different session strategy, considering the
extra storage/read cost.

**Why keep both a string and numeric expiry setting?** The string is understood
by JWT signing (for example, `15m`); the numeric seconds drive cookie and Redis
expiration. They must be kept synchronized.

**What if a refresh token is replayed?** When its `jti` no longer matches the
stored value, the current code deletes that device's Redis key and rejects the
request. Atomic updates and a clearly specified revocation policy are needed
to make this robust under concurrent requests.
