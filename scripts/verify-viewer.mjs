// Integration check against a local workspace that already has visual checkpoints.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chromium } from "playwright";

const workspace = process.argv[2];
if (!workspace) throw new Error("Supply a workspace with saved captures.");
const server = spawn(process.execPath, ["scripts/viewer.mjs", workspace], { windowsHide: true });
server.stderr.pipe(process.stderr);
let browser;
try {
  const link = await Promise.race([
    once(server.stdout, "data").then(([b]) => new URL(b.toString().trim())),
    once(server, "exit").then(() => { throw new Error("Launcher failed"); }),
  ]);
  browser = await chromium.launch();
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.goto(link.href);
  const images = page.frameLocator("iframe").locator("img");
  await images.first().waitFor();
  assert.equal(page.url(), link.origin + "/");
  const frame=page.frameLocator("iframe");
  const divider=frame.getByRole("slider");
  await divider.waitFor();
  assert.equal(await divider.getAttribute("aria-valuenow"),"50");
  for(const width of [960,390,1600]){
    await page.setViewportSize({width,height:940});
    assert.ok(await frame.locator("body").evaluate(b=>b.scrollWidth<=innerWidth));
    if(width===960) assert.ok((await images.first().boundingBox()).width>880);
    if(process.env.VCR_TEST_SHOTS) await page.screenshot({path:process.env.VCR_TEST_SHOTS+"/review-"+width+".png"});
  }
  await divider.press("ArrowRight");
  assert.equal(await divider.getAttribute("aria-valuenow"),"55");
  const box=await divider.boundingBox();
  await page.mouse.move(box.x+20,box.y+100);
  await page.mouse.down();
  await page.mouse.move(box.x-200,box.y+100);
  await page.mouse.up();
  assert.ok(Number(await divider.getAttribute("aria-valuenow"))<50);
  for(const name of ["Side by side","After","Diff","Split"]){
    const btn=frame.getByRole("button",{name,exact:true});
    await btn.click();
    assert.equal(await btn.getAttribute("aria-pressed"),"true");
  }
  await page.reload();
  await images.first().waitFor();
  const other = await browser.newPage();
  await other.goto(link.href);
  await other.getByText(/link has expired/).waitFor({ timeout: 4000 });
  const token = await page.evaluate(() => sessionStorage.getItem("review.session"));
  const headers = {
    Origin: link.origin, Authorization: "Bearer " + token, "Content-Type": "application/json"
  };
  const post = (pathname, overrides = {}) => fetch(link.origin + pathname, {
    method:"POST", headers:{...headers, ...overrides}, body:JSON.stringify({ workspacePath:"ignored" })
  });
  assert.equal((await post("/history", { Origin:"https://example.org" })).status, 403);
  assert.equal((await post("/history", { Authorization:"" })).status, 403);
  assert.equal((await post("/capture")).status, 404);
  const history = await (await post("/history")).json();
  assert.equal(history._meta.panelOnlyData.external, true);
  assert.ok(history._meta.panelOnlyData.data.checkpoints.length);
  assert.deepEqual(errors, []);
  console.log("PASS external viewer, scope, reload, launch expiry, origin checks and read-only routes.");
} finally {
  server.kill();
  await browser?.close();
}
