import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";

const plugin = path.resolve(process.argv[2] ?? "plugin");
const config = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json")));
const server = config.mcpServers.visual_change_review;
const { LocalVcrService } = await import(pathToFileURL(path.join(server.cwd,"packages/service/dist/index.js")));
const temp = fs.mkdtempSync(path.join(os.tmpdir(),"vcr-review-"));
const workspacePath = path.join(temp,"example");
fs.mkdirSync(workspacePath);
const storeDir = path.join(temp, "store");
const pipePath = process.platform === "win32" ? "\\\\.\\pipe\\vcr-test-" + randomUUID() : path.join(temp,"vcr.sock");
const env = {...process.env, VCR_STORE_DIR:storeDir, VCR_PIPE_PATH:pipePath};
const client = new Client({name:"vcr-panel-test",version:"1.0"},{capabilities:{}});
let service = new LocalVcrService({storeDir,pipePath});
let caption = "First button";
let posts = 0;
const app = http.createServer((req,res) => {
  if (req.method !== "GET") posts++;
  res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
  res.end('<!doctype html><style>button{font-size:26px;padding:18px}</style><h1>Review fixture</h1>' +
    '<button id="cta">' + caption + '</button><p data-vcr-private>DO_NOT_ATTACH</p>' +
    '<script>fetch("/write",{method:"POST"}).catch(()=>{})</script>');
});

async function tool(name,args={}) {
  const result = await client.callTool({name, arguments:args});
  assert.ok(!result.isError, result.content?.[0]?.text?.slice(0,250));
  return result;
}
let browser;
try {
  await new Promise(resolve=>app.listen(0,"127.0.0.1",resolve));
  const url = "http://127.0.0.1:" + app.address().port + "/";
  await service.start();
  await client.connect(new StdioClientTransport({command:server.command,args:server.args,cwd:server.cwd,env}));
  const open = await tool("vcr_open_panel",{workspacePath});
  assert.equal(open._meta.panelOnlyData.data.checkpoints.length,0);
  assert.ok(!JSON.stringify(open).includes(service.bridgeToken));
  for (const bad of ["https://example.com",url+"?access_token=private","file:///C:/"]) {
    const error = await client.callTool({name:"vcr_capture",arguments:{workspacePath,url:bad}});
    assert.ok(error.isError);
  }
  const panel = await client.readResource({uri:"ui://vcr/panel.html"});
  const html = panel.contents[0].text;
  assert.ok(!html.includes("proj_checkout_demo"));
  browser = await chromium.launch();
  const page = await browser.newPage({viewport:{width:800,height:880}});
  page.setDefaultTimeout(18000);
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  let attached = "", opened = "";
  await page.exposeFunction("host", async (method,params) => {
    if (method === "ui/initialize") return {protocolVersion:params.protocolVersion,hostCapabilities:{}};
    if (method === "tools/call") return tool(params.name,params.arguments);
    if (method === "ui/update-model-context") { attached = params.content[0].text; return {}; }
    if (method === "ui/open-link") { opened = params.url; return {}; }
    throw new Error("Unexpected request " + method);
  });
  await page.setContent('<iframe title="review" style="width:100%;height:850px;border:0"></iframe>');
  await page.evaluate(({html,open})=>{
    const frame = document.querySelector("iframe");
    const send = msg => frame.contentWindow.postMessage({jsonrpc:"2.0",...msg},"*");
    window.addEventListener("message",async e=>{
      const {method,id,params}=e.data;
      if(method==="ui/notifications/initialized") return send({method:"ui/notifications/tool-result",params:open});
      if(!id) return;
      try { send({id,result:await window.host(method,params)}); }
      catch(err){ send({id,error:{message:String(err)}}); }
    });
    frame.srcdoc=html;
  },{html,open});
  const ui=page.frameLocator("iframe");
  const button=name=>ui.getByRole("button",{name,exact:true});
  await ui.getByText("No snapshots yet").waitFor();
  await ui.getByLabel("Development URL").fill(url);
  await button("Capture & monitor").click();
  await ui.getByText(/Same checkpoint/).waitFor();
  caption="Updated button";
  await button("Capture").click();
  await ui.getByRole("button",{name:/^\d+ changes?/}).click();
  await ui.getByRole("navigation").getByText(/Updated button/).first().click();
  await button("Attach selection to chat").click();
  await ui.getByRole("status").waitFor();
  assert.match(attached,/#cta/);
  assert.match(attached,/Updated button/);
  assert.ok(!attached.includes("DO_NOT_ATTACH"));
  await button("Diff").click();
  await ui.getByAltText("Pixel differences").waitFor();
  await button("Settings").click(); await button("Open in browser").click();
  await page.waitForFunction(()=>!document.querySelector("iframe").contentDocument.querySelector("fieldset").disabled);
  assert.equal(opened,url);
  const timeline = async ()=>(await tool("vcr_timeline",{workspacePath}))._meta.panelOnlyData.data;
  const [a,b] = (await timeline()).checkpoints;
  const args = {workspacePath,beforeCheckpointId:a.id,afterCheckpointId:b.id};
  const diff = await tool("vcr_compare",args);
  assert.ok(diff._meta.panelOnlyData.data.ratio > 0);
  assert.ok(!JSON.stringify(diff.content).includes("Updated button"));
  assert.ok(!JSON.stringify(diff).includes("DO_NOT_ATTACH"));
  assert.ok((await client.callTool({name:"vcr_compare",arguments:{...args,workspacePath:temp}})).isError);
  caption = "Hook button";
  const hook = JSON.parse(fs.readFileSync(path.join(plugin,".codex-plugin/plugin.json"))).hooks.hooks.PostToolUse[0].hooks[0];
  const triggerHook = () => new Promise((resolve,reject)=>{
    const proc=spawn("powershell.exe",["-NoProfile","-NonInteractive","-Command",hook.command],{env,cwd:workspacePath,windowsHide:true});
    proc.stdin.end(JSON.stringify({session_id:"test",cwd:workspacePath,tool_name:"Edit",tool_input:"PRIVATE_TOOL_INPUT"}));
    proc.on("error",reject);
    proc.on("close",code=>code===0?resolve():reject(Error("Hook failed: "+code)));
  });
  await triggerHook();
  // A pinned comparison keeps its selection as the options refresh.
  await ui.locator("select[aria-label=After] option").nth(2).waitFor({state:"attached"});
  assert.equal(await ui.locator("select[aria-label=After]").inputValue(), b.id);
  await button("Attach selection to chat").waitFor();
  await button("Show latest").click();
  await ui.getByRole("navigation").getByText(/Hook button/).first().waitFor();
  const history=await timeline();
  assert.equal(history.checkpoints.length,3,JSON.stringify(history.monitoring));
  assert.equal(history.checkpoints[2].cause,"code_edit");
  // While following, a hook should advance the visible pair without a click.
  caption = "Automatic update";
  await ui.getByLabel("Development URL").fill(url+"draft");
  await triggerHook();
  await ui.getByRole("navigation").getByText(/Automatic update/).first().waitFor();
  assert.equal(await ui.getByLabel("Development URL").inputValue(), url+"draft");
  assert.equal(await ui.locator("select[aria-label=Before]").inputValue(), history.checkpoints[2].id);
  assert.ok(!fs.readFileSync(path.join(storeDir,"phase1-runtime-state.json"),"utf8").includes("PRIVATE_TOOL_INPUT"));
  await button("Pause").click();
  await button("Capture & monitor").waitFor();
  assert.ok(!(await timeline()).monitoring);
  assert.equal(posts,0);
  await service.stop();
  service = new LocalVcrService({storeDir,pipePath});
  await service.start();
  assert.equal((await timeline()).checkpoints.length,4);
  assert.deepEqual(errors,[]);
  console.log("PASS: MCP panel, real captures, pixel and DOM comparison, redaction, scoped history, attachment, handoff, hook recording, pause and restart.");
} finally {
  await browser?.close();
  await client.close();
  await service.stop();
  app.close();
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
