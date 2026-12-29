# Release and recovery

[Home](../README.en.md) · [简体中文](releasing.md) · [Changelog](../CHANGELOG.md)

Before a release rehearsal, record the results for P0-01 through P0-10 in the [core chat acceptance checklist (Chinese)](p0.md).

The repository keeps `private: true`. The [release workflow](https://github.com/0xWryan/rex-pi-chat/blob/main/.github/workflows/release.yml) removes it and sets `piChatChannel=stable` in the build directory. Pushes, pull requests and tags do not publish packages. Check npm availability separately.

## Rehearse

Manually run **Prepare Pi Chat release** on the intended ref with **publish** off. It runs CI, checks both lockfile versions against package.json, builds on Node.js 24 with npm-shrinkwrap.json, rehearses publication and tests an isolated global installation. Download the archive and SHA256SUMS from the release-package artifact. In the download directory run

```sh
shasum -a 256 -c SHA256SUMS
tar -tf rex-pi-chat-*.tgz
```

Review the name, version, lock, executable and guides. A rehearsal package still contacts npm when updated.

## Publish

1. Verify ownership of the npm package and Trusted Publishing for the repository, `release.yml` and the `release` environment. Keep publication disabled until these are ready.
2. Configure approval for the GitHub environment and protect version tags against unauthorized creation or movement. The workflow leaves these settings to maintainers.
3. Update package.json and package-lock.json together. Move unreleased notes into a new changelog entry. Review and merge, then create a fresh stable `vX.Y.Z` tag. Leave existing tags intact.
4. Rehearse on that tag. After review, dispatch again on the same tag with **publish** enabled. The workflow matches the tag to package.json, rebuilds, verifies the exact tagged archive against SHA256SUMS, publishes to npm and creates a GitHub Release with the archive and checksums.

## Recover

If npm succeeds but GitHub fails, download and verify the original artifacts from that run and create only the missing GitHub Release. Never republish the same npm version.

For a stable rollback, verify the target exists and run `npm install -g --ignore-scripts rex-pi-chat@X.Y.Z`. Check `pi-chat --version` and `pi-chat doctor`. The next `pi-chat update` follows latest again. Script installations follow main. Source and linked installations do not support global self-update.
