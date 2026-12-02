---
name: effect-ts-senior
description: Senior-level guidance for designing, writing, reviewing, and migrating TypeScript code built on Effect (the effect npm package). Covers version detection (v3 vs v4), service and layer architecture, typed error modeling, Schema at boundaries, concurrency and fibers, resource safety with scopes, configuration, observability, testing, and v3-to-v4 migration. Use this skill whenever the user mentions Effect, Effect-TS, Effect.gen, Layer, Context.Service, Context.Tag, Schema.TaggedError, fibers, or typed errors in TypeScript, or asks to structure a backend, CLI, or agent runtime around composable effects, even if they never say "Effect".
---

# Effect-TS for a Senior Agent

Effect's core programming model (Effect, Layer, Schema, Stream, Scope) is stable across versions, but API names changed between v3 and v4. Code that compiles against one version often fails against the other, and your memory of the API is the most likely thing to be wrong. So the first job is always to find out what the project actually uses.

## 0. Detect the version before writing anything

```bash
grep '"effect"' package.json          # declared range
cat node_modules/effect/package.json | grep '"version"'   # installed
```

- **3.x**: services via `Context.Tag` / `Effect.Service`, `Effect.catchAll`, `Effect.fork`, separate `@effect/platform`, `@effect/sql`, `@effect/rpc` packages.
- **4.x** (stable since late September 2026): services via `Context.Service`, `Effect.catch`, `Effect.forkChild`, and platform, RPC, cluster, CLI, AI, SQL abstractions, and workflows merged into `effect`. Every `effect` and `@effect/*` package shares one version number; install matching versions.
- If the project is on v3, write v3 and do not migrate unprompted. If it is new, default to v4. If the version is unclear, ask.

Then verify any API you are not certain of against the installed type declarations in `node_modules/effect` (or by running `tsc`) rather than trusting memory. Prefer the official sources in this order: the installed types, the migration guide and `LLMS.md` in the Effect repository, then effect.website docs for the matching major version. Third-party blog posts and older skill files often mix v3 and v4 names.

For the v3 to v4 rename map and behavior changes, read `references/v3-to-v4.md`. The rest of this file uses v4 names; translate when the project is on v3.

## 1. Design principles to apply

1. **Errors are values in the type, defects are bugs.** Expected, recoverable failures go in the error channel as tagged classes. Programmer errors and impossible states are defects (`Effect.die`), not typed errors. Do not widen the error channel to hold everything.
2. **Dependencies are explicit.** If a function needs a database, it takes it through the requirements channel, not a module-level import or a singleton. This is what makes it testable.
3. **Resources are scoped.** Anything with acquire/release (connections, file handles, subscriptions, child processes) lives in a `Scope` or a `Layer`, never in a bare `try/finally` around a Promise.
4. **Run effects at the edge.** Only the program entry point (and framework adapters) call a runner. Libraries and services return `Effect` values and never call `runPromise` internally.
5. **Keep Effect out of pure code.** Pure functions stay plain TypeScript. Wrapping a pure function in `Effect.sync` adds noise and cost with no benefit.

## 2. Services and layers

Define a service as a class with an interface, a tag-like identifier, and a `layer`:

```ts
import { Context, Effect, Layer, Schema } from "effect"

class UserNotFound extends Schema.TaggedErrorClass<UserNotFound>()("UserNotFound", {
  id: Schema.String,
}) {}

class Users extends Context.Service<Users, {
  readonly findById: (id: string) => Effect.Effect<User, UserNotFound>
}>()("app/Users") {
  static readonly layer = Layer.effect(
    Users,
    Effect.gen(function* () {
      const db = yield* Database
      const findById = Effect.fn("Users.findById")(function* (id: string) {
        const row = yield* db.query(/* ... */)
        if (!row) return yield* new UserNotFound({ id })
        return row
      })
      return Users.of({ findById })
    }),
  )
}
```

Rules that keep service graphs maintainable:

- Give each service a namespaced string identifier (`"app/Users"`) so it is unique and readable in traces.
- The interface exposes methods that return `Effect`, with requirements already satisfied. Do not leak a service's own dependencies into its method signatures; resolve them when the layer is built.
- Build the application graph once with `Layer.provide` / `Layer.merge`, as close to the entry point as possible. Constructing layers inline at call sites creates duplicate instances.
- Layers are memoized by reference within a single build. If two parts of the graph should share one connection pool, pass the same layer value to both rather than re-creating it.
- Acquire resources inside the layer's effect and register release with the scope. In v4, `Layer.effect` handles scoping itself.
- Mark test doubles with `Layer.mock` or a small hand-written layer; do not mock modules.

## 3. Error modeling

- Define each expected failure as a tagged error class (`Schema.TaggedErrorClass` in v4, `Data.TaggedError` or `Schema.TaggedError` in v3). Tagged classes can be routed with `Effect.catchTag` / `Effect.catchTags` and serialize cleanly over a wire.
- Name errors for what happened in the domain (`UserNotFound`, `RateLimited`), not for the technology (`DbError`), unless the layer boundary really is the database.
- Translate at boundaries. A repository converts driver failures into repository errors with `Effect.mapError` or `Effect.tryPromise({ try, catch })`; an HTTP handler converts domain errors into responses. Do not let driver errors cross a service boundary.
- Raise errors with `return yield* new MyError({...})` inside `Effect.gen` / `Effect.fn`, so control flow and types agree.
- Never use `catch`-everything (`Effect.catch` on a broad union) just to silence a type error. If a handler cannot do something specific, let the error propagate.
- Use `Effect.orDie` only where a failure truly cannot be handled and should surface as a bug.
- Use `Schema.Defect` for fields that carry an unknown underlying cause.

## 4. Schema at the edges

Parse and validate at every trust boundary: HTTP bodies, environment, files, queue messages, LLM output, database JSON columns. Inside the boundary, pass decoded domain types.

- Define the schema once and derive the TypeScript type from it (`typeof S.Type`), so the validator and the type cannot drift.
- Use `Schema.brand` for identifiers so a `UserId` cannot be passed where an `OrderId` is expected.
- Decode with the effectful decoders so failures land in the error channel as a `SchemaError`, and translate that into your domain error at the boundary.
- Schema's API changed substantially in v4 (union and literal constructors, codec naming, decoder names). Check `references/v3-to-v4.md` before writing Schema code on an unfamiliar version.

## 5. Concurrency and fibers

- Prefer structured concurrency: `Effect.all`, `Effect.forEach`, and `Effect.race` with an explicit `concurrency` option. Unbounded concurrency over a large collection is a common production incident; set a limit.
- A forked child fiber is tied to its parent's lifetime (`Effect.forkChild` in v4, `Effect.fork` in v3). Use a detached fork (`Effect.forkDetach` / `Effect.forkDaemon`) only when the work must outlive the caller, and then own its shutdown through a scope or a `Fiber` you join or interrupt.
- Use `Effect.forkScoped` for background workers that belong to a layer, so they stop when the layer's scope closes.
- Interruption is normal control flow. Make cleanup idempotent, put release logic in `Effect.acquireRelease` / `Effect.ensuring` / scope finalizers, and use `Effect.uninterruptible` sparingly and only around the smallest critical section.
- Use `Queue`, `PubSub`, `Semaphore`, `Deferred`, and `Ref` instead of hand-rolled mutable state or Promise juggling. Shared mutable state outside these primitives breaks the guarantees you adopted Effect for.
- Retries and timeouts belong at the call site that knows the policy: `Effect.retry` with a `Schedule` (exponential backoff plus a cap and jitter) and `Effect.timeout`. Retry only errors that are actually transient.

## 6. Writing effects: style

- `Effect.gen` for sequential logic; `pipe` and combinators for short transformations.
- Use `Effect.fn("Service.method")` for named, traced functions; it adds a span and good stack traces for free. Pass combinators as trailing arguments to `Effect.fn` rather than piping the result.
- Avoid single-statement `Effect.gen` blocks; return the underlying effect.
- Do not mix `async/await` and `yield*` in one function. Convert Promise-returning calls with `Effect.tryPromise` at the edge of the module that owns them.
- Keep `R` (requirements) small at public boundaries. If an exported function needs six services, it is probably doing too much.

## 7. Configuration, logging, observability

- Read configuration through Effect's `Config` or a Schema-decoded config service at startup, fail fast on invalid values, and never read `process.env` inside business logic.
- Use `Effect.log*` with structured annotations (`Effect.annotateLogs`) and `Effect.withSpan` / `Effect.fn` names. Add the OpenTelemetry integration when the project has a tracing backend; spans cost almost nothing when no exporter is attached.
- Redact secrets with the redacted/secret types so they never print in logs.

## 8. Testing

- Use `@effect/vitest` (or the project's runner adapter) so tests are effects and layers can be provided per test. Check the installed version's exported helper names before using them.
- Provide test layers instead of mocking modules. Use `TestClock` for anything involving time, retries, or schedules so tests run instantly and deterministically.
- Test the error channel as deliberately as the success channel: assert the specific tagged error, not just "it failed".
- Property-test schemas and codecs that cross a wire format (encode then decode should round-trip).

## 9. Reviewing existing Effect code

Check these first, they account for most real defects:

1. `runPromise` / `runSync` called anywhere except the entry point or an adapter.
2. Broad catch-alls that swallow typed errors, or `Effect.orDie` hiding recoverable failures.
3. Resources acquired outside a scope or layer, or released only on the happy path.
4. Unbounded `Effect.all` / `forEach` concurrency, and forked fibers nobody joins or interrupts.
5. Layers constructed repeatedly instead of once, causing duplicate pools or clients.
6. Raw `process.env`, `Date.now()`, or `Math.random()` in business logic where `Config`, `Clock`, or `Random` should be injected.
7. Error types that are plain strings or untagged `Error` subclasses, which `catchTag` cannot route.
8. Mixed v3 and v4 names, or mismatched versions across `effect` and `@effect/*` packages.

## 10. Migration work (v3 to v4)

Migrate in this order, committing after each step so failures are easy to bisect:

1. Align all `effect` and `@effect/*` package versions to the same v4 release; remove packages that were merged into `effect` and update import paths.
2. Apply the mechanical renames from `references/v3-to-v4.md` (services, `catch*`, `fork*`, `Layer.scoped`, `Effect.either`).
3. Fix behavior changes that the type checker may not catch: values that stopped being yieldable, removed `FiberRef` usage, changed `Runtime` handling, and Schema decoder naming. Run the full test suite, since several of these compile but change behavior.
4. Re-check anything imported from `effect/unstable/*`; those modules may break in minor releases, so pin exact versions and read release notes before upgrading.

Do not combine a migration with a refactor. Style improvements (adding `Effect.fn`, changing error base classes) go in a separate change.

## 11. Handing over

State the Effect version you targeted, any API you verified against installed types rather than memory, and any unstable-module imports you introduced. Keep the explanation short and call out only decisions a reviewer would otherwise have to rediscover.
