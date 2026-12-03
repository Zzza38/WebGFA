// Materialize the GitHub-backed dependency directories named by the imported game documents.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const staticDir = path.join(root, 'static');
const work = path.join(root, '.game-downloads');
fs.mkdirSync(work, { recursive: true });
const run = promisify(execFile);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const table = name => path.join(staticDir, 'assets/json', name + '.json');
const entries = read(table('local-gn'));
const resultFile = table('local-bundles');
const installed = fs.existsSync(resultFile) ? read(resultFile) : {};
const issues = {};
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 20);
const pending = new Map(), repositories = new Map();
function save(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(file + '.tmp', file);
}
async function each(list, width, callback) {
  const iter = list[Symbol.iterator]();
  await Promise.all(Array.from({length:width}, async () => {
    for (const item of iter) await callback(item);
  }));
}
function safeName(name) {
  if (name.split('/').some(s => !s || /^[.]|[<>:"\\|?*\x00-\x1f]|[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))) throw Error('Unsupported file name: ' + name);
}
function refInfo(raw) {
  const u = new URL(raw);
  const match = /^(?:cdn|fastly|gcore|testingcf)\.jsdelivr\.net$/.test(u.hostname)
    ? /^\/gh\/([\w.-]+)\/([\w.-]+)(?:@([\w.-]+))?(?:\/(.*))?$/.exec(u.pathname)
    : /^(raw(?:cdn)?\.githack\.com|raw\.githubusercontent\.com)$/.test(u.hostname)
      ? /^\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/(.*)$/.exec(u.pathname) : null;
  if (!match) return;
  const [, owner, repo, rev = 'HEAD', encoded = ''] = match;
  const file = decodeURIComponent(encoded);
  const key = owner + '/' + repo + '@' + rev;
  return {owner,repo,rev,file,key, local:'/games/bundle-files/'+hash(key)+'/'};
}
async function tree(ref) {
  if (!repositories.has(ref.key)) repositories.set(ref.key, (async () => {
    const repoDir = path.join(work, hash(ref.key));
    const snapshot = repoDir + '.json';
    if (fs.existsSync(snapshot)) return read(snapshot);
    const git = args => run('git', ['-C', repoDir,...args], { maxBuffer:96*1024*1024,timeout:180000,windowsHide:true,env:{...process.env,GIT_TERMINAL_PROMPT:'0'} });
    fs.mkdirSync(repoDir,{recursive:true});
    await git(['init','--bare','-q']);
    await git(['fetch','-q','--no-tags','--depth=1','--filter=blob:none','https://github.com/'+ref.owner+'/'+ref.repo+'.git',ref.rev === 'latest' ? 'HEAD' : ref.rev]);
    const sha=(await git(['rev-parse','FETCH_HEAD'])).stdout.trim();
    const files=(await git(['ls-tree','-rz',sha])).stdout.split('\0').filter(x=>x.startsWith('100')).map(x=>x.slice(x.indexOf('\t')+1));
    const result={sha,files}; save(snapshot,result); return result;
  })());
  return repositories.get(ref.key);
}
async function download(url, destination) {
  if(fs.existsSync(destination)) return;
  if(pending.has(destination)) return pending.get(destination);
  const task=(async()=>{
    fs.mkdirSync(path.dirname(destination),{recursive:true});
    const tmp=destination+'.'+randomUUID()+'.part';
    for(let attempt=0;;attempt++) {
      try {
        const r=await fetch(url,{signal:AbortSignal.timeout(180000)});
        if(!r.ok) {await r.body?.cancel();throw Error(r.status+' '+url);}
        await pipeline(r.body,fs.createWriteStream(tmp,{flags:'wx'}));
        fs.renameSync(tmp,destination); return;
      } catch(e) {
        fs.rmSync(tmp,{force:true});
        if(attempt>=2 || /^(404|403|451) /.test(e.message))throw e;
        await new Promise(r=>setTimeout(r,1000*(attempt+1)));
      }
    }
  })();
  pending.set(destination,task);
  try{await task;}finally{pending.delete(destination);}
}
async function install(name, route) {
  if(installed[name] || ['Bowmasters','OvO 2','OvO 3 Dimensions'].includes(name)) return;
  const input = fs.readFileSync(path.join(staticDir,route,'index.html'),'utf8');
  const id = route.split('/').filter(Boolean).at(-1);
  if(/\.swf\b|EJS_core\s*=/.test(input) || ['585','586','602','772','773','779','829','830','831','832','833'].includes(id))return;
  const links=[...new Set((input.match(/https?:\/\/[^\s"'<>`\\)]+/g)||[]).map(link => link.split(/&(?:quot|apos|gt|lt);/)[0]))];
  const replacements=new Map();
  const deps=new Map();
  for(const url of links) {
    let ref;
    try{ref=refInfo(url);}catch{continue;}
    if(!ref)continue;
    const task=deps.get(ref.key)??{ref,paths:new Set()};
    task.paths.add(ref.file);deps.set(ref.key,task);
    replacements.set(url,ref.local+ref.file.split('/').map(encodeURIComponent).join('/'));
  }
  for(const {ref,paths} of deps.values()){
    const {sha,files}=await tree(ref);
    const include=new Set();
    for(const file of paths) {
      const prefix=file.endsWith('/')||!file?file:file+'/';
      if(files.includes(file)){
        include.add(file);
        if(file.endsWith('.css')) {
          const directory = path.posix.dirname(file) + '/';
          for(const asset of files) if(asset.startsWith(directory) && /\.(?:png|gif|webp|svg|jpe?g|woff2?|ttf)$/i.test(asset)) include.add(asset);
        }
      }
      else {
        let group=files.filter(f=>f.startsWith(prefix));
        if(!prefix && group.length>7000){
          // A root containing many independent projects cannot all belong to this one game.
          const mentioned=new Set([...input.matchAll(/["'](?:\.\/)?([\w.-]+)\//g)].map(x=>x[1]));
          group=group.filter(f=>!f.includes('/')||mentioned.has(f.split('/')[0]));
        }
        if(!group.length && /(?:^|\/)(?:favicon\.ico|WebGL\.jpg)$/i.test(file))continue;
        if(!group.length)throw Error('Missing dependency '+ref.key+'/'+file);
        for(const f of group)include.add(f);
      }
    }
    const needed=[...include].filter(f=>!/(^|\/)\.|(?:^|\/)(?:node_modules|__MACOSX)\/|\.(?:exe|bat|cmd|ps1|sln|pdb|apk|dmg)$/i.test(f));
    if(!needed.length && [...paths].every(file => /(?:^|\/)(?:favicon\.ico|WebGL\.jpg)$/i.test(file))) continue;
    if(!needed.length)throw Error('Empty asset directory '+ref.key);
    await each(needed,6,async f=>{
      safeName(f);
      await download('https://raw.githubusercontent.com/'+ref.owner+'/'+ref.repo+'/'+sha+'/'+f.split('/').map(encodeURIComponent).join('/'),path.join(staticDir,ref.local,f));
    });
  }
  if(!deps.size && /<(?:base|script|img|link|source|audio|video)\b[^>]*(?:src|href)\s*=\s*["']https?:/i.test(input))throw Error('Needs non-GitHub assets');
  let html=input;
  for(const [url,local] of [...replacements].sort((a,b)=>b[0].length-a[0].length))html=html.replaceAll(url,local);
  const out=route.replace('/vendor-gn/','/downloaded/');
  fs.mkdirSync(path.join(staticDir,out),{recursive:true});
  fs.writeFileSync(path.join(staticDir,out,'index.html'),html);
  installed[name]=out;
  save(resultFile,installed);
}
await each(Object.entries(entries),6,async ([name,route])=>{
  try { await install(name,route); } catch(e){issues[name]=String(e.message).slice(0,500);save(path.join(work,'issues.json'),issues);}
});
console.log(JSON.stringify({installed:Object.keys(installed).length,failed:Object.keys(issues).length}));
