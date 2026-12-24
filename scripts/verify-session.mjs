import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopReview } from "../packages/service/dist/review.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(),"vcr-session-"));
const workspacePath = path.join(root,"site");
fs.mkdirSync(workspacePath);
const review = new DesktopReview(root);
let sessions=0, guests=0, writes=0;
const app=http.createServer((req,res)=>{
  if(req.method==="POST"){
    if(req.url!=="/api/session") writes++;
    else {
      sessions++;
      if(req.headers.cookie!=="guest=demo") guests++;
      res.setHeader("Set-Cookie","guest=demo; Path=/; HttpOnly; SameSite=Strict");
    }
    return res.end("{}");
  }
  res.setHeader("Content-Type","text/html");
  res.end(`<body>Loading<script>
    const send=(url,body="{}")=>fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body});
    send("/api/session","invalid").catch(()=>{});
    send("/api/session").then(()=>document.body.innerText="Guest ready").catch(()=>document.body.innerText="Failed to fetch");
    send("/write").catch(()=>{});
  </script></body>`);
});
try {
  await new Promise(r=>app.listen(0,"127.0.0.1",r));
  const origin="http://127.0.0.1:"+app.address().port;
  const target={workspacePath,url:origin};
  await assert.rejects(review.capture(target),/did not render/);
  assert.equal(sessions,0);
  assert.equal(review.list(workspacePath).checkpoints.length,0);
  fs.writeFileSync(path.join(root,"session-origins.json"),JSON.stringify([{workspacePath,origin,cookie:"guest"}]));
  await review.capture(target);
  await review.capture(target);
  assert.deepEqual([sessions,guests,writes],[2,1,0]);
  console.log("PASS guest session scope, cookie reuse, blocked writes and failed render");
} finally {await review.close(); app.close();}
