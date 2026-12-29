---
"@strutvane/webhooks": patch
---

Fix two problems found in the 29 Dec acceptance run (A-14, A-15, A-16):

- `node strut webhooks:retry`, `webhooks:prune` and `webhooks:reseal` answered "Unknown command", so the scheduled retry (every minute) and prune (daily) never ran. The package now declares them in package.json `strutvane.commands`; each boots the app and runs the provider's command.
- In a teams app made by `npm create strutvane --teams`, `config/tenancy.ts` is written as JSON (`"enabled": true`), which the installer read as "tenancy off": the webhook tables had no tenant column and every request answered 503. The installer now reads quoted and bare keys (comments ignored), refuses when the file sets tenancy in code it can't read (answer `--tenancy` or `--no-tenancy`), and, when installing again over a migration that doesn't match the app's tenancy, stops with the exact fix instead of keeping the wrong file.
- `endpoints.allow` now lifts the internal-name rule for the names it lists, as the README promised (A-22): `http://host.docker.internal:4599/hook` with `allow: ['host.docker.internal', '192.168.65.0/24']` is accepted. The addresses a listed name resolves to are still checked on every attempt, and a name with an empty label is never allowed.
