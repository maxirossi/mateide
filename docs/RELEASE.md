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

1. Write the changes under `## [Unreleased]` in `CHANGELOG.md`.
2. `npm run release:prepare -- prerelease` (or `patch`, `minor`, `major`, or an exact version). It sets the version and renames that section.
3. `npm ci && npm run typecheck && npm test && npm run build`.
4. Commit and push to `main`; wait for CI.
5. Optional but recommended: run **Release** by hand (Actions → Release → Run workflow) and try the artifacts. Nothing is published.
6. Tag and push, with the version the script printed:
   ```bash
   git tag -a v0.1.0-alpha.2 -m "MateIDE 0.1.0-alpha.2"
   git push origin v0.1.0-alpha.2
   ```
7. The workflow creates a **draft** release (prerelease for alpha, beta and rc). Review it, try the downloads and press **Publish**. Publishing is what makes installed copies offer the update.
8. After publishing, add the direct download links to the READMEs, using the tag (`/releases/tag/v…`), not `/releases/latest`.

If a tag build fails, fix it, delete the tag (and the draft, if one was created) and tag again. Do not reuse a tag that was published.

## Checklist before publishing

- [ ] All four build jobs passed.
- [ ] Draft has 5 installers, `SHA256SUMS.txt`, the `latest*.yml` files and the Windows `.blockmap`.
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

## Updates

Installed copies read the published GitHub releases (`electron-updater`). They check at start and every 6 hours, and ask before downloading; **Help → Check for updates…** checks at once and the automatic check can be turned off there.

| Copy | What happens |
| --- | --- |
| AppImage, Windows | Downloads, then restarts or installs on quit |
| `.deb` | Same, and the system asks for the password to install |
| macOS | Only says there is a new version and opens its page: installing needs Apple signing |
| From source | Nothing; `git pull` |

- Drafts are invisible to installed copies. A version with a suffix (alpha, beta, rc) is offered only to copies that are already on a prerelease; stable versions reach everyone.
- 0.1.0-alpha.1 has no updater: those installs have to download the next version by hand.
- Never remove the files of a published release; to fix a bad one, publish a higher version.
- Checked so far: AppImage to AppImage against a local feed. The `.deb` and Windows paths have not been tried on a real install.
