import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHmac,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {webhook,deliverOne,hostClient} from '../worker/webhook.js';

const ids=()=>({methodId:randomUUID(),deliveryId:randomUUID(),leaseId:randomUUID()});
const event=()=>({type:'cell.changed',tableId:randomUUID(),rowId:randomUUID(),fieldId:randomUUID(),version:2});
async function listen(t,handle){
  const server=createServer(handle);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return 'http://127.0.0.1:'+server.address().port;
}
test('DELIVERY-02 signed webhook only uses local destinations, preserves ID and withholds the worker credentials',async t=>{
  const requests=[];
  const url=await listen(t,async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    requests.push({headers:req.headers,body,path:req.url});
    res.writeHead(requests.length===1?503:204).end();
  });
  const secret=randomBytes(32);
  const {deliveryId,methodId}=ids();
  const send=webhook({methodId,endpoints:{Office:{url:url+'/changes',secret:'whsec_'+secret.toString('base64')}}});
  const job={methodId,deliveryId,destination:{endpoint:'Office'},event:event()};
  await assert.rejects(send(job));
  await send(job);
  for(const {body,headers,path} of requests){
    assert.deepEqual(JSON.parse(body),job.event);
    assert.equal(path,'/changes');
    assert.equal(headers['webhook-id'],deliveryId);
    assert.match(headers['webhook-timestamp'],/^\d+$/);
    assert.equal(headers.authorization,undefined);
    const hash=createHmac('sha256',secret).update([deliveryId,headers['webhook-timestamp'],body].join('.')).digest('base64');
    assert.equal(headers['webhook-signature'],'v1,'+hash);
    assert.ok(!body.includes(methodId));
  }
  assert.equal(requests[0].body,requests[1].body);
  for(const destination of [{endpoint:'Unknown'},{endpoint:'__proto__'},{url},{endpoint:'Office',url}]){
    await assert.rejects(send({...job,destination}));
  }
  await assert.rejects(send({...job,methodId:randomUUID()}));
  await assert.rejects(send({...job,event:{...job.event,author:'private'}}));
  assert.equal(requests.length,2);
});

test('DELIVERY-01 worker rejects redirects, plaintext remote targets, unexpected credentials and unrecognized jobs',async t=>{
  let seen=0;
  const url=await listen(t,(_,res)=>{seen++;res.writeHead(307,{Location:url+'/other'}).end();});
  const {methodId,deliveryId}=ids();
  const secret='whsec_'+randomBytes(32).toString('base64');
  const sender=(url,key=secret)=>webhook({methodId,endpoints:{Test:{url,secret:key}}});
  for(const address of ['http://example.invalid','https://user:pw@example.invalid','file:///no','https://example.invalid/#fragment']){
    assert.throws(()=>sender(address));
  }
  assert.throws(()=>sender(url,'bad'));
  const send=sender(url);
  const valid={methodId,deliveryId,destination:{endpoint:'Test'},event:event()};
  for(const invalid of [{methodId:randomUUID()},{destination:{endpoint:'Unknown'}},
    {destination:{endpoint:'Test',url}},{event:{...valid.event,value:'private'}},
    {event:{...valid.event,version:0}},{event:{...valid.event,type:'submitted'}}]){
    await assert.rejects(send({...valid,...invalid}));
  }
  assert.equal(seen,0);
  await assert.rejects(send({methodId,deliveryId,destination:{endpoint:'Test'},event:event()}));
  const api=hostClient(url,'x'.repeat(43));
  await assert.rejects(api('/v1/delivery-methods/'+methodId+'/claim',{}));
  await assert.rejects(api('//example.invalid/',{}));
  assert.equal(seen,2);
});

test('EVENT-02 claim is opaque, open precedes the send, failed delivery retries, uncertain ack stays uncertain',async()=>{
  const {methodId,deliveryId,leaseId}=ids(),ticket={deliveryId,leaseId};
  const payload={deliveryId,methodId,destination:{endpoint:'Office'},event:event()};
  const history=[];
  let available=true,fail=false,removed=false,ackLost=false;
  const api=async (path,body)=>{
    const op=path.split('/').at(-1);
    history.push(op);
    if(op==='claim'){assert.deepEqual(body,{});return {job:available?ticket:null};}
    assert.equal(body.leaseId,leaseId);
    if(op==='open')return {delivery:removed?null:payload};
    assert.equal(op,'settle');history.push(body.result);
    if(ackLost)throw Error('Connection lost');
    return {accepted:true};
  };
  const send=async delivery=>{assert.deepEqual(delivery,payload);history.push('send');if(fail)throw Error();};
  const run=()=>deliverOne(api,methodId,send);
  assert.equal(await run(),'ack');
  assert.deepEqual(history.splice(0),['claim','open','send','settle','ack']);
  fail=true;
  assert.equal(await run(),'retry');
  assert.deepEqual(history.splice(0),['claim','open','send','settle','retry']);
  fail=false;ackLost=true;
  await assert.rejects(run());
  assert.deepEqual(history.splice(0),['claim','open','send','settle','ack']);
  removed=true;
  assert.equal(await run(),'cancelled');
  assert.deepEqual(history.splice(0),['claim','open']);
  available=false;
  assert.equal(await run(),'idle');
  assert.deepEqual(history,['claim']);
});
