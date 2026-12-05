# TODO

## Release setup
- [ ] Add a git remote and push (`git remote add origin <url> && git push -u origin main`). The workflows and changesets config assume `krasl/krasl` on GitHub.
- [ ] Add repository secrets for `.github/workflows/release.yml`:
  - [ ] `NPM_TOKEN`: npm automation token with publish access to the `@krasl` scope
  - [ ] `OVSX_PAT`: Open VSX token
- [x] VS Code Marketplace trusted publishing (OIDC) for publisher `krasl`; no token needed.
- [ ] Set GitHub Pages to "GitHub Actions" (Settings → Pages) for `.github/workflows/docs.yml`.
- [ ] Create the `@krasl` npm org and the `krasl` Marketplace publisher if they don't exist yet.
