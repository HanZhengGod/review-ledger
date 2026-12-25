import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, openSync, closeSync, lstatSync } from 'node:fs';

const hash = data => createHash('sha256').update(data).digest('hex');
const MAX_BYTES = 2 * 1024 * 1024;
const fail = msg => { throw new Error(msg); };
function exact(obj, allowed) {
  if (!obj || Array.isArray(obj) || typeof obj !== 'object' ||
      Object.keys(obj).some(k => !allowed.includes(k))) fail('Unexpected JSON structure or field');
}
function str(v, label, max=200) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\x00-\x1f]/.test(v)) fail('Invalid ' + label);
  return v.trim();
}
function int(v, label, min, max) {
  if (!Number.isSafeInteger(v) || v<min || v>max) fail('Invalid ' + label);
  return v;
}
export function readText(path, max=MAX_BYTES) {
  // Explicit files only; do not follow symbolic links or read FIFOs/devices.
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || st.size>max) fail('Expected bounded regular file');
  const b=readFileSync(path);
  if (b.length>max || b.includes(0)) fail('Evidence exceeds limit or is binary');
  return { bytes:b, text:new TextDecoder('utf-8',{fatal:true}).decode(b), sha256:hash(b) };
}
export function readJSON(path) { return JSON.parse(readText(path).text); }
export function policy(raw) {
  exact(raw,['maxAttempts','maxConcurrent','leaseSeconds','rubric','reviewers']);
  const p = {maxAttempts:int(raw.maxAttempts,'maxAttempts',1,10000),
    maxConcurrent:int(raw.maxConcurrent,'maxConcurrent',1,32),
    leaseSeconds:int(raw.leaseSeconds,'leaseSeconds',1,3600),
    rubric:str(raw.rubric,'rubric',4000),reviewers:[]};
  if (!Array.isArray(raw.reviewers) || !raw.reviewers.length || raw.reviewers.length>100) fail('Invalid reviewers');
  const ids=new Set(), profiles=new Set();
  for(const r of raw.reviewers) {
    exact(r,['id','provider','model','effort','role']);
    const row=Object.fromEntries(['id','provider','model','effort','role'].map(k=>[k,str(r[k],k)]));
    if(ids.has(row.id)) fail('Duplicate reviewer ID');
    const profile=JSON.stringify(['provider','model','effort','role'].map(k=>row[k]));
    if(profiles.has(profile)) fail('Duplicate reviewer profile');
    ids.add(row.id);profiles.add(profile);p.reviewers.push(row);
  }
  return p;
}
export function initialize(path,p) {
  closeSync(openSync(path,'wx',0o600));
  const db=new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id=1), policy TEXT NOT NULL); CREATE TABLE IF NOT EXISTS reviews (review_key TEXT PRIMARY KEY, evidence_sha TEXT NOT NULL, scope TEXT NOT NULL, reviewer TEXT NOT NULL, claim_token TEXT NOT NULL, started INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('claimed','completed','failed')), result TEXT, ended INTEGER);`);
    db.prepare('INSERT INTO settings VALUES (1,?)').run(JSON.stringify(p));
  } finally {db.close();}
}
function open(path) {
  if(!lstatSync(path).isFile()) fail('Ledger must be a regular file');
  const db=new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}
function txn(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out=fn(); db.exec('COMMIT'); return out; }
  catch(e){db.exec('ROLLBACK');throw e;}
}
function config(db) { return policy(JSON.parse(db.prepare('SELECT policy FROM settings WHERE id=1').get().policy));}
const displayedState=(row,now)=>row.state==='claimed'&&row.expires<=now?'expired':row.state;
export function claim(path, evidence, scope, id) {
  scope=str(scope,'scope',256);id=str(id,'reviewer id');
  const db=open(path);
  try {
    return txn(db,()=>{
      const p=config(db), reviewer=p.reviewers.find(r=>r.id===id);
      if(!reviewer) fail('Unknown reviewer');
      const key=hash(JSON.stringify({version:1,evidence:evidence.sha256,scope,reviewer,rubric:p.rubric}));
      const old=db.prepare('SELECT state,expires FROM reviews WHERE review_key=?').get(key);
      if(old) return {status:'duplicate',reviewKey:key,state:displayedState(old,Date.now())};
      const now=Date.now(), count=db.prepare('SELECT count(*) AS n FROM reviews').get().n;
      if(count>=p.maxAttempts) fail('Attempt budget exhausted');
      const active=db.prepare('SELECT count(*) AS n FROM reviews WHERE state=? AND expires>?').get('claimed',now).n;
      if(active>=p.maxConcurrent) fail('Concurrency budget exhausted');
      // Expired leases stay in the audit log and budget. No automatic retry.
      const token=randomUUID();
      db.prepare('INSERT INTO reviews (review_key,evidence_sha,scope,reviewer,claim_token,started,expires,state) VALUES (?,?,?,?,?,?,?,?)').run(key,evidence.sha256,scope,JSON.stringify(reviewer),token,now,now+p.leaseSeconds*1000,'claimed');
      return {status:'claimed',reviewKey:key,claimToken:token,evidenceSha256:evidence.sha256,reviewer,rubric:p.rubric,leaseSeconds:p.leaseSeconds};
    });
  } finally{db.close();}
}
function validated(result,evidence) {
  exact(result,['evidenceSha256','findings']);
  if(result.evidenceSha256!==evidence.sha256) fail('Result fingerprint does not match evidence');
  if(!Array.isArray(result.findings) || result.findings.length>100) fail('Invalid findings');
  const lines=evidence.text.split(/\r?\n/);
  return {evidenceSha256:evidence.sha256,findings:result.findings.map(f=>{
    exact(f,['severity','line','quote','message']);
    if(!['critical','high','medium','low','info'].includes(f.severity)) fail('Invalid severity');
    const line=int(f.line,'line',1,lines.length);
    const quote=str(f.quote,'quote',1000);
    if(!lines[line-1].includes(quote)) fail('Quoted evidence not found on claimed line');
    return {severity:f.severity,line,quote,message:str(f.message,'message',4000)};
  })};
}
export function submit(path,evidence,token,result) {
  const checked=validated(result,evidence), db=open(path);
  try {return txn(db,()=>{
    const row=db.prepare('SELECT * FROM reviews WHERE claim_token=?').get(token);
    if(!row || row.state!=='claimed' || row.expires<=Date.now()) fail('Unknown, completed or expired claim');
    if(row.evidence_sha!==evidence.sha256) fail('Claim fingerprint does not match evidence');
    db.prepare('UPDATE reviews SET state=?,result=?,ended=? WHERE claim_token=?').run('completed',JSON.stringify(checked),Date.now(),token);
    return {status:'completed',reviewKey:row.review_key,findings:checked.findings.length};
  });}finally{db.close();}
}
export function markFailed(path,token) {
  const db=open(path);
  try { return txn(db,()=>db.prepare('UPDATE reviews SET state=?,ended=? WHERE claim_token=? AND state=?').run('failed',Date.now(),token,'claimed')); }
  finally {db.close();}
}
export function report(path) {
  const db=open(path);
  try {
    const p=config(db);
    const rows=db.prepare('SELECT review_key,evidence_sha,scope,reviewer,started,expires,state,result,ended FROM reviews ORDER BY review_key').all();
    const groups=new Map(),now=Date.now();
    const reviews=rows.map(row=>{
      const r={reviewKey:row.review_key,evidenceSha256:row.evidence_sha,scope:row.scope,reviewer:JSON.parse(row.reviewer),started:row.started,expires:row.expires,state:displayedState(row,now),result:row.result?JSON.parse(row.result):null,ended:row.ended};
      for(const f of r.result?.findings||[]) {
        const key=hash(JSON.stringify([r.evidenceSha256,r.scope,f.line,f.quote]));
        if(!groups.has(key))groups.set(key,{evidenceSha256:r.evidenceSha256,scope:r.scope,line:f.line,quote:f.quote,mentions:[]});
        groups.get(key).mentions.push({reviewKey:r.reviewKey,reviewer:r.reviewer,...f});
      }
      return r;
    });
    return {schemaVersion:1,policy:p,attempts:rows.length,reviews,exactAnchorGroups:[...groups.values()]};
  } finally {db.close();}
}
