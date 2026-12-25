# Releasing MateIDE

## Scripts

| Script | Result |
| --- | --- |
| `npm run build` | Electron bundles in `out/` (no installer) |
| `npm run pack` | Unpacked app in `dist/` |
| `npm run dist` / `dist:linux` / `dist:win` / `dist:mac[:x64|:arm64]` | Installers in `dist/`, never published |
| `npm run smoke` | Drives the packaged app (run `pack` or a `dist:*` first) |
| `npm run rebuild:native` | Rebuilds `node-pty` for this Electron |

Build each system on that system. Locally on Linux only the Linux targets are expected to work. Where user namespaces are restricted, the unpacked build needs `SMOKE_ARGS=--no-sandbox npm run smoke` (test only).

## GitHub configuration

- Actions enabled. No secrets are needed: publishing uses `GITHUB_TOKEN`, and only the `release` job has `contents: write` (the workflow asks for it, so the repository default can stay read-only).
- Recommended: a tag ruleset so only maintainers can create `v*` tags, and protection of `main` requiring the CI check.

## Publishing a version

1. Set the version (`npm version 0.1.0-alpha.2 --no-git-tag-version`) and add its `## [version]` entry to `CHANGELOG.md`.
2. `npm ci && npm run typecheck && npm test && npm run build`.
3. Commit and push to `main`; wait for CI.
4. Optional but recommended: run **Release** by hand (Actions → Release → Run workflow) and try the artifacts. Nothing is published.
5. Tag and push:
   ```bash
   git tag -a v0.1.0-alpha.1 -m "MateIDE 0.1.0-alpha.1"
   git push origin v0.1.0-alpha.1
   ```
6. The workflow creates a **draft** release (prerelease for alpha, beta and rc). Review it, try the downloads and press **Publish**.
7. After publishing, add the direct download links to the READMEs, using the tag (`/releases/tag/v…`), not `/releases/latest`.

If a tag build fails, fix it, delete the tag (and the draft, if one was created) and tag again. Do not reuse a tag that was published.

## Checklist before publishing

- [ ] All four build jobs passed.
- [ ] Draft has 5 installers and `SHA256SUMS.txt`.
- [ ] Tried by hand on each system you will call supported: open a repository, terminal, note, restart.
- [ ] Linux AppImage on a system with restricted user namespaces shows the sandbox question.
- [ ] Platforms not tried are still labelled experimental.

## Signing (future)

| Build | Today |
| --- | --- |
| Linux | Unsigned; checksums |
| Windows | Unsigned; SmartScreen warns |
| macOS | Ad-hoc signature (needed on Apple Silicon), not notarized; Gatekeeper blocks the first launch |

To sign for real:

- **macOS:** join the Apple Developer Program, create a *Developer ID Application* certificate, store it as `CSC_LINK` / `CSC_KEY_PASSWORD` secrets plus notarization credentials (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`). In `electron-builder.yml` remove `identity: "-"`, set `hardenedRuntime: true` and `notarize: true`, and remove `CSC_IDENTITY_AUTO_DISCOVERY` from the workflow. Test the terminal again: hardened runtime may require entitlements.
- **Windows:** get a code signing certificate or a cloud signing service and configure it under `win`.

## Updates (second stage, not implemented)

Use `electron-updater` with GitHub Releases:

- `publish: { provider: github, owner: maxirossi, repo: mateide }` so builds emit `latest*.yml` and blockmaps; upload them with the release.
- Channels `alpha`, `beta` and `latest` follow the version suffix; the user chooses the channel.
- Notify and ask before downloading or installing; a preference to turn the check off.
- Integrity: electron-updater checks SHA-512 from the metadata. macOS auto-update **requires** real signing, and Windows should be signed first.
- AppImage can self-update; a `.deb` should keep being updated by the person.
- The two macOS builds run on separate runners: their `latest-mac.yml` files must be merged.
