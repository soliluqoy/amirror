import http from "node:http";
import {chromium} from "playwright";
import {snapshot,reviewQueue} from "./source-edits.mjs";
import {startPreview} from "./postai-preview.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
const root=fs.realpathSync(process.argv[2]),files=snapshot(root),queue=reviewQueue(root);
const input={selector:"header input",route:"#/",request:"Clear on Escape"};
const before='placeholder="Search questions and tags"';
const item=queue.propose(files,input,{reply:"ok",styles:{},edits:[{file:"src.jsx",before,after:before+' onKeyDown={e=>{if(e.key==="Escape") S("")}}'}]});
let test;
const host=http.createServer((req,res)=>res.end('<iframe width="960" height="800" sandbox="allow-scripts" src="'+test.url+'#/"></iframe>'));
await new Promise(r=>host.listen(0,"127.0.0.1",r));
const origin="http://127.0.0.1:"+host.address().port;
const browser=await chromium.launch();
const page=await browser.newPage();
page.setDefaultTimeout(6000);
page.on("console",m=>{if(m.type()==="error")console.log(m.text().replace(/http:\/\/127[^ ]+/g,"[local]").slice(0,200))});
page.on("pageerror",e=>console.log(e.message.slice(0,160)));
const logs=[];
page.on("request",req=>logs.push(new URL(req.url()).origin));
try{
  for(let i=0;i<2;i++){
    test=await startPreview(root,queue.preview(item.id),origin);
    await page.goto(origin);
    const frame=page.frameLocator("iframe");
    const search=frame.getByLabel("Search",{exact:true});
    await search.fill("python");await search.press("Escape");assert.equal(await search.inputValue(),"");
    const save=frame.getByLabel("Save question",{exact:true}).first();
    const saved=frame.getByLabel("Remove from saved",{exact:true});
    await save.waitFor();assert.equal(await saved.count(),0);
    await save.click();await saved.first().waitFor();
    assert.ok(logs.every(o=>o===origin||o===new URL(test.url).origin||o==="null"));logs.length=0;
    assert.deepEqual(snapshot(root),files);
    test.close();test=null;
  }
  console.log("PASS sandboxed Escape handler, isolated API, saving a question and fresh database after reset");
}finally{test?.close();await browser.close();host.close()}

