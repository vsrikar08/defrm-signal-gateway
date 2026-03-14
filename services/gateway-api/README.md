# gateway-api

Bootstrap Fastify service for the Signal Gateway project.

## Local development

```bash
pnpm install
pnpm --filter gateway-api dev
```

## Quality checks

```bash
pnpm --filter gateway-api lint
pnpm --filter gateway-api typecheck
pnpm --filter gateway-api test
pnpm --filter gateway-api build
```
