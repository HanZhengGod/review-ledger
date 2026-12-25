#!/usr/bin/env node
import { initialize, policy, readJSON, readText, claim, submit, report, markFailed } from '../lib/ledger.mjs';
import { spawn } from 'node:child_process';
import { runProvider } from '../lib/providers.mjs';
import { resolve, extname } from 'node:path';

const usage='review-ledger init LEDGER POLICY.json\nreview-ledger claim LEDGER EVIDENCE SCOPE REVIEWER\nreview-ledger submit LEDGER EVIDENCE CLAIM_TOKEN RESULT.json\nreview-ledger run LEDGER EVIDENCE SCOPE REVIEWER --allow-external TRUSTED_ADAPTER.mjs\nreview-ledger run-provider LEDGER EVIDENCE SCOPE REVIEWER --allow-external [--cli ABSOLUTE_EXECUTABLE]\nreview-ledger report LEDGER\n';
function expect(args,n) {if(args.length!==n)throw Error('Wrong argument count');}
function print(obj){console.log(JSON.stringify(obj,null,2));}
async function execute(script,payload,seconds) {
  if(extname(script)!=='.mjs')throw Error('Adapter must be a trusted .mjs script');
  // No shell, flags, evaluation or commands derived from evidence. The adapter is
  // explicitly trusted code and may spend provider quota or access the file system.
  readText(script);
  return new Promise((ok,bad)=>{
    const cp=spawn(process.execPath,[resolve(script)],{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let size=0,buf=[],done=false;
    const finish=(err,out)=>{if(done)return;done=true;clearTimeout(timer);err?bad(err):ok(out);};
    const stop=err=>{cp.kill();finish(err);};
    const timer=setTimeout(()=>stop(Error('Adapter timed out')),Math.max(1,seconds*1000-200));
    cp.stdout.on('data',d=>{size+=d.length;if(size>1024*1024)return stop(Error('Adapter response too large'));buf.push(d);});
    cp.stderr.on('data',()=>{}); // never print provider logs or credentials
    cp.on('error',e=>finish(e));
    cp.on('close',code=>{
      if(done)return;
      if(code!==0)return finish(Error('Adapter failed with code '+code));
      try{finish(null,JSON.parse(Buffer.concat(buf).toString('utf8')));}catch(e){finish(Error('Adapter returned invalid JSON'));}
    });
    cp.stdin.on('error',e=>finish(e));
    cp.stdin.end(JSON.stringify(payload));
  });
}
async function main(){
  const [cmd,...args]=process.argv.slice(2);
  if(!cmd || cmd==='--help'){console.log(usage);return;}
  switch(cmd){
    case 'init':expect(args,2);initialize(args[0],policy(readJSON(args[1])));print({status:'initialized'});break;
    case 'claim':expect(args,4);print(claim(args[0],readText(args[1]),args[2],args[3]));break;
    case 'submit':expect(args,4);print(submit(args[0],readText(args[1]),args[2],readJSON(args[3])));break;
    case 'report':expect(args,1);print(report(args[0]));break;
    case 'run':{
      expect(args,6);
      if(args[4]!=='--allow-external')throw Error('External execution requires --allow-external');
      if(extname(args[5])!=='.mjs')throw Error('Adapter must be a trusted .mjs script');
      readText(args[5]);
      const e=readText(args[1]), c=claim(args[0],e,args[2],args[3]);
      if(c.status!=='claimed'){print(c);break;}
      try{
        const result=await execute(args[5],{evidence:e.text,evidenceSha256:e.sha256,scope:args[2],reviewer:c.reviewer,rubric:c.rubric},c.leaseSeconds);
        print(submit(args[0],readText(args[1]),c.claimToken,result));
      }catch(err){markFailed(args[0],c.claimToken);throw err;}
      break;
    }
    case 'run-provider':{
      if(![5,7].includes(args.length) || args[4]!=='--allow-external' || (args.length===7 && args[5]!=='--cli'))throw Error('Provider execution requires --allow-external; optional --cli absolute path');
      const e=readText(args[1]), c=claim(args[0],e,args[2],args[3]);
      if(c.status!=='claimed'){print(c);break;}
      try {
        const result=await runProvider(c,e,args[6]);
        print(submit(args[0],readText(args[1]),c.claimToken,result));
      }catch(err){markFailed(args[0],c.claimToken);throw err;}
      break;
    }
    default:throw Error('Unknown command');
  }
}
main().catch(err=>{console.error('review-ledger: '+err.message);process.exitCode=1;});
