import {build} from "esbuild";
import {fork} from "node:child_process";
import {randomBytes} from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const SAFE_READONLY_EXT=/\.(?:js|mjs|cjs|jsx|ts|tsx|css|json|svg|png|jpe?g|webp|woff2?|ttf|md)$/i;
const BLOCKED_READONLY=/(^|\/)(?:server\.js|\.env(?:\.|$)|.*\.db(?:-wal|-shm)?$|.*\.test\.|.*\.spec\.|vite\.dev\.mjs$)/i;
const SAFE_BACKEND_COPY_EXT=/\.(?:js|mjs|cjs|json|md)$/i;
const BLOCKED_BACKEND_COPY=/(^|\/)(?:\.env(?:\.|$)|.*\.db(?:-wal|-shm)?$|.*\.sqlite|.*\.test\.|.*\.spec\.|vite\.dev\.mjs$|__vcr_live\.html$|package-lock\.json$)/i;

// Compile the proposed frontend bundle in memory against the snapshot + safe read-only workspace files.
async function compile(root,files){
  if(!files.has("src.jsx") || JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8")).name!=="postai-website")
    throw Error("Interactive tests require a PostAI workspace.");
  const rootReal=fs.realpathSync(root);
  const rootPrefix=rootReal+path.sep;
  const deps=fs.realpathSync(path.join(rootReal,"node_modules"))+path.sep;
  const output=await build({
    absWorkingDir:rootReal,entryPoints:["src.jsx"],outdir:"review-output",write:false,bundle:true,
    jsx:"automatic",platform:"browser",format:"iife",minify:true,logLevel:"silent",tsconfigRaw:{},
    define:{"process.env.NODE_ENV":'"production"'},
    loader:{".woff2":"dataurl",".woff":"dataurl",".ttf":"dataurl",".svg":"dataurl",".png":"dataurl"},
    plugins:[{name:"review-snapshot",setup(builder){
      builder.onLoad({filter:/.*/},({path:file})=>{
        const real=fs.realpathSync(file);
        const name=path.relative(rootReal,real).split(path.sep).join("/");
        if(files.has(name))return {contents:files.get(name),loader:path.extname(name).slice(1)};
        if(real.startsWith(deps))return;
        if(real.startsWith(rootPrefix) && SAFE_READONLY_EXT.test(name) && !BLOCKED_READONLY.test(name) && fs.lstatSync(real).nlink===1){
          const ext=path.extname(name).slice(1).toLowerCase();
          if(["js","mjs","cjs","jsx","ts","tsx","css","json"].includes(ext)){
            const loader=ext==="mjs"||ext==="cjs"?"js":ext;
            return {contents:fs.readFileSync(real,"utf8"),loader};
          }
          return;
        }
        throw Error("Preview import is outside the source snapshot: "+name);
      });
    }}]
  });
  return Object.fromEntries(output.outputFiles.map(o=>[path.extname(o.path),o.contents]));
}

// Materialize proposed backend & shared source files into an isolated disposable temp directory
// with a junction to node_modules and an in-memory SQLite DB so the real workspace & DB are never touched.
function materializeShadowBackend(root,files){
  const rootReal=fs.realpathSync(root);
  const shadowDir=fs.mkdtempSync(path.join(os.tmpdir(),"vcr-shadow-"));
  try{
    // Copy safe top-level JS/JSON/MD backend runtime files not overridden by `files` (e.g. package.json, seed.js, SKILL.md)
    for(const item of fs.readdirSync(rootReal,{withFileTypes:true})){
      if(item.isSymbolicLink()||!item.isFile())continue;
      const name=item.name;
      if(!SAFE_BACKEND_COPY_EXT.test(name)||BLOCKED_BACKEND_COPY.test(name))continue;
      if(files.has(name))continue;
      const src=path.join(rootReal,name);
      if(fs.lstatSync(src).nlink!==1)continue;
      fs.copyFileSync(src,path.join(shadowDir,name));
    }
    // Copy optional public/SKILL.md or skills/ if referenced read-only by server.js
    const skillsDir=path.join(rootReal,"skills");
    if(fs.existsSync(skillsDir)&&fs.statSync(skillsDir).isDirectory()){
      fs.cpSync(skillsDir,path.join(shadowDir,"skills"),{recursive:true});
    }
    // Write every proposed file from the snapshot into the shadow directory
    for(const [rel,content] of files){
      const safeRel=rel.replaceAll("\\","/");
      if(safeRel.includes("..")||path.isAbsolute(safeRel))continue;
      const dest=path.resolve(shadowDir,safeRel);
      if(!dest.startsWith(shadowDir+path.sep))continue;
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      fs.writeFileSync(dest,content,"utf8");
    }
    // Link node_modules read-only via junction (instant on Windows, no admin required)
    const realNodeModules=fs.realpathSync(path.join(rootReal,"node_modules"));
    fs.symlinkSync(realNodeModules,path.join(shadowDir,"node_modules"),process.platform==="win32"?"junction":"dir");
    return shadowDir;
  }catch(err){
    fs.rmSync(shadowDir,{recursive:true,force:true});
    throw err;
  }
}

function client(){
  // A sandboxed frame has no access to local storage or the original site's cookies.
  for(const name of ["localStorage","sessionStorage"]){
    const data=new Map();
    Object.defineProperty(window,name,{value:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,String(v)),
      removeItem:k=>data.delete(k),clear:()=>data.clear()}});
  }
  const request=window.fetch.bind(window);
  const base=new URL(".",location.href);
  window.fetch=async(url,options={})=>{
    const target=new URL(url,location.href);
    if(target.origin!==base.origin || !target.pathname.startsWith("/api/"))return Promise.reject(Error("Only the test API is available."));
    const method=String(options.method||"GET").toUpperCase();
    const apiPath=target.pathname+target.search;
    const t0=performance.now();
    try{
      const res=await request(new URL(target.pathname.slice(1)+target.search,base),{...options,credentials:"omit",redirect:"error"});
      parent.postMessage({type:"test-api",method,path:apiPath,status:res.status,ms:Math.round(performance.now()-t0)},"*");
      return res;
    }catch(err){
      parent.postMessage({type:"test-api",method,path:apiPath,status:0,ms:Math.round(performance.now()-t0),error:String(err?.message||err).slice(0,160)},"*");
      throw err;
    }
  };
  window.addEventListener("error",e=>parent.postMessage({type:"test-error",message:String(e?.message||"Runtime error").slice(0,200)},"*"));
  window.addEventListener("unhandledrejection",e=>parent.postMessage({type:"test-error",message:String(e?.reason?.message||e?.reason||"Unhandled rejection").slice(0,200)},"*"));
  const ready=new MutationObserver(()=>{
    if(document.querySelector("#root header")){
      ready.disconnect();parent.postMessage({type:"test-ready"},"*");
    }
  });
  ready.observe(document.body,{childList:true,subtree:true});
}

export async function startPreview(root,files,viewer){
  const assets=await compile(root,files);
  const shadowDir=materializeShadowBackend(root,files);
  const prefix="/"+randomBytes(24).toString("hex")+"/";
  const backendLogs=[];
  const apiLogs=[];
  const pushBackendLog=chunk=>{
    const text=String(chunk).trim();
    if(!text)return;
    backendLogs.push(text.slice(0,600));
    if(backendLogs.length>40)backendLogs.shift();
  };
  const backend=fork(path.join(shadowDir,"server.js"),[],{
    cwd:shadowDir,windowsHide:true,execArgv:[],stdio:["ignore","pipe","pipe","ipc"],
    env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,DB:":memory:",PORT:"0",POSTAI_CONTAINER:"0",SEED:"1"}
  });
  backend.stderr?.setEncoding("utf8");
  backend.stderr?.on("data",pushBackendLog);
  let origin,api,cookie="",closed=false;
  const server=http.createServer(async(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("X-Content-Type-Options","nosniff");
    if("http://"+req.headers.host!==origin || !req.url.startsWith(prefix)){res.writeHead(404);return res.end()}
    const route=req.url.slice(prefix.length);
    const send=(type,body)=>{res.setHeader("Content-Type",type);res.end(body)};
    res.setHeader("Access-Control-Allow-Origin","null");
    if(req.method==="GET" && !route){
      res.setHeader("Content-Security-Policy","sandbox allow-scripts; default-src 'none'; script-src "+origin+" 'unsafe-inline'; style-src "+origin+" 'unsafe-inline'; img-src data: blob: "+origin+"; font-src data:; connect-src "+origin+"; frame-ancestors "+viewer+"; form-action 'none'; base-uri 'none'");
      return send("text/html; charset=utf-8",'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script>('+client.toString()+')();</script><script src="app.js"></script>');
    }
    if(route==="app.js")return send("text/javascript",assets[".js"]);
    if(route==="app.css")return send("text/css",assets[".css"]);
    if(!route.startsWith("api/")||req.headers.origin!=="null"){res.writeHead(403);return res.end()}
    if(req.method==="OPTIONS"){
      res.setHeader("Access-Control-Allow-Headers","Content-Type, If-None-Match");
      res.setHeader("Access-Control-Allow-Methods","GET, POST, PUT, PATCH, DELETE");res.writeHead(204);return res.end();
    }
    if(!["GET","POST","PUT","PATCH","DELETE"].includes(req.method)){res.writeHead(405);return res.end()}
    const t0=Date.now();
    try{
      const target=new URL("/"+route,api);
      if(target.origin!==api||!target.pathname.startsWith("/api/"))throw Error();
      const headers={};
      if(cookie)headers.cookie=cookie;
      for(const name of ["content-type","if-none-match"])if(req.headers[name])headers[name]=req.headers[name];
      const hasBody=["POST","PUT","PATCH"].includes(req.method);
      const response=await fetch(target,{method:req.method,headers,redirect:"error",
        ...(hasBody?{body:req,duplex:"half"}:{})});
      const next=response.headers.get("set-cookie");
      if(next)cookie=next.split(";")[0];
      res.statusCode=response.status;
      if(response.headers.has("etag")){res.setHeader("ETag",response.headers.get("etag"));res.setHeader("Access-Control-Expose-Headers","ETag")}
      const bodyBuf=Buffer.from(await response.arrayBuffer());
      apiLogs.push({method:req.method,path:"/"+route,status:response.status,ms:Date.now()-t0,time:Date.now()});
      if(apiLogs.length>60)apiLogs.shift();
      send(response.headers.get("content-type")||"application/octet-stream",bodyBuf);
    }catch(err){
      apiLogs.push({method:req.method,path:"/"+route,status:502,ms:Date.now()-t0,error:String(err?.message||"Upstream error").slice(0,160),time:Date.now()});
      if(apiLogs.length>60)apiLogs.shift();
      res.writeHead(502);res.end();
    }
  });
  const cleanupShadow=()=>{
    try{fs.rmSync(shadowDir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}catch{}
  };
  const close=()=>{
    if(closed)return;
    closed=true;
    server.close();server.closeAllConnections();
    if(backend.exitCode===null && !backend.killed){
      backend.once("exit",cleanupShadow);
      if(backend.connected)backend.disconnect();
      setTimeout(()=>{
        if(!backend.killed && backend.exitCode===null)backend.kill();
        setTimeout(cleanupShadow,200).unref();
      },1500).unref();
    }else{
      cleanupShadow();
    }
  };
  try{
    const port=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("Test backend startup timed out."+(backendLogs.length?" "+backendLogs.at(-1):""))),8000);
      backend.once("message",value=>{clearTimeout(timer);resolve(value)});
      backend.once("exit",code=>{clearTimeout(timer);reject(Error("Test backend exited (code "+(code??"null")+")."+(backendLogs.length?" "+backendLogs.join(" | ").slice(0,350):"")))});
      backend.once("error",reject);
    });
    api="http://127.0.0.1:"+port;
    await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
    origin="http://127.0.0.1:"+server.address().port;
    return {url:origin+prefix,api,shadowDir,getLogs:()=>({api:[...apiLogs],backend:[...backendLogs]}),close};
  }catch(error){close();throw error}
}
