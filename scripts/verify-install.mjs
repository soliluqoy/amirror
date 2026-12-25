// Exercise the installed plugin with a temporary store. --hooks uses a deterministic
// loopback Responses fixture to trigger the host lifecycle without a live model.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
const testHooks = process.argv.includes("--hooks");
const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const {version} = JSON.parse(fs.readFileSync("plugin/.codex-plugin/plugin.json"));
const plugin = path.join(home,"plugins/cache/vcr-local/visual-change-review",version);
const {cwd} = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"))).mcpServers.visual_change_review;
const {LocalVcrService} = await import(pathToFileURL(path.join(cwd, "packages/service/dist/index.js")));

const temp = fs.mkdtempSync(path.join(os.tmpdir(),"vcr-profile-"));
const pipePath = "\\\\.\\pipe\\vcr-profile-" + randomUUID();
const service = new LocalVcrService({storeDir:temp,pipePath});
await service.start();
let responseNumber=0;
const mock=http.createServer((req,res)=>{
  req.resume();
  if(!req.url.endsWith('/responses')) {res.writeHead(404);res.end();return}
  const n=++responseNumber;
  const item=n===1 ? {type:'function_call',name:'exec_command',call_id:'vcrprobe',arguments:JSON.stringify({cmd:"Write-Output 'fixture'"})} :
    {type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text:'Fixture complete.'}]};
  res.writeHead(200,{'content-type':'text/event-stream'});
  function send(type,data){res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')}
  send('response.created',{response:{id:'resp_'+n,status:'in_progress',output:[]}});
  send('response.output_item.done',{item,output_index:0});
  send('response.completed',{response:{id:'resp_'+n,status:'completed',output:[item]}});
  res.end();
});
await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
const child = spawn("codex", ["app-server","--stdio"], {
  windowsHide:true, stdio:["pipe","pipe","ignore"],
  env:{...process.env,VCR_STORE_DIR:temp,VCR_PIPE_PATH:pipePath}
});
let seq = 0;
const pending = new Map();
const input = readline.createInterface({input:child.stdout});
input.on("line", line => {
  const msg = JSON.parse(line);
  const request = pending.get(msg.id);
  if (!request) return;
  pending.delete(msg.id);
  clearTimeout(request.timer);
  if (msg.error) request.reject(new Error(msg.error.message));
  else request.resolve(msg.result);
});
function call(method,params={}) {
  return new Promise((resolve,reject) => {
    const id = ++seq;
    const timer = setTimeout(()=>reject(new Error("Timeout calling "+method)),45000);
    pending.set(id,{resolve,reject,timer});
    child.stdin.write(JSON.stringify({method,id,params})+"\n");
  });
}

let value="Before";
const fixture=http.createServer((req,res)=>{
  res.writeHead(200,{"content-type":"text/html"});
  res.end('<button id="target">'+value+'</button>');
});
try {
  const init = await call("initialize",{clientInfo:{name:"vcr_verification",version:"1.0"},capabilities:{experimentalApi:true}});
  child.stdin.write('{"method":"initialized"}\n');
  const id = "visual-change-review@vcr-local";
  const installed = (await call("plugin/installed")).marketplaces.flatMap(m=>m.plugins).find(p=>p.id===id);
  assert.ok(installed?.installed && installed.enabled,"Local plugin not enabled");
  const hooks = (await call("hooks/list",{cwds:[process.cwd()]})).data.flatMap(d=>d.hooks).filter(h=>h.pluginId===id);
  assert.equal(hooks.length,4);
  if (testHooks) assert.ok(hooks.every(h=>h.enabled && h.trustStatus==="trusted"),"Review the plugin hooks in ChatGPT first.");
  const skills=(await call("skills/list",{cwds:[process.cwd()],forceReload:true})).data.flatMap(d=>d.skills);
  assert.ok(skills.some(s=>s.pluginId===id && s.enabled));
  const server="visual_change_review";
  const status = (await call("mcpServerStatus/list",{serverName:server})).data.find(s=>s.name===server);
  const tools=Object.keys(status.tools).sort();
  assert.equal(installed.localVersion, version);
  assert.equal(tools.length,14);
  const panel=await call("mcpServer/resource/read",{server,uri:"ui://vcr/panel.html"});
  assert.ok(panel.contents[0].text.includes('id="root"'));
  assert.deepEqual(panel.contents[0]._meta["openai/ui"].availableDisplayModes, ["fullscreen"]);
  const browser = await chromium.launch();
  try {
    for (const [displayMode, availableDisplayModes, expected] of [
      ["inline", ["inline", "fullscreen"], ["fullscreen"]],
      ["fullscreen", ["fullscreen"], []],
      ["inline", ["inline"], []],
    ]) {
      const page = await browser.newPage();
      await page.evaluate(({html, hostContext}) => {
        window.requests = [];
        window.addEventListener("message", ({source, data: {method, params, id}}) => {
          if (method === "ui/initialize") {
            window.modes = params.appCapabilities.availableDisplayModes;
            source.postMessage({jsonrpc:"2.0", id, result:{hostContext}}, "*");
          } else if (method === "ui/notifications/initialized") {
            window.ready = true;
          } else if (method === "ui/request-display-mode") {
            window.requests.push(params.mode);
            source.postMessage({jsonrpc:"2.0", id, result:{mode:params.mode}}, "*");
          }
        });
        const frame = document.createElement("iframe");
        frame.srcdoc = html;
        document.body.append(frame);
      }, {html:panel.contents[0].text, hostContext:{displayMode, availableDisplayModes}});
      await page.waitForFunction(n => window.ready && window.requests.length >= n, expected.length, {timeout:5000});
      assert.deepEqual(await page.evaluate(() => window.modes), ["fullscreen"]);
      assert.deepEqual(await page.evaluate(() => window.requests), expected);
      await page.close();
    }
  } finally {
    await browser.close();
  }
  const workspacePath = path.resolve("fixtures/monorepo-app");
  const started=await call("thread/start",{cwd:workspacePath,ephemeral:true,sandbox:"read-only",modelProvider:"vcr_fixture",config:{
    model_providers:{vcr_fixture:{name:"VCR fixture",base_url:"http://127.0.0.1:"+mock.address().port+"/v1",wire_api:"responses",requires_openai_auth:false,request_max_retries:0,stream_max_retries:0}}}});
  const {thread}=started;
  assert.equal(started.modelProvider,"vcr_fixture");
  async function run(tool,args={}) {
    const result=await call("mcpServer/tool/call",{threadId:thread.id,server,tool,arguments:{workspacePath,...args}});
    assert.ok(!result.isError,result.content?.[0]?.text?.slice(0,300));
    return result;
  }
  const discovery=JSON.parse((await run("vcr_status")).content[0].text);
  assert.equal(discovery.apps.length,2);
  assert.ok((await run("vcr_open_panel"))._meta.panelOnlyData);
  // Confirm the isolated test pipe is in use before storing any fixture frames.
  assert.ok(service.storeDir === temp && fs.existsSync(path.join(temp,"history.sqlite")));
  const {callLocalService}=await import("@vcr/service/client");
  const local=(await callLocalService("status",{},{pipePath})).result;
  assert.ok(local.projects.some(p=>p.workspacePaths.includes(workspacePath)),"Test pipe not selected");
  await new Promise(resolve=>fixture.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+fixture.address().port+"/";
  await run("vcr_capture",{url,viewport:"mobile",monitor:testHooks});
  value="After";
  let delivered;
  if (testHooks) {
    await call("turn/start",{threadId:thread.id,input:[{type:"text",text:"Fixture.",text_elements:[]}]});
    for (let i=0;i<100;i++) {
      const check=await callLocalService("list_hooks",{},{pipePath});
      delivered=check.result.map(h=>h.hookEventName);
      const {monitoring}= (await run("vcr_timeline"))._meta.panelOnlyData.data;
      if (delivered.includes("Stop") && !monitoring.busy) break;
      await new Promise(r=>setTimeout(r,250));
    }
    assert.equal(responseNumber,2);
    assert.deepEqual(delivered,["SessionStart","PreToolUse","PostToolUse","Stop"]);
    await run("vcr_pause");
  } else {
    await run("vcr_capture",{url,viewport:"mobile"});
  }
  const timeline=(await run("vcr_timeline"))._meta.panelOnlyData.data.checkpoints;
  assert.ok(timeline.length>=2);
  assert.ok(timeline.every(c=>!c.thumbnail));
  const images=await run("vcr_timeline",{thumbnailIds:[timeline[0].id]});
  const frames=images._meta.panelOnlyData.data.checkpoints;
  assert.ok(frames[0].thumbnail.startsWith("data:image/png;base64,"));
  assert.ok(!frames[1].thumbnail && !JSON.stringify(images.content).includes("base64"));
  assert.ok(fs.existsSync(path.join(cwd,"scripts/porcelain.css")));
  if (testHooks) assert.equal(timeline[1].cause,"code_edit");
  const result=await run("vcr_compare",{beforeCheckpointId:timeline[0].id,afterCheckpointId:timeline[1].id});
  const diff=result._meta.panelOnlyData.data;
  assert.ok(diff.after.startsWith("data:image/png;base64,"));
  assert.ok(diff.ratio>0 && diff.changes.some(c=>c.kind==="content_changed"));
  assert.ok(!JSON.stringify(result.content).includes("base64"));
  console.log(JSON.stringify({checkedAt:new Date().toISOString(),host:init.userAgent,plugin:id,
    version:installed.localVersion,enabled:installed.enabled,skillEnabled:true,
    hookTrust:Object.fromEntries(hooks.map(h=>[h.eventName,h.trustStatus])),
    tools,panelBytes:Buffer.byteLength(panel.contents[0].text),fixtureCaptures:timeline.length,
    delivered,causes:timeline.map(c=>c.cause),compared:true,guiTested:false},null,2));
} finally {
  for (const request of pending.values()) clearTimeout(request.timer);
  child.stdin.end();
  child.kill();
  mock.close();
  fixture.close();
  await service.stop();
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
