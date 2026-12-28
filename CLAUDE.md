# CLAUDE.md: Strutvane Webhooks (`@strutvane/webhooks`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Signed outgoing webhooks and verification of incoming ones for Strutvane apps, following the Standard Webhooks 1.0.0 specification (spatie/laravel-webhook-server + webhook-client, Svix-style): per-tenant endpoints subscribed to events from a catalogue in `config/webhooks.ts`, delivery through the framework queue with backoff and a delivery log, secret rotation with overlap, SSRF-guarded sending through a package-owned framework `HttpClient` (never the app's `HttpClientToken`: its allow list must not reach teams' endpoints), and a verifier with replay protection. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.5.0`; dev pinned to 0.5.8) through its public subpaths, never on another add-on. Design: hub RFC-0035 (`docs/rfcs/0035-webhooks.md`, draft hub#93).

## Status

- 0.1 in development on `feat/webhooks-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox.

## Boundaries (non-negotiable)

- Connections used: container tokens (`EncrypterToken`, `QueueManagerToken`, `EventBusToken`, `PolicyRegistryToken`, `ScreenRegistryToken`, `LoggerToken`, `ClockToken`; its own `WebhookServiceToken`, `ReceiptStoreToken`, `WebhookHttpClientToken`), domain events (listens to catalogue events, emits `webhooks.endpoint.disabled`), HTTP routes and manifest screens, console commands and the schedule, the installer.
