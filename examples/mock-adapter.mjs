// Offline example only. It is deliberately not an AI reviewer.
let raw='';
for await (const part of process.stdin) raw+=part;
const input=JSON.parse(raw);
const line=input.evidence.split(/\r?\n/).findIndex(s=>s.includes('return a - b;'));
console.log(JSON.stringify({evidenceSha256:input.evidenceSha256,findings:line<0?[]:[{
  severity:'high',line:line+1,quote:'return a - b;',message:'The function named add subtracts its operands.'
}]}));
