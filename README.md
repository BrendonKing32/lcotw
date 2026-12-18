# Lolcow of the Year

A small, self-hosted public poll with candidate profiles, anonymous single-choice voting, and a live aggregate leaderboard. Candidate management is private and admin-managed; public nominations and comments are not enabled. The MVP uses short profiles rather than full biographies.

## Requirements and local setup

- Node.js 22.13 or newer with the built-in `node:sqlite` module.
- A persistent writable directory for the SQLite database.

```sh
ADMIN_TOKEN='replace-with-a-long-random-secret' npm start
```

Open [http://localhost:3000](http://localhost:3000). Visit `/admin` to add or edit candidates. The admin token is sent in an Authorization header and held only in the admin page's memory; set it in the server environment, not in client-side files. Candidate edits can deactivate a profile without deleting its aggregate vote count.

Useful environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DATABASE_PATH` | `./data/votes.sqlite` | SQLite database location |
| `ADMIN_TOKEN` | unset | Required to enable candidate management |
| `VOTE_HASH_SECRET` | random per process | HMAC key for short-lived anti-abuse hashes; configure a stable secret for production |
| `TRUST_PROXY` | `0` | Set to `1` only when the app is behind a trusted reverse proxy that sets `X-Forwarded-For` |

Run the test suite with `npm test`.

## Voting and privacy

The public ballot does not require an account and never stores individual ballot records. Each successful vote increments an aggregate counter. To reduce repeat voting, the server HMAC-hashes the connecting network address and keeps that pseudonymous hash for up to 24 hours; the raw address is not written to the database. A network can cast one vote per 24-hour window, so people sharing an address may also share that limit. Expired hashes are removed at startup and at least hourly while the app is running. The HMAC secret should be stable across production restarts so the limit remains consistent; if it changes, existing hashes cannot be matched.

This is a low-friction deterrent, not identity verification or a guarantee against manipulation. The site exposes totals only, never voter-level data. Candidate profile text and source links are managed by the site admin; keep them factual, concise, and limited to appropriate public information. Do not publish private or sensitive personal details. Full biographies, public nominations, CAPTCHA, and comments are not part of this MVP.

For production, terminate HTTPS at the hosting layer, protect `ADMIN_TOKEN` and `VOTE_HASH_SECRET`, use persistent storage, back up the database, and configure `TRUST_PROXY=1` only if the proxy is controlled by the operator.