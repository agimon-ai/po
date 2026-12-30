# Live routed browse hook smoke test

This extension is selected by the checkout's opt-in `hook-browse-smoke` test preset. It only acts on a specific field and two values on a loopback fixture. The routed hook captures a real snapshot and JPEG through `po/browse`, checks that its own fill is refused, and passes the JPEG and an inline rule to `po/lint-review`.

1. Build with `pnpm exec nx build @agimon-ai/po-test-hook-browse`, run `po sync --environment test`, then reload the test host. Select `hook-browse-smoke` in the test session (or start it with `po --environment test --preset hook-browse-smoke`). Use an image-capable review model.
2. Start a loopback-only fixture from the repository root:

   ```sh
   node -e 'require("node:http").createServer((req,res)=>{if(req.url!=="/po-hook-browse"){res.writeHead(404).end();return;}res.setHeader("Content-Type","text/html; charset=utf-8");res.end("<!doctype html><title>Po smoke test</title><h1>Po hook browse smoke fixture</h1><label>Fixture field <input name=po-hook-browse></label>");}).listen(43973,"127.0.0.1")'
   ```

3. In the same Po test session, execute:

   ```ts
   const launch = await browser.launch({
     mode: 'playwright',
     browserType: 'chromium',
     headless: true,
     url: 'http://127.0.0.1:43973/po-hook-browse',
   });
   const { pageId } = typeof launch === 'string' ? JSON.parse(launch) : launch;
   try {
     const field = browser.page.getByLabel('Fixture field');
     const fill = (value: string) => browser.fill({ pageId, label: 'Fixture field', value });
     const refusal = await fill('po-hook-browse-smoke-block').then(
       () => '',
       (error: unknown) => String(error),
     );
     if (!refusal.includes('[po-hook-browse-smoke-forbidden]')) throw new Error(`Expected a lint finding: ${refusal}`);
     if ((await field.inputValue()) !== '') throw new Error('Blocked fill changed the page');

     const result = await fill('po-hook-browse-smoke');
     if (!result.includes('fill refused, lint reviewed')) throw new Error(`Hook did not pass: ${result}`);
     if ((await field.inputValue()) !== 'po-hook-browse-smoke') throw new Error('Clean fill did not persist');
     return { refusal, result };
   } finally {
     await browser.closePage({ pageId });
   }
   ```

4. Stop the fixture server. The hook's screenshot is saved under the session's `screenshots` artifacts folder.

A pass needs both outcomes: the blocked value reports `[po-hook-browse-smoke-forbidden]` and leaves the field empty; the clean value reports `fill refused, lint reviewed` and stays in the field. `po-hook-browse-smoke FAIL:` means the hook could not complete its checks, not that lint rejected the value. Check the fixture URL and heading first, then the missing-service, JPEG, or review error named in the refusal. A launch or field lookup failure before those messages is also not a lint refusal. This smoke test is not verified live here.
