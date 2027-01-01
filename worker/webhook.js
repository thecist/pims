// External reference worker. Only this process knows endpoint URLs and keys.
import {createHmac} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

function check(ok){if(!ok)throw Error('Invalid webhook configuration or job.');}
const uuid=x=>typeof x==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
function exact(value,names){
  return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===names.length && names.every(k=>Object.hasOwn(value,k));
}
function address(input){
  const url=new URL(input);
  check(!url.username && !url.password && !url.hash && (url.protocol==='https:' ||
    (url.protocol==='http:' && ['127.0.0.1','[::1]'].includes(url.hostname))));
  return url;
}

// The operator obtains an identity token from a configured provider. Use the
// ordinary host exchange and request only delivery authority.
export async function exchangeWorker(origin,token){
  check(address(origin).origin===origin && typeof token==='string' && token.length>0);
  const response=await fetch(origin+'/v1/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token_type:'urn:ietf:params:oauth:token-type:jwt',subject_token:token,scope:'deliver:job'})});
  if(!response.ok){
    await response.body?.cancel();
    throw Error('Worker sign-in failed.');
  }
  const {access_token,scope}=await response.json();
  check(scope==='deliver:job' && typeof access_token==='string' && /^[\w-]{43}$/.test(access_token));
  return access_token;
}

export function hostClient(origin,session){
  check(address(origin).origin===origin && typeof session==='string' && /^[\w-]{43}$/.test(session));
  return async (path,body)=>{
    check(typeof path==='string' && /^\/v1\/delivery-methods\/[a-f0-9-]+\/(claim|deliveries\/[a-f0-9-]+\/(open|settle))$/.test(path));
    const response=await fetch(origin+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+session},body:JSON.stringify(body)});
    if(!response.ok){
      await response.body?.cancel();
      throw Error('Host refused the delivery request.');
    }
    return response.json();
  };
}

export function webhook({methodId,endpoints}){
  check(uuid(methodId) && endpoints && !Array.isArray(endpoints));
  const known=new Map();
  for(const [name,{url,secret}] of Object.entries(endpoints)){
    check(typeof secret==='string' && secret.startsWith('whsec_'));
    const key=Buffer.from(secret.slice(6),'base64');
    check(key.length>=24 && key.length<=64 && key.toString('base64')===secret.slice(6));
    known.set(name,{url:address(url).href,key});
  }
  check(known.size);
  return async ({deliveryId,methodId:method,destination,event})=>{
    check(uuid(deliveryId) && method===methodId && exact(destination,['endpoint']) &&
      known.has(destination.endpoint) && exact(event,['type','tableId','rowId','fieldId','version']) &&
      event.type==='cell.changed' && uuid(event.tableId) && uuid(event.rowId) && uuid(event.fieldId) &&
      Number.isSafeInteger(event.version) && event.version>0);
    const {url,key}=known.get(destination.endpoint);
    const body=JSON.stringify(event),timestamp=String(Math.floor(Date.now()/1000));
    const signature=createHmac('sha256',key).update([deliveryId,timestamp,body].join('.')).digest('base64');
    const result=await fetch(url,{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json','webhook-id':deliveryId,
        'webhook-timestamp':timestamp,'webhook-signature':'v1,'+signature}});
    await result.body?.cancel();
    if(!result.ok)throw Error('Webhook was not acknowledged.');
  };
}

export async function deliverOne(api,methodId,send){
  check(uuid(methodId));
  const base='/v1/delivery-methods/'+methodId;
  const {job}=await api(base+'/claim',{});
  if(job===null)return 'idle';
  check(exact(job,['deliveryId','leaseId']) && uuid(job.deliveryId) && uuid(job.leaseId));
  const path=base+'/deliveries/'+job.deliveryId;
  const {delivery}=await api(path+'/open',{leaseId:job.leaseId});
  if(delivery===null)return 'cancelled';
  check(delivery.deliveryId===job.deliveryId && delivery.methodId===methodId);
  let result='ack';
  try{await send(delivery);}catch{result='retry';}
  // An uncertain acknowledgement must never be followed by a negative one.
  const settled=await api(path+'/settle',{leaseId:job.leaseId,result});
  check(settled.accepted===true);
  return result;
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const config=JSON.parse(await readFile(process.env.PIMS_WORKER_CONFIG,'utf8'));
    const {PIMS_WORKER_SESSION:session,PIMS_WORKER_ID_TOKEN:token}=process.env;
    check(Boolean(session)!==Boolean(token));
    const api=hostClient(config.origin,session||await exchangeWorker(config.origin,token));
    const once=process.argv.includes('--once');
    const methods=config.methods.map(({methodId,endpoints})=>{
      const resolved=Object.fromEntries(Object.entries(endpoints).map(([name,{url,secretEnv}])=>{
        check(/^PIMS_WEBHOOK_[A-Z0-9_]+$/.test(secretEnv));
        return [name,{url,secret:process.env[secretEnv]}];
      }));
      return {methodId,send:webhook({methodId,endpoints:resolved})};
    });
    check(methods.length);
    do {
      let busy=false;
      for(const {methodId,send} of methods){
        const status=await deliverOne(api,methodId,send);
        if(status!=='idle')busy=true;
        if(once)console.log(status);
      }
      if(once)break;
      if(!busy)await wait(2000);
    }while(true);
  }catch{
    console.error('Delivery worker stopped. Check the private configuration, session and delivery permissions.');
    process.exitCode=1;
  }
}
