# Contributing to Arsenale

Thanks for helping. Arsenale is two things, and changes to each work a little differently.

## The standard

[docs/SPEC.md](docs/SPEC.md) and the models in [packages/spec](packages/spec) define the
building blocks and their rules. Changes here affect every implementation, so:

- Open an issue describing the problem first, with an example of the workflow it blocks.
- Change the Zod models in `packages/spec/src`, then run `bun run schemas` to regenerate
  `spec/schemas`. A test fails if the committed schemas are out of date.
- Update `docs/SPEC.md` in the same change.
- Keep the review rules in `packages/spec/src/review.ts` pure functions with no I/O, so other
  implementations can port them and check against the tests.

## The server

[packages/server](packages/server) is the reference MCP server. Pull requests are welcome for
bugs, storage adapters (the `Storage` interface in `src/storage/types.ts`), model providers
(`LLMProvider` in `src/providers/types.ts`) and tools.

- Every rule lives in the engine (`src/engine.ts`); MCP tools in `src/mcp.ts` stay thin.
- Add a test for each behaviour change. Engine tests use in-memory SQLite and a scripted model
  (`test/helpers.ts`); MCP tests drive the server through a real MCP client.

## Defaults

The built-in personas, delegate templates and review policies in [defaults](defaults) are plain
YAML and markdown. Improvements to them, and new personas, are welcome.

## Before you open a pull request

```sh
bun install
bun run typecheck
bun test packages
```

By contributing you agree that your contributions are licensed under the Apache License 2.0.
