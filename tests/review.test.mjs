import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const exports={};
let subscribe;
const api={readable:(_,start)=>{subscribe=start;},isTauri:()=>true};
runInNewContext(ts.transpileModule(readFileSync('src/lib/review.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,{exports,require:()=>api});
const {textDiff}=exports;

test('compact diff truncates only shared context and expanded diff is lossless',()=>{
  const prefix='甲'.repeat(60), suffix='尾'.repeat(60);
  const compact=textDiff(prefix+'😃'+suffix,prefix+'😅'+suffix);
  assert.equal(compact.removed,'😃');
  assert.equal(compact.added,'😅');
  assert.ok(compact.prefix.startsWith('…') && compact.suffix.endsWith('…'));
  for (const [a,b] of [['','abc'],['abc',''],['same','same'],['aaaa','aa'],[prefix+'😃'+suffix,prefix+'😅'+suffix],['a\r\nb','a\nb'],['正文','<img src="https://example.com">']]){
    const d=textDiff(a,b,true);
    assert.equal(d.prefix+d.removed+d.suffix,a);
    assert.equal(d.prefix+d.added+d.suffix,b);
  }
});

test('queue subscription observes events and ignores out-of-order replies',async()=>{
  let listener,stopped=false;
  const requests=[],results=[];
  api.listen=async(name,cb)=>{assert.equal(name,'integration-pending');listener=cb;return ()=>stopped=true;};
  api.invoke=name=>{assert.equal(name,'integration_pending');return new Promise(resolve=>requests.push(resolve));};
  const stop=subscribe(v=>results.push(v));
  await Promise.resolve();
  const newest=listener();
  requests[1](['second']); await newest;
  requests[0](['first']); await Promise.resolve();
  assert.deepEqual(results,[['second']]);
  stop();await Promise.resolve();assert.ok(stopped);
});

test('review shows proposed text without interpreting Markdown, HTML or remote images',()=>{
  const component=readFileSync('src/components/ReviewBanner.svelte','utf8');
  assert.doesNotMatch(component,/@html|<img|Milkdown|innerHTML|setInterval/);
  assert.match(component,/\{diff\.added\}/);
  assert.match(component,/integration_review/);
});
