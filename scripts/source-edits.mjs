import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {transformSync} from "esbuild";

const FRONTEND_DIRS=new Set(["src","components","pages","app","styles"]);
const FULLSTACK_DIRS=new Set(["src","components","pages","app","styles","server","api","routes","lib","shared","backend","utils"]);
const SKIP_DIRS=new Set(["dist","build","node_modules","vendor",".git",".next","out","coverage",".cache",".vcr-tmp"]);
const BACKEND_ROOT_ALLOW=/^(?:server|api|backend|app|main|index|src|diff|contributor|seed|db|routes|helpers|utils)\.(?:[cm]?js|ts)$/i;
const SKIP_SOURCE=/(\.test\.|\.spec\.|\.config\.|\.min\.|\.d\.ts$|^(?:vite\.dev\.mjs|preview\.js|benchmark\.js|composer-test\.js|profile-test\.js|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|__vcr_live\.html)$)/i;

export function isBackendFile(relPath){
  return /(^|\/)(?:server|api|backend|routes|db)\b/i.test(relPath) || /^seed\.js$/i.test(relPath);
}

// Only existing workspace source files. No model-supplied filesystem paths.
export function snapshot(root,options={}){
  const fullStack=!!options.fullStack;
  const allowedTopDirs=fullStack?FULLSTACK_DIRS:FRONTEND_DIRS;
  const files=new Map();
  function visit(dir,depth){
    for(const item of fs.readdirSync(dir,{withFileTypes:true})){
      const name=item.name;
      if(!/^[\w-][\w.-]*$/.test(name)||item.isSymbolicLink())continue;
      const file=path.join(dir,name);
      if(item.isDirectory()){
        if(depth<5 && !SKIP_DIRS.has(name) && (depth || allowedTopDirs.has(name))){visit(file,depth+1)}
        continue;
      }
      if(!item.isFile()||!/\.(?:jsx|tsx|css|scss|js|mjs|cjs|ts|json)$/.test(name))continue;
      if(SKIP_SOURCE.test(name))continue;
      if(name.endsWith(".json") && name!=="package.json" && !depth)continue;
      if(!depth && /\.(?:[cm]?js|ts)$/.test(name)){
        if(fullStack?!BACKEND_ROOT_ALLOW.test(name):!/^(?:app|main|index|src)\./i.test(name))continue;
      }
      const stat=fs.lstatSync(file);
      if(stat.size>256000||stat.nlink!==1||fs.realpathSync(file)!==file)continue;
      const text=fs.readFileSync(file,"utf8");
      if(text.includes("\0")||text.includes("\uFFFD"))continue;
      files.set(path.relative(root,file).split(path.sep).join("/"),text);
    }
  }
  visit(root,0);
  if(!files.size||[...files.values()].reduce((n,v)=>n+v.length,0)>4000000)throw Error("No suitable source snapshot. Check the project folder and source size.");
  return files;
}

export const editSchema={type:"array",items:{type:"object",additionalProperties:false,required:["file","before","after"],
  properties:{file:{type:"string"},before:{type:"string"},after:{type:"string"}}}};

function locate(text,edits){
  const ranges=edits.map(({before,after})=>{
    const start=text.indexOf(before);
    if(!before.trim()||start<0||start!==text.lastIndexOf(before))throw Error("The code no longer matches uniquely. Request a fresh proposal.");
    return {start,end:start+before.length,after};
  }).sort((a,b)=>b.start-a.start);
  let limit=text.length;
  for(const {start,end,after} of ranges){
    if(end>limit)throw Error("Overlapping changes. Request a fresh proposal.");
    text=text.slice(0,start)+after+text.slice(end);limit=start;
  }
  return text;
}

function validateSyntax(file,next){
  const ext=path.extname(file).slice(1).toLowerCase();
  if(ext==="json"){
    JSON.parse(next);
    return;
  }
  if(ext==="scss")return;
  const loader=ext==="mjs"||ext==="cjs"?"js":ext;
  const check=transformSync(next,{loader,logLevel:"silent"});
  if(check.warnings.some(w=>w.id==="css-syntax-error"))throw Error();
}

function prepare(files,edits){
  const result=new Map();
  for(const file of new Set(edits.map(e=>e.file))){
    if(!files.has(file))throw Error("Target is outside the source snapshot: "+file);
    const old=files.get(file),line=old.includes("\r\n")?"\r\n":"\n";
    const next=locate(old.replaceAll("\r\n","\n"),edits.filter(e=>e.file===file)).replaceAll("\n",line);
    if(!next.trim()||old===next)throw Error("Empty or unchanged proposal.");
    try{
      validateSyntax(file,next);
    }catch{throw Error("The proposed change did not pass syntax validation in "+file+".")}
    result.set(file,{old,next});
  }
  return result;
}

function write(root,changes){
  const saved=[];
  try {
    for(const [name,{old,next}] of changes){
      const file=path.join(root,name);
      if(fs.realpathSync(file)!==file||fs.lstatSync(file).nlink!==1||fs.readFileSync(file,"utf8")!==old)
        throw Error("Source changed during review. Please try again.");
      const temp=file+"."+randomUUID()+".tmp";
      try {
        fs.writeFileSync(temp,next,{flag:"wx",mode:fs.statSync(file).mode});
        if(fs.readFileSync(file,"utf8")!==old)throw Error("Source changed during save.");
        fs.renameSync(temp,file);saved.push({file,old,next});
      }finally{fs.rmSync(temp,{force:true})}
    }
  }catch(err){
    for(const {file,old,next} of saved.reverse())if(fs.readFileSync(file,"utf8")===next)fs.writeFileSync(file,old);
    throw err;
  }
}

export function reviewQueue(root,options={}){
  const snapOpts={fullStack:!!options.fullStack};
  const entries=new Map();
  let number=0;
  function view(entry){const {base,undo,...data}=entry;return data}
  // Rebase independent proposals only over writes made by this viewer.
  // Unrelated edits from the editor must still trigger a stale-file error.
  function advance(changes,except){
    for(const item of entries.values()){
      if(item===except||item.state!=="pending")continue;
      for(const [file,{old,next}] of changes){
        if(item.base.get(file)?.old!==old)continue;
        const edits=item.edits.filter(e=>e.file===file);
        try{
          const update=prepare(new Map([[file,next]]),edits);
          item.base.set(file,update.get(file));
        }catch{ /* An overlapping edit remains stale. */ }
      }
    }
  }
  return {
    snapshot:()=>snapshot(root,snapOpts),
    list:()=>Array.from(entries.values(),view),
    preview(id){
      const item=entries.get(id);
      if(item?.state!=="pending")throw Error("Choose a pending proposal.");
      const files=snapshot(root,snapOpts);
      for(const [file,{old,next}] of item.base){
        if(files.get(file)!==old)throw Error("Source changed since review. Request a fresh proposal.");
        files.set(file,next);
      }
      return files;
    },
    propose(files,input,result){
      if(!result.edits?.length||result.edits.length>20)throw Error("No applicable source change. "+result.reply);
      const edits=result.edits.map(({file,before,after})=>{
        if(!files.has(file)||typeof before!=="string"||typeof after!=="string"||before.length+after.length>24000)
          throw Error("Invalid source edit.");
        return {file,before:before.replaceAll("\r\n","\n"),after:after.replaceAll("\r\n","\n")};
      });
      const base=prepare(files,edits);
      const touchesBackend=edits.some(e=>isBackendFile(e.file));
      const entry={id:randomUUID(),number:++number,selector:input.selector,route:input.route,
        request:input.request,reply:result.reply,styles:result.styles,edits,touchesBackend,state:"pending",base};
      entries.set(entry.id,entry);return view(entry);
    },
    decide(id,action){
      const item=entries.get(id);
      if(!item)throw Error("Unknown proposal.");
      if(action==="undo"&&item.state==="applied"){
        write(root,item.undo);advance(item.undo,item);item.state="undone";delete item.undo;
      }else if(item.state!=="pending")throw Error("This change was already reviewed.");
      else if(action==="reject"){item.state="rejected";delete item.base}
      else if(action==="accept"){
        for(const [file,{old}] of item.base){
          const abs=path.join(root,file);
          if(!fs.existsSync(abs)||fs.realpathSync(abs)!==abs||fs.lstatSync(abs).nlink!==1||fs.readFileSync(abs,"utf8")!==old)
            throw Error("Source changed since this proposal. Request it again against the latest file.");
        }
        write(root,item.base);
        advance(item.base,item);
        item.undo=new Map([...item.base].map(([file,{old,next}])=>[file,{old:next,next:old}]));
        item.state="applied";delete item.base;
      }else throw Error("Invalid decision.");
      return view(item);
    }
  };
}
