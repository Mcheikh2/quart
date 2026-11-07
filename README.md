# Quart

Time-tracking SaaS. A pnpm monorepo.

## Layout

- `packages/shared` - `@quart/shared`: code shared by every app (constants, types, rules)
- `apps/web` - the web app (added in a later task)
- `docs/` - design direction

## Getting started

Requires Node 20+ and pnpm 9.

```sh
pnpm install
pnpm test        # runs every package's tests
pnpm typecheck   # runs tsc --noEmit in every package
```

