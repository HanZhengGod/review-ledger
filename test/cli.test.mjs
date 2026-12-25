import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
const cli=fileURLToPath(new URL('../bin/review-ledger.mjs',import.meta.url));
const mock=fileURLToPath(new URL('../examples/mock-adapter.mjs',import.meta.url));
function fixture(t,overrides={}){
  const dir=mkdtempSync(join(tmpdir(),'review-ledger-test-'));
  const db=join(dir,'ledger.sqlite'),e=join(dir,'change.diff'),cfg=join(dir,'policy.json'),result=join(dir,'result.json');
  const p={maxAttempts:10,maxConcurrent:2,leaseSeconds:30,rubric:'Evidence only',reviewers:[
    {id:'a',provider:'local',model:'m1',role:'correctness',effort:'standard'},
    {id:'b',provider:'local',model:'m2',role:'security',effort:'standard'}],...overrides};
  writeFileSync(cfg,JSON.stringify(p));writeFileSync(e,'diff\n+ return a - b;\n');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const run=(...args)=>spawnSync(process.execPath,[cli,...args],{cwd:dir,encoding:'utf8'});
  const good=(...args)=>{const r=run(...args);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  const bad=(...args)=>{const r=run(...args);assert.notEqual(r.status,0,r.stdout);return r.stderr;};
  good('init',db,cfg);
  return {dir,db,e,cfg,result,good,bad,run};
}
function make(f,c,extra={}) {
  writeFileSync(f.result,JSON.stringify({evidenceSha256:c.evidenceSha256,findings:[{severity:'high',line:2,quote:'return a - b;',message:'Incorrect operation'}],...extra}));
}
test('manual claim, submit, deterministic report, duplicate prevention',t=>{
  const f=fixture(t),c=f.good('claim',f.db,f.e,'sample:1','a');
  assert.equal(c.status,'claimed');make(f,c);
  assert.equal(f.good('submit',f.db,f.e,c.claimToken,f.result).status,'completed');
  assert.equal(f.good('claim',f.db,f.e,'sample:1','a').status,'duplicate');
  assert.match(f.bad('submit',f.db,f.e,c.claimToken,f.result),/completed/);
  const report=f.good('report',f.db);
  assert.deepEqual(report,f.good('report',f.db));
  assert.equal(report.attempts,1);assert.equal(report.reviews[0].result.findings.length,1);
  assert.ok(!JSON.stringify(report).includes(c.claimToken));
});
test('independent reviewers preserved and same anchor grouped without merging judgments',t=>{
  const f=fixture(t);
  for(const id of ['a','b']){const c=f.good('claim',f.db,f.e,'scope',id);make(f,c);f.good('submit',f.db,f.e,c.claimToken,f.result);}
  const r=f.good('report',f.db);
  assert.equal(r.reviews.length,2);assert.equal(r.exactAnchorGroups.length,1);assert.equal(r.exactAnchorGroups[0].mentions.length,2);
  assert.notEqual(r.reviews[0].reviewer.model,r.reviews[1].reviewer.model);
});
test('scope and changed bytes require separate claims; stale submission fails',t=>{
  const f=fixture(t),a=f.good('claim',f.db,f.e,'scope','a');
  assert.equal(f.good('claim',f.db,f.e,'scope2','a').status,'claimed');
  make(f,a);writeFileSync(f.e,'diff\n+ return a + b;\n');
  assert.match(f.bad('submit',f.db,f.e,a.claimToken,f.result),/fingerprint/);
});
test('malformed findings and made up quote rejected',t=>{
  const f=fixture(t),c=f.good('claim',f.db,f.e,'scope','a');
  make(f,c,{findings:[{severity:'high',line:2,quote:'something else',message:'wrong'}]});
  assert.match(f.bad('submit',f.db,f.e,c.claimToken,f.result),/not found/);
  writeFileSync(f.result,'{bad');f.bad('submit',f.db,f.e,c.claimToken,f.result);
  assert.equal(f.good('report',f.db).reviews[0].state,'claimed');
});
test('atomic same-review concurrent claims; distinct reviewers use separate budget',async t=>{
  const f=fixture(t,{maxAttempts:2,maxConcurrent:1});
  const execute=()=>new Promise((ok,bad)=>{
    const p=spawn(process.execPath,[cli,'claim',f.db,f.e,'scope','a'],{cwd:f.dir});
    let o='',err='';p.stdout.on('data',d=>o+=d);p.stderr.on('data',d=>err+=d);p.on('error',bad);p.on('close',code=>code===0?ok(JSON.parse(o)):bad(Error(err)));
  });
  const [a,b]=await Promise.all([execute(),execute()]);
  assert.deepEqual([a.status,b.status].sort(),['claimed','duplicate']);
  assert.match(f.bad('claim',f.db,f.e,'scope','b'),/Concurrency/);
  const c=a.status==='claimed'?a:b;make(f,c);f.good('submit',f.db,f.e,c.claimToken,f.result);
  const d=f.good('claim',f.db,f.e,'scope','b');assert.equal(d.status,'claimed');
  assert.match(f.bad('claim',f.db,f.e,'scope2','a'),/Attempt budget/);
});
test('expired claims never retry silently and stale results cannot be accepted',async t=>{
  const f=fixture(t,{leaseSeconds:1});
  const c=f.good('claim',f.db,f.e,'scope','a');await delay(1200);make(f,c);
  assert.match(f.bad('submit',f.db,f.e,c.claimToken,f.result),/expired/);
  assert.equal(f.good('claim',f.db,f.e,'scope','a').state,'expired');
  const report=f.good('report',f.db);assert.equal(report.reviews[0].state,'expired');assert.equal(report.attempts,1);assert.equal(report.reviews[0].ended,null);
});
test('mock adapter only runs with explicit opt-in; result roundtrip',t=>{
  const f=fixture(t);
  assert.match(f.bad('run',f.db,f.e,'scope','a','--nope',mock),/allow-external/);
  assert.equal(f.good('report',f.db).attempts,0);
  assert.equal(f.good('run',f.db,f.e,'scope','a','--allow-external',mock).status,'completed');
  assert.equal(f.good('report',f.db).reviews[0].result.findings.length,1);
});
test('adapter failure recorded; malicious arguments and paths not interpreted',t=>{
  const f=fixture(t);
  const marker=join(f.dir,'marker'), bad=join(f.dir,'bad.mjs');
  writeFileSync(bad,"throw Error('deliberate');");
  const nasty='scope; echo unexpected > marker';
  assert.match(f.bad('run',f.db,f.e,nasty,'a','--allow-external',bad),/Adapter failed/);
  assert.equal(f.good('report',f.db).reviews[0].state,'failed');
  assert.throws(()=>readFileSync(marker),/ENOENT/);
  assert.match(f.bad('run',f.db,f.e,'scope','b','--allow-external','bad.mjs;echo injected'),/trusted/);
  f.bad('claim',f.db,f.dir,'scope','b'); // directory
  writeFileSync(f.e,Buffer.from([0,1,2]));assert.match(f.bad('claim',f.db,f.e,'scope','b'),/binary/);
});
test('duplicate reviewer config and existing ledger rejected',t=>{
  const f=fixture(t);
  f.bad('init',f.db,f.cfg);
  const p=JSON.parse(readFileSync(f.cfg,'utf8'));p.reviewers[1]={...p.reviewers[0],id:'different'};
  writeFileSync(f.cfg,JSON.stringify(p));
  assert.match(f.bad('init',join(f.dir,'another.sqlite'),f.cfg),/Duplicate reviewer profile/);
});

const bundledReviewers=[
  {id:'a',provider:'codex',model:'test-codex',role:'correctness',effort:'medium'},
  {id:'b',provider:'claude',model:'test-claude',role:'security',effort:'high'}
];
const fakeCLI=String.raw`
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
let input='';for await(const chunk of process.stdin)input+=chunk;
const args=process.argv.slice(2);
const codex=args.includes('exec'), get=flag=>args[args.indexOf(flag)+1];
assert.deepEqual(readdirSync(process.cwd()),['response-schema.json']);
const schema=JSON.parse(readFileSync(join(process.cwd(),'response-schema.json'),'utf8'));
assert.deepEqual(schema.required,['evidenceSha256','findings']);
if(codex){
  assert.equal(get('-a'),'never');assert.equal(get('--sandbox'),'read-only');
  assert.equal(get('--cd'),process.cwd());assert.equal(get('--model'),'test-codex');
  assert.equal(get('-c'),'model_reasoning_effort="medium"');
  for(const flag of ['--ephemeral','--ignore-user-config','--ignore-rules','--skip-git-repo-check','--output-schema'])assert.ok(args.includes(flag),flag);
}else{
  assert.equal(get('--model'),'test-claude');assert.equal(get('--effort'),'high');
  assert.equal(get('--tools'),'');assert.equal(get('--permission-mode'),'plan');
  assert.deepEqual(JSON.parse(get('--mcp-config')),{mcpServers:{}});
  assert.deepEqual(JSON.parse(get('--json-schema')),schema);
  for(const flag of ['--restricted','--safe-mode','--strict-mcp-config','--no-chrome','--no-session-persistence','--disable-slash-commands'])assert.ok(args.includes(flag),flag);
}
const data=JSON.parse(input.slice(input.indexOf('\n')+1));
assert.deepEqual(Object.keys(data).sort(),['evidence','evidenceSha256','role','rubric']);
assert.equal(data.evidence,'diff\n+ return a - b;\n');
assert.equal(data.role,codex?'correctness':'security');
const result={evidenceSha256:data.evidenceSha256,findings:[{severity:'high',line:2,quote:'return a - b;',message:codex?'Incorrect operation':'Potential integrity issue'}]};
console.log(JSON.stringify(codex?result:{subtype:'success',is_error:false,structured_output:result}));
`;
test('bundled Codex and Claude adapter roundtrip through separate fake CLI processes',t=>{
  const f=fixture(t,{reviewers:bundledReviewers});
  const fake=join(f.dir,'fake-cli.mjs');writeFileSync(fake,fakeCLI);
  assert.match(f.bad('run-provider',f.db,f.e,'scope','a','--nope','--cli',fake),/allow-external/);
  for(const id of ['a','b']){
    const run=()=>f.good('run-provider',f.db,f.e,'scope',id,'--allow-external','--cli',fake);
    assert.equal(run().status,'completed');assert.equal(run().status,'duplicate');
  }
  const r=f.good('report',f.db);
  assert.equal(r.attempts,2);assert.equal(r.exactAnchorGroups[0].mentions.length,2);
});
test('provider malformed and failed structured responses are rejected, no retry',t=>{
  const f=fixture(t,{reviewers:bundledReviewers});
  const fake=join(f.dir,'fake-cli.mjs');
  writeFileSync(fake,"for await (const c of process.stdin) {} console.log('not JSON');");
  assert.match(f.bad('run-provider',f.db,f.e,'scope','a','--allow-external','--cli',fake),/invalid JSON/);
  writeFileSync(fake,"for await (const c of process.stdin) {} console.log(JSON.stringify({subtype:'error',is_error:true}));");
  assert.match(f.bad('run-provider',f.db,f.e,'scope','b','--allow-external','--cli',fake),/successful structured/);
  assert.equal(f.good('run-provider',f.db,f.e,'scope','a','--allow-external','--cli',fake).status,'duplicate');
  assert.ok(f.good('report',f.db).reviews.every(r=>r.state==='failed'));
});
test('provider timeout and shell wrappers fail closed',t=>{
  const f=fixture(t,{reviewers:bundledReviewers,leaseSeconds:1});
  const fake=join(f.dir,'fake-cli.mjs');writeFileSync(fake,"await new Promise(r=>setTimeout(r,15000));");
  assert.match(f.bad('run-provider',f.db,f.e,'scope','a','--allow-external','--cli',fake),/timed out|stdin failed/);
  const wrapper=join(f.dir,'fake.cmd');writeFileSync(wrapper,'echo should not run');
  assert.match(f.bad('run-provider',f.db,f.e,'scope','b','--allow-external','--cli',wrapper),/Shell wrappers/);
});

for(const brokenPipe of [true,false])test('trusted adapter stops direct child: '+(brokenPipe?'closed stdin':'deadline'),t=>{
  const f=fixture(t,{leaseSeconds:brokenPipe?5:2}),adapter=join(f.dir,'test-adapter.mjs'),marker=join(f.dir,'pid');
  writeFileSync(f.e,'x'.repeat(1700000));
  writeFileSync(adapter,"import fs from 'node:fs';fs.writeFileSync(new URL('./pid',import.meta.url),String(process.pid));process.on('SIGTERM',()=>{});"+(brokenPipe?"process.stdin.destroy();try{fs.closeSync(0)}catch{};":"process.stdin.resume();")+"setTimeout(()=>{},10000);");
  const args=['run',f.db,f.e,'scope','a','--allow-external',adapter];
  const r=spawnSync(process.execPath,[cli,...args],{cwd:f.dir,encoding:'utf8',timeout:8000});
  assert.equal(r.error,undefined);assert.equal(r.status,1);
  assert.match(r.stderr,brokenPipe && process.platform!=='win32'?/stdin failed/:/stdin failed|timed out/);
  const pid=Number(readFileSync(marker,'utf8'));assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  assert.equal(f.good(...args).state,'failed');assert.equal(f.good('report',f.db).attempts,1);
});
