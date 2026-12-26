# Releasing agent-mesh

For the next session that releases this package. Follow the steps in this order.

## Why the order matters

0.4.8 (2026-12-25) was published without `files-send.mjs`. The file was not in
`package.json` `files`, so `mesh` could not start ("Cannot find module …/files-send.mjs").
The unit tests import from the repo, so they could not see the gap. It was `latest` for about
8 minutes before `latest` went back to 0.4.7, and 0.4.9 fixed it. The test
"package: every local module that a packaged file imports is in package.json files" now
catches this case. The tarball check below catches the rest.

## Steps

1. `git fetch && git status -sb`: the tree is clean, and the release branch contains
   origin/main.
2. `nice npm test`: all tests pass.
3. **Check the tarball before publishing.** Do this before any push or publish:
   ```bash
   T=$(mktemp -d)
   npm pack --pack-destination "$T"
   mkdir "$T/inst" "$T/home"
   cd "$T/inst"
   echo '{"private":true}' > package.json
   npm install --no-audit --no-fund "$T"/decentnetwork-agent-mesh-*.tgz
   HOME="$T/home" DECENT_PEER_HOME="$T/home/.dp" ./node_modules/.bin/mesh help
   HOME="$T/home" DECENT_PEER_HOME="$T/home/.dp" ./node_modules/.bin/mesh send-file SomeFriend "$T/no-such-file"
   ```
   - `mesh help` must exit 0 and list `send-file`.
   - `mesh send-file` with a file that does not exist must print the usage error
     `not sent: file not found: …` and exit 1. Nothing is queued.
   - Always use a throwaway `HOME` / `DECENT_PEER_HOME`. Never import `peerd.mjs` or
     `node.mjs` to "check" them: they start a daemon on whatever home they find.
   - `npm run test:install` is the full live check. It creates two new identities on the
     live network, so run it only when that is allowed.
4. Push main and the tag (`vX.Y.Z`), then `npm publish`.
5. **The same check from npm.** In a new empty folder, `npm install
   @decentnetwork/agent-mesh@X.Y.Z` (wait until `npm view … dist-tags.latest` shows it).
   Then run the same `mesh help` and `mesh send-file` checks. If either fails:
   `npm dist-tag add @decentnetwork/agent-mesh@<previous> latest` at once, then fix it
   and release as a new version.
6. Only now update daemons: this Mac's own pm2 `peerd` first, then the others. Each restart
   gets a row in decent-hq's `ops/events.md`.

A broken version stays published. Mark it with `npm deprecate
@decentnetwork/agent-mesh@X.Y.Z "<what is wrong>; use <fixed version>"`.
