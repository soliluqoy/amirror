// Exercise a real local viewer without sending prompts or writing proposals.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";

export async function checkWorkbench(browser, workspace, url, env) {
  const server = spawn(process.execPath, ["scripts/viewer.mjs",workspace,"--live",url,"--source"],
    {windowsHide:true,env});
  server.stderr.pipe(process.stderr);
  const ready = once(server.stdout,"data",{signal:AbortSignal.timeout(20000)});
  const page = await browser.newPage({viewport:{width:1280,height:800}});
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(8000);
  try {
    const edits = ["page.html","theme.css"].map(file=>({
      file,before:"sample line\n".repeat(40),after:"new line\n".repeat(40)
    }));
    await page.route("**/proposals",route=>route.fulfill({json:[{
      id:"fixture",number:1,request:"Adjust the heading",route:"/",state:"pending",
      selector:"h1",reply:"Update heading and spacing.",edits,styles:{}
    }]}));
    await page.goto((await ready)[0].toString().trim());
    const work=page.frameLocator("#work");
    await work.frameLocator("iframe").last().locator("h1").waitFor();
    const grip=page.locator("#splitGrip");
    await grip.press("ArrowLeft");
    await work.locator('body[style*="45%"]').waitFor();
    assert.equal((await work.locator("iframe").first().boundingBox()).width,574);
    await grip.dblclick();
    await work.locator('body[style*="50%"]').waitFor();
    await page.locator("#pendingDiff").click();
    const drawer=page.locator("#review");
    await drawer.waitFor();
    const initial=(await drawer.boundingBox()).height;
    await page.locator("#sizeGrip").press("ArrowUp");
    const resized=(await drawer.boundingBox()).height;
    assert.ok(resized>initial);
    await page.locator("#files").selectOption("theme.css");
    const scroll=()=>page.locator("#diff").evaluate(el=>el.scrollTop);
    const pos=await scroll();
    assert.ok(pos>0);
    await page.locator("#expandCode").click();
    assert.equal((await drawer.boundingBox()).height,800);
    await page.locator("#expandCode").click();
    assert.equal((await drawer.boundingBox()).height,resized);
    assert.equal(await scroll(),pos);
    await page.locator("#close").click();
    await page.locator("#pendingDiff").click();
    assert.equal(await page.locator("#files").inputValue(),"theme.css");
    assert.equal(await scroll(),pos);
    assert.deepEqual(errors,[]);
    console.log("  [PASS] Workbench split, reset, file selection, drawer resize and restoration");
  } finally {
    await page.close();
    server.kill();
  }
}
