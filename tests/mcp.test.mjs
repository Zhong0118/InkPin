import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
async function request(file,messages){
  const child=spawn(process.execPath,['scripts/pinnote-mcp.mjs',file],{stdio:['pipe','pipe','pipe']});
  let out='';let err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
  child.stdin.end(messages.map((m,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,...m})).join('\n')+'\n');
  const code=await new Promise(resolve=>child.on('close',resolve));assert.equal(code,0,err);
  return out.trim().split('\n').map(JSON.parse);
}
test('MCP stdio initializes, lists tools and reports offline app clearly',async()=>{
  const replies=await request('/missing/pinnote-connection.json',[{method:'initialize'},{method:'tools/list'},{method:'tools/call',params:{name:'search_notes',arguments:{query:'test'}}}]);
  assert.equal(replies[0].result.serverInfo.name,'pinnote');
  assert.equal(replies[0].result.protocolVersion,'2024-11-05');
  assert.match(replies[0].result.instructions,/expectedRevision/);
  assert.equal(replies[1].result.tools.length,17);
  const createTool = replies[1].result.tools.find(t => t.name === 'create_note');
  assert.ok(createTool.inputSchema.properties.tags && createTool.inputSchema.properties.theme && createTool.inputSchema.properties.placement);
  assert.equal(replies[2].result.isError,true);
  assert.match(replies[2].result.content[0].text,/PINNOTE_UNAVAILABLE/);
});
test('MCP answers with the client protocol version when supported',async()=>{
  const [known,unknown]=await request('/missing/pinnote-connection.json',[{method:'initialize',params:{protocolVersion:'2025-06-18'}},{method:'initialize',params:{protocolVersion:'1999-01-01'}}]);
  assert.equal(known.result.protocolVersion,'2025-06-18');
  assert.equal(unknown.result.protocolVersion,'2024-11-05');
});
test('MCP connects over loopback and propagates version conflicts',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pinnote-mcp-'));
  const received=[];
  const server=createServer(socket=>{socket.once('data',data=>{const req=JSON.parse(data);received.push(req);socket.end(JSON.stringify(req.name==='read_note'?{result:{id:'a',revision:2,content:'最新'}}:{error:'VERSION_CONFLICT'})+'\n');});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const path=join(dir,'connection.json');await writeFile(path,JSON.stringify({port:server.address().port,token:'test-only'}));
    const [, ...replies]=await request(path,[{method:'initialize',params:{clientInfo:{name:'Test Client'}}},{method:'tools/call',params:{name:'read_note',arguments:{id:'a'}}},{method:'tools/call',params:{name:'update_note',arguments:{id:'a',content:'旧草稿',expectedRevision:1}}}]);
    assert.equal(received[1].client,'Test Client');
    assert.equal(JSON.parse(replies[0].result.content[0].text).revision,2);
    assert.equal(replies[1].result.isError,true);assert.match(replies[1].result.content[0].text,/VERSION_CONFLICT/);
    assert.equal(received[0].token,'test-only');assert.equal(received[1].arguments.expectedRevision,1);
  }finally{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true});}
});
test('MCP decodes UTF-8 replies split inside a multi-byte character',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pinnote-mcp-'));
  const server=createServer(socket=>{socket.once('data',()=>{
    const bytes=Buffer.from(JSON.stringify({result:{id:'a',content:'原始记录 📝'}})+'\n','utf8');
    const cut=bytes.indexOf(Buffer.from('原','utf8'))+1;
    socket.write(bytes.subarray(0,cut));setTimeout(()=>socket.end(bytes.subarray(cut)),20);
  });});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const path=join(dir,'connection.json');await writeFile(path,JSON.stringify({port:server.address().port,token:'test-only'}));
    const [reply]=await request(path,[{method:'tools/call',params:{name:'read_note',arguments:{id:'a'}}}]);
    assert.equal(JSON.parse(reply.result.content[0].text).content,'原始记录 📝');
  }finally{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true});}
});

test('new tool schemas distinguish observed task state, filters, metadata and proposals', async () => {
  const [reply] = await request('/missing/inkpin.json', [{method:'tools/list'}]);
  const schemas = Object.fromEntries(reply.result.tools.map(t => [t.name,t.inputSchema]));
  assert.equal(Object.keys(schemas).length, 17);
  for (const name of ['list_notes','search_notes']) {
    const {properties:p} = schemas[name];
    for (const field of ['tag','starred','hasOpenTasks','hasReminder','placement','lifecycle','updatedSince','limit']) assert.ok(p[field]);
    assert.equal(p.limit.maximum,100);
  }
  assert.equal(schemas.list_notes.properties.limit.default,30);
  assert.ok(schemas.search_notes.properties.match.enum.includes('all'));
  assert.equal(schemas.list_tasks.properties.checked.default,false);
  assert.deepEqual(schemas.toggle_task.required,['id','expectedRevision','lineIndex','text','checked']);
  assert.deepEqual(schemas.replace_in_note.required,['id','expectedRevision','oldText','newText']);
  assert.deepEqual(Object.keys(schemas.update_note_meta.properties),['id','tags','starred','theme','customColor']);
  assert.deepEqual(schemas.get_active_context.properties,{});
});

test('all protocols can list and render static prompts without connecting to InkPin', async () => {
  for (const protocolVersion of ['2024-11-05','2025-03-26','2025-06-18']) {
    const names = ['daily-review','triage-inbox','extract-tasks'];
    const [init,list,...rendered] = await request('/missing/inkpin.json',[
      {method:'initialize',params:{protocolVersion}},{method:'prompts/list'},
      ...names.map(name=>({method:'prompts/get',params:{name,arguments:{}}})),
    ]);
    assert.equal(init.result.protocolVersion,protocolVersion);
    assert.deepEqual(init.result.capabilities,{tools:{},prompts:{}});
    assert.deepEqual(list.result.prompts.map(p=>p.name),names);
    for (const reply of rendered) {
      const message=reply.result.messages[0];
      assert.equal(message.role,'user');
      assert.equal(message.content.type,'text');
      assert.match(message.content.text,/list_notes|get_active_context/);
    }
  }
});

test('invalid static prompt names and arguments fail with invalid params', async () => {
  const params = [{},{name:'unknown'},...[false,[],null,'text',{id:'a'}].map(args=>({name:'daily-review',arguments:args}))];
  const replies = await request('/missing/inkpin.json',params.map(params=>({method:'prompts/get',params})));
  for (const reply of replies) assert.equal(reply.error.code,-32602);
});

test('malformed mutations are rejected before contacting a client',async()=>{
  const replies=await request('/missing/inkpin.json',[
    {name:'toggle_task',arguments:{id:'a',lineIndex:0,text:'x',expectedRevision:1}},
    {name:'replace_in_note',arguments:{id:'a',oldText:'x',newText:''}},
    {name:'update_note_meta',arguments:{id:'a'}},
    {name:'update_note_meta',arguments:{id:'a',content:'no'}},
  ].map(params=>({method:'tools/call',params})));
  for(const reply of replies){
    assert.equal(reply.result.isError,true);
    assert.doesNotMatch(reply.result.content[0].text,/PINNOTE_UNAVAILABLE/);
  }
});

test('adapter preserves unchecked state, pending IDs and full-queue errors over loopback', async () => {
  const dir = await mkdtemp(join(tmpdir(),'inkpin-queue-'));
  const received = [];
  const server = createServer(socket => socket.once('data', data => {
    const request = JSON.parse(data);
    received.push(request);
    const response = request.name === 'toggle_task' ? {result:{revision:5}}
      : request.name === 'replace_in_note' ? {result:{pending:true,reviewId:'review-1'}}
      : {error:'REVIEW_QUEUE_FULL'};
    socket.end(JSON.stringify(response)+'\n');
  }));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  try {
    const path = join(dir,'connection.json');
    await writeFile(path,JSON.stringify({port:server.address().port,token:'test-only'}));
    const params = [
      {name:'toggle_task',arguments:{id:'a',expectedRevision:4,lineIndex:0,text:'',checked:false}},
      {name:'replace_in_note',arguments:{id:'a',expectedRevision:5,oldText:'old',newText:''}},
      {name:'update_note',arguments:{id:'a',expectedRevision:5,title:'A'}},
    ];
    const replies = await request(path,params.map(params => ({method:'tools/call',params})));
    assert.deepEqual(received.map(r=>r.arguments),params.map(p=>p.arguments));
    assert.deepEqual(JSON.parse(replies[1].result.content[0].text),{pending:true,reviewId:'review-1'});
    assert.equal(replies[2].result.isError,true);
    assert.equal(replies[2].result.content[0].text,'REVIEW_QUEUE_FULL');
  } finally {
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true});
  }
});
