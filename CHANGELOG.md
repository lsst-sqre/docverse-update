# Change log

<!-- scriv-insert-here -->

<a id='changelog-2.0.0'></a>
## 2.0.0 (2026-12-07)

### Backwards-incompatible changes

- The action now authenticates with GitHub Actions OIDC and the `token` input is removed. On each run the action requests an ID token from GitHub and exchanges it with Gafaelfawr for a short-lived token with the `exec:docverse` scope, following [SQR-120](https://sqr-120.lsst.io), so no Gafaelfawr token is stored in repository secrets. To migrate, remove `token` from the step, grant the job `id-token: write` (if the step is in a reusable workflow, on the job that calls it as well), and make sure the repository has a GitHub project registered in the environment's Gafaelfawr with the `exec:docverse` scope and a bot user that holds the `uploader` role on the Docverse organization. A `token` input that is still set is ignored with a warning.

### New features

- The action locates Gafaelfawr through the environment's Repertoire service discovery document (`/repertoire/discovery` on the origin of `base-url`), so it follows Gafaelfawr if its API moves. If discovery is unavailable or does not list Gafaelfawr, it falls back to `/auth/api/v1` on that origin.
- The Gafaelfawr token is renewed during a long run. If the action is still waiting on a build when the token is about to expire, it repeats the exchange, so `wait-timeout` can be longer than the lifetime of the token.
- Authentication failures explain what to fix. The step reports a missing `id-token: write` permission, a repository with no matching GitHub project registered in Gafaelfawr (including the repository, workflow, ref, and environment that Gafaelfawr saw in the ID token), a project that does not grant `exec:docverse`, and an environment where the token exchange is not enabled.
- A `base-url` that is not an HTTP(S) URL is rejected with a message naming the input, rather than failing later with an unhandled error.

<a id='changelog-1.1.0'></a>
## 1.1.0 (2026-11-03)

### New features

- Build caches and VCS metadata are never uploaded. The tarball now omits any path whose name is one of `.doctrees`, `.buildinfo`, `.git`, `__pycache__`, `.pytest_cache`, `.ipynb_checkpoints`, `.DS_Store`, `Thumbs.db`, `.hg`, or `.svn`, at any depth, and the step log reports how many entries were excluded. The list mirrors the Docverse Python client's `EXCLUDED_PATH_NAMES` (lsst-sqre/docverse#853). Docverse 1.0.0b14 and later also strip these on ingest; filtering in the action keeps the bytes from leaving the runner. A directory that contains nothing but excluded paths is refused as an empty upload.

### Other changes

- The `Release` workflow no longer runs `scriv collect` itself. Collecting the changelog entry into `CHANGELOG.md` is now a documented prerequisite of tagging a release, and the workflow fails if uncollected fragments remain in `changelog.d/` or `CHANGELOG.md` has no non-empty section for the tagged version. The floating `vX` tag is only updated after these checks pass.

<a id='changelog-1.0.0'></a>
## 1.0.0 (2026-10-20)

### New features

- Initial release of `lsst-sqre/docverse-upload`, a native JavaScript (Node 24) GitHub Action that uploads a built documentation directory to [Docverse](https://github.com/lsst-sqre/docverse). The action tars the directory, creates a build, uploads the tarball to the presigned URL, marks the build as uploaded, and then polls the build-processing job and each `publish_edition` job until the editions are live. Built against the Docverse 1.0.0b11 API; requires a Docverse server at 1.0.0b1 or later.
- Builds are annotated with GitHub Actions provenance automatically. The build's `git_ref` defaults to `$GITHUB_HEAD_REF` on `pull_request` events and `$GITHUB_REF_NAME` otherwise, which is what Docverse uses to scope PR-preview editions.
- Optionally posts (and updates in place) a pull request comment linking to the updated editions when a `github-token` with `pull-requests: write` is provided. On `push` events the comment goes to every open PR for the branch.
- `completed_with_errors` is treated as success with a warning annotation per failed edition; publish failures and timeouts also warn rather than failing the step. Gate downstream steps on `job-status` and `publish-status` for strict behavior.
- Inputs: `org`, `project`, `dir`, and `token` (required); `base-url` (default `https://roundtable.lsst.cloud/docverse/api`), `git-ref`, `alternate-name`, `wait` (default `true`), `wait-for-publish` (default `true`), `wait-timeout` (seconds, default `1800`), `github-token`, and `comment-on-pr` (default `true`).
- Outputs: `build-id`, `build-url`, `published-url` (the primary updated edition: the one tracking the build's `git_ref`, else `main`, else first by slug), `job-status`, `publish-status` (`published`, `failed`, `timed-out`, or `skipped`), and `editions-json` (array of `slug`, `title`, `kind`, `published_url`, `publish_status`).
