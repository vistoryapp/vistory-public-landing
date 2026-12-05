const test = require('node:test');
const assert = require('node:assert/strict');
const collection='11111111-1111-4111-8111-111111111111';
const request='22222222-2222-4222-8222-222222222222';
const revision='33333333-3333-4333-8333-333333333333';
const marker='44444444-4444-4444-8444-444444444444';
const event='55555555-5555-4555-8555-555555555555';
const challenge='66666666-6666-4666-8666-666666666666';
const ready={status:'ready',collection_id:collection,collection_event_id:event,marker_id:marker,group_ids:[null],revision_id:revision,title:'TITLE MUST NOT ENTER GENERATION',narrative:'Only collected revision N narrative.'};
const question={question:'What happened?',answer_a:'A',answer_b:'B',answer_c:'C',answer_d:'D',correct_answer:'a'};
function reply(value,status=200){return {ok:status>=200&&status<300,status,json:async()=>value};}
function response(){return {headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;},end(){return this;}};}
function req(overrides={}){return {method:'POST',headers:{authorization:'Bearer disposable-user-token'},body:{collection_id:collection,request_id:request},socket:{remoteAddress:'127.0.0.1'},...overrides};}
async function run(overrides={},steps=[]){
 const prior=global.fetch;const calls=[];const persisted=[];
 process.env.ANTHROPIC_API_KEY='disposable-llm-key';
 process.env.SUPABASE_URL='https://local.test';
 process.env.SUPABASE_SERVICE_ROLE_KEY='disposable-service-key';
 delete require.cache[require.resolve('../api/trivia-generate')];
 const handler=require('../api/trivia-generate');
 global.fetch=async(url,options={})=>{
  calls.push({url:String(url),options});
  if(String(url).includes('/rest/v1/trivia_challenges')){
   if(options.method!=='POST')return reply(persisted);
   if(!steps.length)throw new Error('UNEXPECTED NETWORK CALL: '+url);
   const step=steps.shift();if(step instanceof Error)throw step;
   const output=typeof step==='function'?await step(url,options):step;
   if(output.ok){
    const requestRows=Array.isArray(JSON.parse(options.body))?JSON.parse(options.body):[JSON.parse(options.body)];
    const returned=await output.json();
    requestRows.forEach((row,index)=>{const id=returned[index]?.id||returned[0]?.id;if(id)persisted.push({id,group_id:row.group_id});});
   }else if(output.status===409&&steps.length){
    const next=steps.shift();if(next instanceof Error)throw next;
    const discovered=typeof next==='function'?await next(url,options):next;
    persisted.push(...await discovered.json());
   }
   return output;
  }
  if(!steps.length)throw new Error('UNEXPECTED NETWORK CALL: '+url);
  const step=steps.shift();if(step instanceof Error)throw step;return typeof step==='function'?step(url,options):step;
 };
 const res=response();
 try{await handler(req(overrides),res);}finally{global.fetch=prior;}
 assert.equal(steps.length,0,'all expected boundary calls were exercised');
 return {res,calls};
}
const auth=()=>reply({id:'disposable-user'});
const model=(q=question)=>reply({content:[{type:'text',text:JSON.stringify(q)}]});
function status(result,code,bodyCode){assert.equal(result.res.statusCode,code);if(bodyCode)assert.equal(result.res.body.code,bodyCode);}
function noPrivileged(calls){assert.equal(calls.some(c=>c.url.includes('anthropic')||c.options.headers?.Authorization==='Bearer disposable-service-key'),false);}

test('T01 missing authentication makes zero service calls',async()=>{const r=await run({headers:{}});status(r,401,'authentication_required');assert.equal(r.calls.length,0);});
for(const token of ['invalid-token','expired-token']){
 test('T02 '+token+' denied before RPC/generation',async()=>{const r=await run({headers:{authorization:'Bearer '+token}},[reply({},401)]);status(r,401,'authentication_required');assert.equal(r.calls.length,1);noPrivileged(r.calls);});
}
for(const field of ['user_id','owner_id','narrative','title','marker_id','revision_id','institution_id','content_version','classification','group_id','marker_description']){
 test('T05/T14/T23/T38 rejects client override '+field,async()=>{const r=await run({body:{collection_id:collection,request_id:request,[field]:'FORGED'}});status(r,400,'invalid_request');assert.equal(r.calls.length,0);});
}
for(const body of [null,[],{},'{bad', {collection_id:collection,request_id:'invalid'}, {collection_id:'invalid',request_id:request}]){
 test('T38 validates exact minimum payload '+JSON.stringify(body),async()=>{status(await run({body}),400,'invalid_request');});
}
for(const code of ['collection_not_owned','collection_not_found','legacy_revision_unresolved','trivia_not_eligible','revision_binding_invalid']){
 test('T04/T06/T08/T16/T17 authorization denial '+code,async()=>{const r=await run({},[auth(),reply({status:'denied',code})]);status(r,403,code);assert.equal(r.calls.length,2);noPrivileged(r.calls);});
}
test('T21 changed-input request conflict does not generate',async()=>{const r=await run({},[auth(),reply({status:'conflict',code:'idempotency_conflict'})]);status(r,409,'idempotency_conflict');noPrivileged(r.calls);});
test('T19/T20/T26 successful replay returns exact challenge without generation',async()=>{const r=await run({},[auth(),reply({status:'already_applied',challenge_id:challenge})]);status(r,200);assert.deepEqual(r.res.body,{id:challenge,status:'already_applied'});assert.equal(r.calls.length,2);});
test('T03/T09/T10/T37 minimum input uses user bearer for authentication and RPC',async()=>{
 const r=await run({},[auth(),reply(ready),model(),reply([{id:challenge}],201)]);
 status(r,200);assert.deepEqual(JSON.parse(r.calls[1].options.body),{p_collection_id:collection,p_request_id:request});
 assert.equal(r.calls[0].options.headers.Authorization,'Bearer disposable-user-token');
 assert.equal(r.calls[1].options.headers.Authorization,'Bearer disposable-user-token');
 assert.equal(r.calls[4].options.headers.Authorization,'Bearer disposable-service-key');
});
test('T39/T40 generation uses only immutable narrative, excluding title and metadata',async()=>{
 const r=await run({},[auth(),reply({...ready,citations:'CITATIONS MUST NOT ENTER GENERATION',classification:'CLASSIFICATION MUST NOT ENTER GENERATION'}),model(),reply([{id:challenge}],201)]);
 const prompt=JSON.parse(r.calls[2].options.body).messages[0].content;
 assert.ok(prompt.includes(ready.narrative));assert.ok(!prompt.includes(ready.title));assert.ok(!prompt.includes('CITATIONS MUST'));assert.ok(!prompt.includes('CLASSIFICATION MUST'));
});
test('T41 generated JSON cannot replace persisted provenance or inject extra fields',async()=>{
 const r=await run({},[auth(),reply(ready),model({...question,collection_id:'forged',marker_content_revision_id:'forged',marker_id:'forged',group_id:'forged',content_revision_binding_status:'not_applicable',id:'forged',extra:'forged'}),reply([{id:challenge}],201)]);
 const row=JSON.parse(r.calls[4].options.body);
 assert.equal(row.collection_id,collection);assert.equal(row.marker_content_revision_id,revision);assert.equal(row.marker_id,marker);assert.equal(row.group_id,null);assert.equal(row.content_revision_binding_status,'bound');assert.equal(row.id,undefined);assert.equal(row.extra,undefined);
});
test('T41 scheduling and group use trusted preparation',async()=>{
 const group='77777777-7777-4777-8777-777777777777';const before=Date.now();
  const r=await run({},[auth(),reply({...ready,group_ids:[group]}),model(),reply([{id:challenge}],201)]);
 const row=JSON.parse(r.calls[4].options.body);assert.equal(row.group_id,group);assert.equal(row.collection_event_id,event);
 assert.ok(Date.parse(row.fires_at)>=before+3600000);assert.equal(Date.parse(row.closes_at)-Date.parse(row.fires_at),24*3600000);
});
for(const stage of ['auth','rpc','model','persist']){
 test('T42 '+stage+' transport failure never reports successful generation',async()=>{
  const steps=stage==='auth'?[new Error('offline')]:stage==='rpc'?[auth(),new Error('offline')]:stage==='model'?[auth(),reply(ready),new Error('offline')]:[auth(),reply(ready),model(),new Error('offline')];
  const r=await run({},steps);status(r,502,'service_unavailable');
 });
}
for(const stage of ['rpc','model','persist']){
 test('T42 '+stage+' non-success response is a failure',async()=>{
  const steps=stage==='rpc'?[auth(),reply({},500)]:stage==='model'?[auth(),reply(ready),reply({},500)]:[auth(),reply(ready),model(),reply({},500)];
  status(await run({},steps),502,'service_unavailable');
 });
}
for(const stage of ['auth','model']){
 test('T42 malformed '+stage+' JSON is safely rejected',async()=>{
  const malformed={ok:true,status:200,json:async()=>{throw new SyntaxError('bad json');}};
  const steps=stage==='auth'?[malformed]:[auth(),reply(ready),malformed];
  status(await run({},steps),502,'service_unavailable');
 });
}
test('T42 invalid model answer cannot persist',async()=>{status(await run({},[auth(),reply(ready),model({...question,correct_answer:'z'})]),502,'service_unavailable');});
test('T42 conflicting persistence without a found challenge cannot look successful',async()=>{status(await run({},[auth(),reply(ready),model(),reply({},409),reply([])]),502,'service_unavailable');});
test('T42 failed conflict lookup cannot look successful',async()=>{status(await run({},[auth(),reply(ready),model(),reply({},409),reply({},500)]),502,'service_unavailable');});
test('T42 empty persistence response cannot look successful',async()=>{status(await run({},[auth(),reply(ready),model(),reply([],201)]),502,'service_unavailable');});
test('T27/T43 concurrent persistence conflict returns existing exact challenge',async()=>{
 const r=await run({},[auth(),reply(ready),model(),reply({},409),reply([{id:challenge}])]);status(r,200);
 assert.deepEqual(r.res.body,{id:challenge,status:'already_applied'});assert.ok(r.calls[5].url.includes('collection_id=eq.'+collection));
});
test('T44 server-derived multi-group audience creates isolated challenges for every group',async()=>{
 const groupA='77777777-7777-4777-8777-777777777777',groupB='88888888-8888-4888-8888-888888888888';
 const second='99999999-9999-4999-8999-999999999999';
 const r=await run({},[auth(),reply({...ready,group_ids:[groupA,groupB]}),model(),reply([{id:challenge},{id:second}],201)]);
 status(r,200);const rows=JSON.parse(r.calls[4].options.body);
 assert.equal(rows.length,2);assert.deepEqual(rows.map(row=>row.group_id),[groupA,groupB]);
 assert.ok(rows.every(row=>row.collection_id===collection&&row.marker_content_revision_id===revision&&row.content_revision_binding_status==='bound'));
});
test('T44 fails closed when the server does not return the audience snapshot',async()=>{
 const r=await run({},[auth(),reply({...ready,group_ids:undefined,group_id:null})]);
 status(r,502,'service_unavailable');
 assert.equal(r.calls.length,2);
});
test('T43 retry after generation failure preserves source and later succeeds',async()=>{
 const first=await run({},[auth(),reply(ready),reply({},503)]);status(first,502);
 const second=await run({},[auth(),reply(ready),model(),reply([{id:challenge}],201)]);status(second,200);
 assert.equal(first.calls[1].options.body,second.calls[1].options.body);assert.equal(JSON.parse(second.calls[4].options.body).marker_content_revision_id,revision);
});
test('T37 rejects disallowed browser origin without service use',async()=>{status(await run({headers:{origin:'https://evil.test',authorization:'Bearer x'}}),403,'origin_not_allowed');});
test('T37 GET cannot trigger generation',async()=>{status(await run({method:'GET'}),405,'method_not_allowed');});
