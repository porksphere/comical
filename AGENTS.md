# Comical core

The platform-agnostic runtime behind the app: the bridge contract, the core, the hosts, the CLI
(`@comical/*`). The same core runs unchanged on desktop, web, iOS and Android. The app is a
separate repo, `comical-app`, which pins this one as a submodule at `external/comical`.

## Commands

```bash
bun install
bun run build          # first on a fresh clone: tests load bridges/*/dist, which is gitignored
bun run typecheck
bun test               # or scoped: bun test packages/host-server
bun run check:readme   # README's package table must match packages/*
bun run build:native   # after any change to host-native or the Swift / Kotlin contexts
```

Without `bun run build`, every test that loads a bridge fails. That is a missing build, not a
broken branch.

## Constraints

- **Core stays platform-agnostic.** `@comical/core` and `@comical/contract` import no `fs`,
  `process`, sockets, `fetch` or DOM. Platform access goes through `HostCapabilities` only.
- **Hosts stay minimal.** A host implements `HostCapabilities` and a `BundleEvaluator`. Don't add
  work a host must repeat on every platform.
- **Presentation is data.** A feature that would need per-client rendering logic, or a transform
  on the server, becomes a typed, zod-validated value in the contract that each client draws with
  its own primitives (`Page.thumbnail` is the model).
- **Contract changes are additive.** A new optional field or union variant, validated at the
  boundary. Never a changed shape.
- **Bun stays at the edges.** `Bun.*` only in `scripts/`, `packages/host-server/src/server.ts`,
  `packages/cli` and `packages/testkit`. Everything else runs under plain Node and Hermes.
- **Node-free barrels.** The root exports of `contract`, `core`, `registry`, `host-rn` and
  `host-server/router` never reach `node:fs` or `node:path`. Node-bound code goes under a subpath
  (`@comical/registry/node`, `@comical/host-server/host`).
- **Source-agnostic.** The runtime loads bridges as data and ships only example ones. Nothing
  here names where content comes from (a site, service, publisher or group, a domain, or anything
  captured from one), in code, tests, fixtures, docs, commit messages or pull requests. Other apps
  aren't named either: describe the behaviour, not whose it is. The exceptions are the
  integrations the project publishes itself (self-hosted library servers and trackers), the
  platforms and libraries this is built on, and licence notices. Fixtures use the testkit's
  public-domain library. When a task seems to need a name, write the general case and ask.

## Native hosts: a capability change touches all of these

1. `@comical/contract`, and `@comical/core` if the gate changes.
2. `packages/host-native/src/entry-jsc.ts` and `entry-quickjs.ts`.
3. `ComicalBridgeContext.swift` and `ComicalBridgeContext.kt`, and the tracker contexts if it
   applies to trackers.
4. `bun run build:native`. The harness is a gitignored asset that nothing else rebuilds.
5. In `comical-app`: mirror any `host-android` Gradle dependency change in its Expo module, and
   make a fresh dev-client build.

## Tests

A change to `packages/*` or `bridges/*` comes with tests in that package's `test/`. A new public
API gets a happy path and an error case. `host-server` tests are HTTP tests against the real
router: copy the setup from a file in `packages/host-server/test/`.

## Reaching the app

A change to `core`, `contract`, `runtime`, `library`, `registry` or `host-rn` reaches the app only
once it is pushed here and the `external/comical` pointer is bumped in `comical-app`. Changes to
`host-server` or the CLI alone don't need the bump.
