---
name: add-mcp-tool
description: Add a new read-only MCP tool to tv-mcp end to end, from the TMDb or EPG call through registration, tests, README, smoke case and npm run check.
---

# Add an MCP tool

Use this when adding a tool to one of the modules in `src/tools/`, or a new tool module. Read
`CLAUDE.md` first: the read-only, secret and lean-output rules there are not optional.

## 0. Check it fits

Every tool only reads: GETs to TMDb v3 (`context.tmdb.get`) or reads from the EPG store
(`context.epg`). No TMDb account, session, rating, list or auth endpoints, ever. If the tool
would need one, stop and ask.

Check no existing tool already answers the question with a parameter. Prefer a new input on an
existing tool over a near-duplicate tool: the model has to choose between them from descriptions.

## 1. Fixtures first

- **TMDb:** take a recorded answer from the TMDb Swift package
  (`github.com/adamayoung/TMDb`, `Tests/TMDbTests/Resources/json`) or the OpenAPI spec, trim it
  to what the tool reads (a few list items), and save it under `test/fixtures/tmdb/<name>.json`.
  There is no TMDb token in cloud sessions, so never plan on recording a live answer there.
- **EPG:** cut a small real slice of the live EPG (`https://epg.adam-young.co.uk`) into
  `test/fixtures/epg/`. Keep files small; a real day file is ~7 MB.

## 2. Tests (`test/tools/<module>.test.ts`)

Use `connect()` from `test/tools/harness.ts` and set fixtures on `tmdb.state.fixtures` keyed
`'GET /3/<path>'`. Cover:

- the result shape (`structuredContent`), including `attribution: JUSTWATCH_ATTRIBUTION` when
  the result has watch-provider data and `asOf` for live TV;
- the exact TMDb requests (`tmdb.state.requests`, with query strings) and that a repeat call is
  served from cache (`tmdbCalls` 0 in the audit line);
- error paths: not found, invalid input (an unknown provider/genre/channel name lists the closest
  matches), 429 (`tooManyRequests`), EPG unavailable;
- `expectNoSecrets([...lines, JSON.stringify(result)])` in every test that calls the tool.

Run just your area while iterating: `npx vitest run test/tools/<module>`.

## 3. Register the tool (`src/tools/<module>.ts`)

```ts
server.registerTool(
  'verb_noun',
  {
    title: 'Short title',
    description:
      'What it returns. Use for "example question?", "another one?". ' +
      'Not for <neighbouring case> (use <sibling_tool>).',
    inputSchema: z.object({ type: mediaTypeInput, region: regionInput, page: pageInput }),
    annotations: READ_ONLY,
  },
  (args) =>
    runTool(context, 'verb_noun', async () => {
      const result = await cached(context, 'kind', `key:${every}:${input}`, async () =>
        parse(Schema, await context.tmdb.get('3/path', { query })),
      );
      return jsonResult(data, { count, tmdbCalls: tmdbCalls(result) });
    }),
);
```

- Reuse the shared inputs in `src/tools/shared.ts`; `.describe()` every field and bound every
  string, array and number.
- Validate ids with `id()` before they go into a path; user text only goes in query parameters.
- Titles go out through `titleSummary()`, airings in the `Airing` shape with `londonIso()`. A
  result with titles, people or airings carries `images: imagesBlock((await
imageSizes(context)).sizes)` once and appends `IMAGES_NOTE` to its description. Keep a page
  under 10 KB. Optional fields are omitted, not null (image paths and URLs are the exception).
- Audit `details` are counts and `tmdbCalls`, never queries or ids.
- A new module goes in `src/tools/index.ts`; module order is README order.
- A tool that lists titles should consider taking `...myServicesInputs` and answering through
  `filteredPage` / `filteredResult` (`src/tools/myServices.ts`), like trending and search.
- Time inputs go through `parseWhen` / `parseDay` (`src/epg/clock.ts`), so every tool takes
  the same formats ("tomorrow 9pm", "friday 20:00").
- If the tool changes what the server can do overall, check the instructions in
  `src/mcp/server.ts` still read true.

## 4. README and smoke

- Add a row to the tools table in `README.md`, in registration order, and bump the tool count in
  `test/readme.test.ts`.
- Add one real call for the tool to `CASES` in `scripts/smoke.ts`, in the same order. The smoke
  run fails if a registered tool has no case.

## 5. Gate

```sh
npm run format && npm run check
```

All of it must pass before you push (CI runs the same on Node 22 and 24). If you can reach TMDb
with a real token (usually only on the developer's own machine), also run the
`tv-smoke-test` skill with `npm run smoke -- <tool> '<json args>'`. In the PR, list the new
tool, say `npm run check` passed, and say whether it was smoke-tested against real TMDb.
