import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { chromium } from "playwright";
const app="http://127.0.0.1:5173";
const server=spawn(process.execPath,["scripts/viewer.mjs",process.argv[2],"--live",app],{windowsHide:true});
server.stderr.pipe(process.stderr);
const ready=once(server.stdout,"data");const browser=await chromium.launch();
const page=await browser.newPage({viewport:{width:1920,height:900}});
page.setDefaultTimeout(6500);
page.on("pageerror",err=>console.log(err.message.slice(0,150)));
page.on("console",m=>{if(m.type()==="error")console.log(m.text().slice(0,100))});
try{
 const link=(await ready)[0].toString().trim();
 await page.goto(link);
 const work=page.frameLocator("#work"), left=work.frameLocator("iframe").first(),right=work.frameLocator("iframe").last();
 await right.getByText("Ask question",{exact:true}).first().waitFor();
 await left.getByText("Knowledge library",{exact:true}).first().click();
 await page.locator("#route").filter({hasText:"library"}).waitFor();
 await right.locator("h1,h2").first().waitFor();
 console.log("Synced",await page.locator("#route").innerText());
 await left.getByText("Questions",{exact:true}).first().click();
 const target=right.getByText("Ask question",{exact:true}).first();
 await target.click();
 await page.locator("textarea").fill("Set the selected button background to #008060 and its text to white.");
 await page.screenshot({path:process.env.TEMP+"/vcr-interactive.png"});
 if(process.argv.includes("--ask")){
   await page.locator("#ask").click();
   await page.waitForFunction(()=>document.querySelector("#ask").disabled===false,null,{timeout:110000});
   console.log(await page.locator("#answer").innerText());
   await page.waitForTimeout(300);assert.equal(await target.evaluate(el=>getComputedStyle(el).backgroundColor),"rgb(0, 128, 96)");
   assert.notEqual(await left.getByText("Ask question",{exact:true}).first().evaluate(el=>getComputedStyle(el).backgroundColor),"rgb(0, 128, 96)");
   await page.screenshot({path:process.env.TEMP+"/vcr-proposed.png"});
   await right.getByText("Questions",{exact:true}).last().click();
   await page.locator("textarea").fill("Make the selected text purple #800080.");
   await page.locator("#ask").click();
   await page.getByRole("button",{name:/^Edit 2 /}).waitFor({timeout:110000});
   await page.getByRole("button",{name:/^Edit 1 /}).click();
   await page.getByRole("button",{name:"Remove edit"}).click();
   await page.waitForFunction(()=>document.querySelectorAll("#layers button").length===1);
   await page.waitForTimeout(300);assert.notEqual(await target.evaluate(el=>getComputedStyle(el).backgroundColor),"rgb(0, 128, 96)");
   await left.locator("body").evaluate(el=>el.ownerDocument.defaultView.scrollTo(0,300));
   await page.waitForTimeout(300);
   const scroll=frame=>frame.locator("body").evaluate(el=>el.ownerDocument.defaultView.scrollY);
   assert.ok(await scroll(left)>0);
   assert.equal(await scroll(right),await scroll(left));
 }
 await page.getByText("History",{exact:true}).click();
 await page.frameLocator("#past").locator("img").first().waitFor();
 console.log("PASS PostAI live navigation, selection and history");
} catch(e){await page.screenshot({path:process.env.TEMP+"/vcr-error.png"});throw e}
finally {server.kill();await browser.close()}

