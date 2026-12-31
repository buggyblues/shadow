// Linux lab only. Requires a fresh test PostgreSQL with cloud migrations,
// an exported application.native-model.v1 SQL projection and a native-lab build.
// Generate all credentials in process. No network model, account or wallet.
import { createCipheriv,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createServer,request} from 'node:http'
import {spawn} from 'node:child_process'
import assert from 'node:assert/strict'
import postgres from 'postgres'

process.umask(0o077)
const env=process.env
assert.equal(process.platform,'linux')
assert.equal(env.NINOID_FIXTURE_ONLY,'disposable')
const url=new URL(env.TEST_DATABASE_URL)
assert.equal(url.hostname,'127.0.0.1')
assert.ok(url.protocol==='postgresql:'||url.protocol==='postgres:')
assert.equal(url.search,'')
const bin=resolve(env.NATIVE_BINARY)
const migrations=resolve(env.NATIVE_MIGRATIONS)
const ns='load_'+randomBytes(9).toString('hex')
const dir=fs.mkdtempSync(join(tmpdir(),'nmb-'))
const socket=join(dir,'gateway.sock'), backend=join(dir,'fixture.sock')
const model='openai/deepseek-flash'
const sign=randomBytes(32),vault=randomBytes(32)
const secret=key=>fs.writeFileSync(join(dir,key===vault?'vault':'sign'),key.toString('hex'),{mode:0o600,flag:'wx'})
secret(sign)
secret(vault)
const rolePW=randomBytes(24).toString('hex')
const pg=postgres(url.href,{max:1,onnotice:()=>{},connect_timeout:3})
const tables=['cloud_hostings','cloud_hosting_revisions','cloud_hosting_operations','cloud_harness_nodes','cloud_harness_leases','cloud_studio_hostings','cloud_harness_checkpoints','cloud_workstations','cloud_compute_allocations','cloud_computers','cloud_access_nodes','sandbox_snapshots']
const n=1000
const credentials=new Map()
const actors=Array.from({length:n},(_,i)=>{
 const uid=randomUUID(),credential=randomUUID(),lease=randomBytes(32).toString('hex')
 const key='ninoid-fixture-'+randomBytes(32).toString('hex')
 credentials.set('Bearer '+key,i+1)
 const iv=randomBytes(12),enc=createCipheriv('aes-256-gcm',vault,iv)
 enc.setAAD(Buffer.from(JSON.stringify(['account-model-connection',credential,uid,'ninoid.model-providers:deepseek','openai-compatible','https://api.deepseek.com/v1'])))
 const body=Buffer.concat([enc.update(key),enc.final()])
 return {num:i+1,uid,id:randomUUID(),project:'project-'+i,bot:'agent-'+randomBytes(16).toString('hex'),credential,grant_id:randomUUID(),operation:randomUUID(),claim:randomUUID(),lease,sealed:Buffer.concat([iv,enc.getAuthTag(),body]).toString('base64')}
})
let lag=15,attended=0,misroutes=0,inFlight=0,high=0
const fixture=createServer(async(req,res)=>{
 try{
  const parts=[]
  for await (const p of req)parts.push(p)
  const sent=JSON.parse(Buffer.concat(parts))
  if(req.headers.host!=='api.deepseek.com'||req.url!=='/v1/responses'||req.method!=='POST'||sent.model!=='deepseek-flash'||sent.store!==false||!sent.actor_marker||credentials.get(req.headers.authorization)!==sent.actor_marker){
   misroutes++
   return res.writeHead(403).end()
  }
  attended++
  high=Math.max(high,++inFlight)
  res.once('close',()=>inFlight--)
  await wait(lag)
  if(!res.destroyed)res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({status:'completed',usage:{input_tokens:160,output_tokens:4,total_tokens:164},output_text:'PONG42'}))
 }catch{res.writeHead(400).end()}
})
let proc,role=false,schema=false
function out(value){console.log(JSON.stringify(value))}
const sql=async s=>await pg.unsafe(s)
async function seed(){
 await sql('create schema '+ns)
 schema=true
 await sql('set search_path='+ns+',pg_temp')
 for(const name of tables)await sql('create table '+name+' (like public.'+name+' including all)')
 await sql(`-- Populated only in a fresh, temporary schema. Keep the same indexes and
-- constraints as deployed cloud tables without copying any production rows.
CREATE TABLE studio_projects(id text primary key,owner_id text,space_id text,status text);
CREATE TABLE studio_provider_credentials(id uuid primary key,owner_id text,space_id text,provider_id text,protocol text,endpoint text,revision integer,sealed text,models jsonb,label text);
CREATE TABLE studio_model_grants(id uuid primary key,project_id text,credential_id uuid,audience text,revision integer,policy jsonb,status text);
CREATE INDEX grant_by_project ON studio_model_grants(project_id,credential_id);
CREATE TABLE studio_service_access_v1(project_key text,actor_id text,role text,primary key(project_key,actor_id));
CREATE TABLE application_subjects_v1(resource_id text,subject_id text,actor_id text,primary key(resource_id,subject_id));
CREATE TABLE application_model_claims_v1(resource_id text,subject_id text,actor_id text,operation_id uuid primary key,claim_id uuid,generation int);
CREATE TABLE load_actors(num integer primary key,uid uuid,id uuid,project text,bot text,credential uuid,grant_id uuid,operation uuid,claim uuid,lease text,sealed text);
`)
 await sql(fs.readFileSync(env.NATIVE_PROJECTION,'utf8'))
 for(const file of fs.readdirSync(migrations).sort().filter(f=>/^(0153|0154|0158|0160|0161|0162|0163|0164)_.*\.sql$/.test(f)))await sql(fs.readFileSync(join(migrations,file),'utf8'))
 await pg`insert into load_actors ${pg(actors)}`
 await sql(`ALTER TABLE load_actors ADD COLUMN machine uuid DEFAULT gen_random_uuid();
ALTER TABLE load_actors ADD COLUMN node text GENERATED ALWAYS AS ('node-'||((num-1)/8)::text) STORED;
ALTER TABLE load_actors ADD COLUMN build jsonb DEFAULT '{"imageId":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","harnessId":"ninoid-opencode","releaseId":"opencode","sdkVersion":"1.0.0","harnessVersion":"2.6.7"}';
INSERT INTO cloud_native_prices(model,slot_micros_hour,input_micros,output_micros,max_tokens,model_budget_micros) VALUES ('openai/deepseek-flash',36000,1,2,90000,1000000000);
INSERT INTO studio_projects SELECT project,uid::text,null,'active' FROM load_actors;
INSERT INTO studio_provider_credentials SELECT credential,uid::text,null,'ninoid.model-providers:deepseek','openai-compatible','https://api.deepseek.com/v1',1,sealed,'[{"id":"deepseek-flash","capabilities":["model.text.fast"]}]'::jsonb,'load' FROM load_actors;
INSERT INTO studio_model_grants SELECT grant_id,project,credential,'project',1,jsonb_build_object('projectOwner',uid::text,'spaceId',null,'models',jsonb_build_array('deepseek-flash'),'capabilities',jsonb_build_array('model.text.fast'),'bots',jsonb_build_array(bot)),'active' FROM load_actors;
INSERT INTO studio_service_access_v1 SELECT project,uid::text,'owner' FROM load_actors;
INSERT INTO application_subjects_v1 SELECT project,bot,uid::text FROM load_actors;
INSERT INTO application_model_claims_v1 SELECT project,bot,uid::text,operation,claim,1 FROM load_actors;
INSERT INTO studio_native_model_bindings(project_id,bot_id,actor_id,grant_id,credential_id,credential_revision,model)
 SELECT project,bot,uid::text,grant_id,credential,1,'openai/deepseek-flash' FROM load_actors;
INSERT INTO cloud_computers(id,user_id,workspace_id,public_id,request_key,request_digest)
 SELECT machine,uid,gen_random_uuid(),'test-'||num,gen_random_uuid(),repeat('b',64) FROM load_actors;
INSERT INTO cloud_hostings(id,user_id,name,desired,daemon,phase,observed_revision,observed_generation,heartbeat_at,cpu,memory_mib,disk_mib)
 SELECT id,uid,'test','running',node,'ready',1,1,now(),1,1536,512 FROM load_actors;
INSERT INTO cloud_hosting_revisions(hosting_id,revision,release) SELECT id,1,build FROM load_actors;
INSERT INTO cloud_studio_hostings(computer_id,hosting_id,user_id,project_id,bot_id,intent,revision,model,request_digest,computer_access)
 SELECT machine,id,uid,project,bot,gen_random_uuid(),1,'openai/deepseek-flash',repeat('c',64),'isolated' FROM load_actors;
INSERT INTO cloud_harness_nodes(daemon,slots,cpu,memory_mib,disk_mib,expires_at,studio,offers)
 SELECT node,8,8,12288,4096,now()+interval '30 minutes',jsonb_build_object('release',build,'model','openai/deepseek-flash','users',jsonb_agg(uid::text)),jsonb_object_agg(id::text||':'||uid::text||':opencode:'||(build->>'imageId'),'isolated') FROM load_actors GROUP BY node,build;
INSERT INTO cloud_harness_leases(hosting_id,daemon,token,identity,expires_at,studio_credential_hash)
 SELECT id,node,gen_random_uuid(),'isolated',now()+interval '30 minutes',lease FROM load_actors;
`)
 for(const r of await sql("select tablename from pg_tables where schemaname=current_schema()"))await pg`analyze ${pg(r.tablename)}`
 assert.equal((await sql('select count(*) n from cloud_harness_leases'))[0].n|0,n)
 await sql("create role "+ns+" login password '"+rolePW+"'")
 role=true
 await sql("grant usage on schema "+ns+" to "+ns)
 await sql("grant execute on function native_claim_v1(text,text,text,text,integer),native_reserve_v1(text,text,text,text,integer,text),native_finish_v1(text,text,integer,integer,text,text),native_connection_v1(text,text,text,text,integer,text) to "+ns)
 const [row]=await pg`select has_table_privilege(${ns},'studio_provider_credentials','SELECT') as canread`
 assert(!row.canread)
}
async function boot(){
 const uri=new URL(url.href)
 uri.username=ns;uri.password=rolePW;uri.search='?options='+encodeURIComponent('-csearch_path='+ns)
 proc=spawn(bin,['--socket',socket,'--fixture-socket',backend,'--vault-key',join(dir,'vault'),'--signing-key',join(dir,'sign'),'--parallel','32','--per-principal','8','--inference-timeout-secs','12'],{stdio:'ignore',env:{DATABASE_URL:uri.href,LANG:'C'}})
 for(let i=0;i<120;i++){
  await wait(20)
  assert.equal(proc.exitCode,null,'gateway boot')
  if(fs.existsSync(socket))return
 }
 throw Error('No socket')
}
async function stop(){
 if(proc?.pid&&proc.exitCode===null&&proc.signalCode===null){
  const stopped=once(proc,'exit')
  proc.kill('SIGTERM')
  await stopped
 }
 proc=null
}
function send(a,requestId=randomUUID(),proof=a){
 const start=performance.now()
 const mac=createHmac('sha256',sign).update('ninoid-native-v1/'+proof.lease+'/'+model).digest('hex')
 return new Promise(resolve=>{
  const done=code=>resolve({ms:performance.now()-start,code})
  const q=request({socketPath:socket,agent:false,path:'/v1/responses',method:'POST',headers:{'content-type':'application/json','authorization':'Bearer nm1_'+proof.lease+'_'+mac,'x-ninoid-request':requestId,'x-ninoid-claim':a.claim,'x-ninoid-turn':a.operation,'x-ninoid-generation':'1'}},r=>{
   let body=''
   r.setEncoding('utf8').on('data',part=>body+=part).on('error',()=>done(0)).on('end',()=>done(r.statusCode===200&&!body.includes('PONG42')?599:r.statusCode))
  })
  q.on('error',()=>done(0));q.setTimeout(17000,()=>q.destroy())
  q.end(JSON.stringify({input:[{role:'user',content:'x'.repeat(4800)}],model:'deepseek-flash',actor_marker:a.num}))
 })
}
function rss(){
 const r=fs.readFileSync('/proc/'+proc.pid+'/stat','utf8').trim().split(' ')
 return {cpu:(Number(r[13])+Number(r[14]))/100,mib:Number(r[23])/256}
}
function latency(rows){
 const arr=rows.map(r=>r.ms).sort((a,b)=>a-b)
 return [0.5,0.95,0.99].map(p=>arr.length?Math.round(10*arr[Math.ceil(p*arr.length)-1])/10:null)
}
async function round(parallel,count){
 const first=rss(),start=performance.now(),dispatch=attended
 let peak=first.mib,idx=0
 high=0
 const monitor=setInterval(()=>{peak=Math.max(peak,rss().mib)},25)
 const all=[]
 try{
 await Promise.all(Array.from({length:parallel},async()=>{
   for(;;){
    const i=idx++
    if(i>=count)break
    all.push(await send(actors[i%n]))
   }
 }))
 } finally{clearInterval(monitor)}
 const seconds=(performance.now()-start)/1000,end=rss(),ok=all.filter(x=>x.code===200)
 const codes={}
 for(const {code} of all)codes[code]=(codes[code]||0)+1
 out({parallel,count,codes,goodput:Math.round(100*ok.length/seconds)/100,successMs:latency(ok),allMs:latency(all),rssMiB:Math.round(peak*100)/100,cpuSec:Math.round((end.cpu-first.cpu)*100)/100,durationSec:Math.round(seconds*100)/100,forwarded:attended-dispatch,peakUpstream:high,wrongTenant:misroutes})
}
async function skew(){
 const first=actors[9]
 const burst=Array.from({length:24},()=>({...first,operation:randomUUID(),claim:randomUUID()}))
 await pg`insert into application_model_claims_v1 ${pg(burst.map(b=>({resource_id:b.project,subject_id:b.bot,actor_id:b.uid,operation_id:b.operation,claim_id:b.claim,generation:1})))}`
 lag=1500
 const results=await Promise.all([...burst,...actors.slice(20,28)].map(a=>send(a)))
 lag=15
 const active=results.slice(0,24),others=results.slice(24)
 const hotOk=active.filter(r=>r.code===200).length
 const hotLimited=active.filter(r=>r.code===429).length
 const restOk=others.filter(r=>r.code===200).length
 out({hotOk,hotLimited,restOk})
 assert.equal(hotOk,8)
 assert.equal(hotLimited,16)
 assert.equal(restOk,8)
}
async function failure(){
 const id=randomUUID(),a=actors[0],b=actors[1]
 assert.equal((await send(a,id,b)).code,403)
 assert.equal((await send(a,id)).code,200)
 assert.equal((await send(a,id)).code,409)
 lag=1200
 const begin=attended
 const unresolved=send(b)
 for(let i=0;attended===begin&&i<200;i++)await wait(10)
 assert.equal(attended,begin+1)
 await stop()
 await boot()
 assert.notEqual((await unresolved).code,200)
 assert.equal((await send(b)).code,409)
 assert.equal(attended,begin+1)
 const [pending]=await pg`select count(*)::int as n from cloud_native_requests where outcome='pending' and dispatched_at is not null`
 assert.equal(pending.n,1)
 await wait(1250)
 lag=15
 const recovery=(await send(actors[2])).code
 assert.equal(recovery,200)
 out({crossPrincipal:403,exactRetry:409,uncertainRetry:409,afterRestart:recovery})
}
let phase='schema'
try{
 await seed()
 phase='boot'
 fixture.listen(backend)
 await once(fixture,'listening')
 await boot()
 phase='test'
 const first=await send(actors[0])
 out({actors:n,boot:first.code,elapsedMs:Math.round(first.ms),dbSealedRead:false})
 assert.equal(first.code,200)
 const rounds=env.NATIVE_QUICK==='1'?[[1,8],[8,32],[32,96],[128,128]]:[[1,96],[8,256],[32,n],[64,n],[128,n]]
 for(const args of rounds)await round(...args)
 assert.equal(misroutes,0)
 phase='skew'
 await skew()
 phase='recovery'
 await failure()
 const receipt=await sql("select outcome,count(*)::int as n,count(distinct hosting_id)::int as hosts,sum(cost_micros)::text as micros from cloud_native_requests group by outcome order by outcome")
 assert.equal(misroutes,0)
 out({receipt,forwarded:attended,wrongTenant:misroutes})
} catch(e){
 out({phase,code:String(e.code??'').slice(0,16),reason:e.name,actual:typeof e.actual==='number'?e.actual:null,expected:typeof e.expected==='number'?e.expected:null})
 process.exitCode=1
}finally{
 await stop()
 fixture.close()
 if(schema)await sql('drop schema '+ns+' cascade')
 if(role)await sql('drop role '+ns)
 await pg.end()
 fs.rmSync(dir,{force:true,recursive:true})
}
