# Calino agent guide

This repository contains a React 19 + TypeScript + Vite calendar client for
CalDAV, with CardDAV contacts, webcal subscriptions, natural-language event
entry, and an Android wrapper built with Capacitor. The web app and Android app
share the implementation in `src/`; Android-specific code lives under
`android/` and is documented in [`android/CLAUDE.md`](android/CLAUDE.md).

## Project facts

- The project is pre-1.0 and follows semver. The version in `package.json` is
  the single source of truth for web and Android builds.
- Zustand stores persist most settings, calendar data, accounts, and contacts
  in browser `localStorage`. Large raw iCalendar documents, attachments, and
  contact photos use IndexedDB.
- CalDAV and CardDAV traffic goes directly from the browser to the configured
  server unless an account proxy is configured. Webcal feeds and optional AI
  photo extraction are additional user-configured network integrations.
- `desktop/` holds a Tauri v2 shell that packages the same web build as a
  Windows/Linux desktop app; see [`desktop/README.md`](desktop/README.md). It
  injects scripts from `desktop/shim/` and relies on cross-origin requests
  going through the global `fetch`.
- `vite.config.ts` builds both the main app (`index.html`) and the Android
  background-sync entry (`headless.html`). Do not assume the build has only one
  HTML entry.
- Do not commit credentials, `calino.config.json`, keystores, or local
  environment files. The repository's `.gitignore` lists the local files that
  contain secrets or generated state.
- The Android release signing key is backed up in the Bitwarden vault item `Calino (Capacitor) release signing key`. If `android/keystore*` is missing, restore it as described in `android/CLAUDE.md` ("Release key backup") before building a release, and never generate a replacement key.

## Commands

Use pnpm 10 from the repository root. The authoritative command list is in
`package.json`; these are the common checks:

```bash
pnpm install
pnpm dev
pnpm typecheck
pnpm lint
pnpm test:run
pnpm test:e2e
pnpm check
pnpm build
```

## Testing policy

Every user-visible behavior change needs a passing Playwright spec. Pure type
changes, internal refactors with no visible effect, and semantic-neutral CSS
changes are exempt. E2E-specific fixtures, selectors, environment details, and
gotchas are documented in [`e2e/AGENTS.md`](e2e/AGENTS.md).

## Verification

For user-visible changes, run the smallest focused check and the broader checks
appropriate to the risk. `pnpm check` covers typecheck, lint, unit tests, and
the production build; it does not run E2E tests.

## Release and deployment

`scripts/release.sh` is mutating: it can run checks, bump versions, commit,
push, tag, and create a release. Read its `--help` output and
`docs/RELEASE_CHECKLIST.md` before using it. Docker and Android release details
are in `docs/DOCKER.md` and `android/CLAUDE.md`.

<!-- nimicoding:managed:agents:start -->
# Nimi Coding Managed Block

- Canonical product authority lives under `.nimi/spec/**` (`*.authority.yaml` or `*.authority.md` only). Keep derived and local verification output under `.nimi/local/**`; it is never product authority.
- Invoke the pinned project-local CLI as `pnpm exec nimicoding` from the repository root (never a global `nimicoding` binary in `PATH`). Routine implementation against settled contracts needs no authority call; query on demand when editing `.nimi/spec/**` or resolving an authority, ownership, static-dependency, or explicit-link question.
- Before editing authority, running authority or code queries, or adding `@nimi-authority` markers, read `.nimi/methodology/authority-authoring.yaml` on demand for full commands, budgets, boundaries, and examples.
- After editing `.nimi/spec/**`, run `pnpm exec nimicoding authority fmt` on each changed file, then `pnpm exec nimicoding authority check .nimi/spec` on the complete canonical root. Refused, missing, or incomplete results supply no usable context; pause only decisions that depend on them.
<!-- nimicoding:managed:agents:end -->

<!-- nimi-app:managed:start -->
## Nimi App development

- For Nimi feasibility, integration, upgrades, Home introductions, verification or release, use the [App lifecycle guide](.agents/skills/nimi-app-lifecycle/SKILL.md) and the relevant scenario. Follow this App's own guides for business tasks.
- Keep the user's scope and decisions. Audits and plans deliver evidence and recommendations. Implement only when authorized. Recheck earlier assumptions if inputs change.
- `nimi.app.yaml` v2 declares intent. `package.json` supplies the version. Preserve the App's Host, product logic, accounts, registry ranges and licenses. Use the public SDK and App Shell for Nimi access.
- **Keep integration non-intrusive and ownership clear**: Nimi Center (`<nimi-shell>`) owns sign-in, PC connection status, transient reconnect notices and model selection. Mount `<nimi-shell>` as an empty sibling (never wrap the App root) and gate Nimi actions on demand with `requireNimiRuntime()`. Do not add persistent Nimi status bars, connection badges or optional-slot nags to App headers, sidebars or onboarding. Unauthenticated usage, draft lifecycle and local/managed storage strategy belong strictly to the App, not Nimi.
- Keep the English Home introduction in `NIMI_APP.md` and translations in `NIMI_APP.<lang>.md` for other languages. Keep App-specific instructions outside this managed block and the lifecycle skill directory.
- Verify the actual user outcome. Report command checks separately and mark relevant unrun paths `NOT-VERIFIED` with their impact.
<!-- nimi-app:managed:end -->
