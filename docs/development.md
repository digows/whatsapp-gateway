# Develop, test and release the WhatsApp gateway

## Development and validation

```sh
pnpm format:check
pnpm typecheck
pnpm build
GATEWAY_TEST_PNPM_STORE="$OWNED_POPULATED_PNPM_STORE" \
GATEWAY_TEST_DATABASE_URL="$DISPOSABLE_RUNTIME_DATABASE_URL" \
GATEWAY_TEST_ADMIN_DATABASE_URL="$DISPOSABLE_ADMIN_DATABASE_URL" \
GATEWAY_TEST_REDIS_URL="$DISPOSABLE_REDIS_URL" pnpm test
```

`pnpm check` runs formatting, strict type checking, compilation and tests. Use an owned disposable PostgreSQL database with all migrations
and the restricted runtime role described above. Storage compatibility tests additionally require
an explicit disposable admin URL to create/drop isolated verification databases. Set `TMPDIR` to an
owned disposable directory for SQLite files and child-process checks. Tests require explicit fixture URLs;
they do not load `.env` or fall back to another database. Redis tests additionally require an explicit
owned AOF-enabled Redis 8.2 fixture; their capability scenario temporarily changes and restores that
fixture's AOF/eviction settings, so never point them at a shared/production service. Test files run
serially because that scenario mutates fixture-wide settings; explicit concurrency scenarios within
files still exercise overlapping operations. Installed-package tests need an owned populated pnpm
store and may read registries for missing consumer dependencies. Native socket I/O is controlled, so these
tests do not require QR pairing or live WhatsApp sends. There is no separate lint script.

## Qualification boundaries

No NATS transport or full WhatsApp history import is included. Live client/R2 qualification and
production deployment remain separate work; integration tests do not pair or send to real numbers.
Container and installed-consumer checks validate their stated platform and pinned package versions,
not every WhatsApp client or future framework release.

## Versioning and releases

The repository, runtime, contracts and Chat Adapter share the version in the repository manifest.
Git tags use `v<version>`; GHCR publishes the version, its moving major alias, and `latest`. Release 2.0.0 remains the original ARM64 artifact. New publications qualify both
native architectures before assembling their shared image tag. Pin the version or, for immutable
deployments, the image digest reported in the GitHub Release. The SHA image tag identifies its source commit.
Major and latest aliases can move on subsequent stable releases.

Package SemVer is independent of the wire protocol (`apiVersion: "1"`) and database schema (11).
Release 2.0.3 does not change either identifier or imply that the proposed Mastra durable consumer
binding is complete. Its measured native-framework limitations remain documented below and in the
[owning use case](../docs/use-cases/gateway-core.md).

Maintainers update all four manifests together, add release notes under `docs/releases/<version>.md`,
and run `pnpm release:check`. After review, push the accepted main commit and create an annotated tag
on that exact commit:

```sh
git tag -a v4.7.0 <accepted-commit> -m 'WhatsApp Gateway 4.7.0'
git push origin main
git push origin v4.7.0
```

The tag workflow rejects mismatched versions, lightweight tags and commits outside main. It runs
the configured checks, validates compiled consumer packages, smoke-tests the image and verifies
its version/revision labels before publication. It then publishes the stable GitHub Release with
the exact consumer archives and checksums. Never move a released tag or replace release assets;
use a new patch version for corrections. No npm registry publication is performed.
