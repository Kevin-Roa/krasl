# TODO

## Release setup
- [x] Git remote: `Kevin-Roa/krasl` on GitHub (workflows, changesets and package metadata point at it).
- [ ] Add repository secrets for `.github/workflows/release.yml`:
  - [ ] `NPM_TOKEN`: npm automation token with publish access to the `@krasl` scope
  - [ ] `OVSX_PAT`: Open VSX token
- [x] VS Code Marketplace trusted publishing (OIDC) for publisher `krasl`; no token needed.
- [ ] Set GitHub Pages to "GitHub Actions" (Settings → Pages) for `.github/workflows/docs.yml`.
- [ ] Create the `@krasl` npm org and the `krasl` Marketplace publisher if they don't exist yet.
