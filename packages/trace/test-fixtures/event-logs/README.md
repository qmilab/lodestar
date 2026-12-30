# Event logs written by old releases

Each `<version>/` directory holds a log written by the **published**
`@qmilab/lodestar-*` packages at that version (all on zod 3.25.76), and what that
release's own reader and `projectChain` made of it (`expected.json`).
`src/old-version-logs.test.ts` holds the current code to them.

**Do not edit or regenerate an existing fixture to make a test pass.** The files
stand for logs people already have on disk. If the test fails, the reader broke.
Add a directory when a new release is worth pinning.

The log covers completed, granted, denied and held actions, claims, evidence and
beliefs, plus three lines that a stricter schema would refuse:

- an `agent.note` with **no `payload` key** (`ctx.emit(type, undefined)`; JSON
  drops the key),
- a timestamp whose offset has no colon (`+0530`),
- a timestamp with no seconds (`23:59Z`).

## Adding one

In an empty scratch directory outside this repo:

```bash
V=0.6.0
bun init -y && bun add --ignore-scripts zod \
  @qmilab/lodestar-{core,event-log,trace,guard,adapter-filesystem,adapter-git}@$V
cp <repo>/packages/trace/test-fixtures/event-logs/generate.ts .
mkdir project && cd project && git init -b main . && echo '# Fixture project' > README.md
git add . && git commit -m init && cd ..
bun generate.ts "$PWD/project" "$PWD/out"
```

Copy `out/` to `<version>/`, and check that it holds no local paths or names.
