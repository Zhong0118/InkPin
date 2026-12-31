import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const body = { id:'a', title:'"会议"', content:'多行\n```\n<img src="https://example.com/">', revision:8, tags:['项目'], window:{x:99} };
function fixture(overrides={}) {
  const exports={}, calls=[];
  const store={
    async flushNoteSave(id){ calls.push('save '+id); },
    hasLocalEdits:()=>false, noteConflict:()=>undefined,
    NoteConflictError:class extends Error { constructor(){ super('conflict'); } },
    async invoke(name,{id}){ calls.push(name+' '+id);return body; },
    ...overrides,
  };
  runInNewContext(ts.transpileModule(readFileSync('src/lib/aiContext.ts','utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText,{exports,require:()=>store,navigator:{clipboard:{writeText:text=>calls.push(text)}}});
  const copy=()=>exports.copyAIContext('a',()=>calls.push('ime'),()=>calls.push('flush'));
  return {calls,copy,...exports};
}

test('clipboard contains the saved snapshot and only the write-back fields',async()=>{
  const {copy,calls,formatAIContext}=fixture();
  await copy();
  const text=calls.pop();
  assert.deepEqual(calls,['ime','flush','save a','saved_note_for_copy a','ime']);
  assert.match(text,/expectedRevision/);
  assert.deepEqual(JSON.parse(text.slice(text.indexOf('\n'))),{
    noteId:'a',title:body.title,content:body.content,revision:8,tags:body.tags,
  });
  assert.deepEqual(JSON.parse(formatAIContext({...body,tags:undefined}).split('\n').slice(1).join('\n')).tags,[]);
});

test('composition, failed save, conflict, fresh input and remote drafts all prevent copying',async()=>{
  const {copyAIContext,calls}=fixture();
  await assert.rejects(copyAIContext('a',()=>{throw Error('IME');},()=>calls.push('flush')),/IME/);
  assert.deepEqual(calls,[]);
  for(const overrides of [
    {flushNoteSave:()=>{throw Error('disk');}},{noteConflict:()=>true},{hasLocalEdits:()=>true},
    {invoke:()=>{throw Error('EDITOR_BUSY');}},
  ]){
    const f=fixture(overrides);
    await assert.rejects(f.copy(),/disk|conflict|编辑|EDITOR_BUSY/);
    assert.ok(f.calls.every(line=>!line.includes('expectedRevision')));
  }
});
