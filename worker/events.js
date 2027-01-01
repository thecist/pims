import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

function assert(ok){if(!ok)throw Error('Unexpected subscription or change response.');}
const uuid=x=>typeof x==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x);
const cursor=x=>typeof x==='string' && /^(0|[1-9][0-9]{0,18})$/.test(x) && BigInt(x)<=9223372036854775807n;
// This is the consumer's database. A processed-version entry is the example
// effect. The host owns neither this file nor the consumer's position.
export function openLedger(file,origin,table,subscriber){
  const url=new URL(origin);
  assert(url.origin===origin && (url.protocol==='https:' || (url.protocol==='http:' &&
    ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) && uuid(table) &&
    typeof subscriber==='string' && subscriber.trim().length>0);
  table=table.toLowerCase();
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS positions (stream TEXT PRIMARY KEY, cursor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS deliveries (stream TEXT, row_id TEXT, field_id TEXT, version INTEGER, invocation_id TEXT NOT NULL,
      PRIMARY KEY(stream,row_id,field_id,version));
    CREATE TABLE IF NOT EXISTS processed (stream TEXT, row_id TEXT, field_id TEXT, version INTEGER,
      PRIMARY KEY(stream,row_id,field_id,version));`);
  // Preserve an earlier mixed-case stream and its pending invocation IDs.
  // A subscriber name, unlike a UUID, is case sensitive.
  const existing=db.prepare(`SELECT stream FROM positions WHERE json_extract(stream,'$[0]')=?
    AND lower(json_extract(stream,'$[1]'))=? AND json_extract(stream,'$[2]')=?`).all(origin,table,subscriber);
  if(existing.length>1){
    db.close();
    throw Error('Multiple case variants of this subscription exist. Reconcile the ledgers before polling.');
  }
  const stream=existing[0]?.stream??JSON.stringify([origin,table,subscriber]);
  db.prepare("INSERT OR IGNORE INTO positions VALUES(?,'0')").run(stream);
  const after=()=>db.prepare('SELECT cursor FROM positions WHERE stream=?').get(stream).cursor;
  return {
    table,after,close:()=>db.close(),
    count:()=>db.prepare('SELECT COUNT(*) AS total FROM processed WHERE stream=?').get(stream).total,
    replay:()=>db.prepare("UPDATE positions SET cursor='0' WHERE stream=?").run(stream),
    // Reserve a stable request ID before sending. The process may stop after
    // the remote commit but before we have advanced the local cursor.
    reserve({rowId,fieldId,version}){
      const key=[stream,rowId.toLowerCase(),fieldId.toLowerCase(),version];
      const query=' WHERE stream=? AND row_id=? AND field_id=? AND version=?';
      if(db.prepare('SELECT 1 FROM processed'+query).get(...key))return;
      db.prepare('INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?,?)').run(...key,randomUUID());
      return db.prepare('SELECT invocation_id FROM deliveries'+query).get(...key).invocation_id;
    },
    commit(expected,next,events){
      db.exec('BEGIN IMMEDIATE');
      try{
        // Another instance may already have completed this page.
        if(after()!==expected){db.exec('ROLLBACK');return false;}
        const add=db.prepare('INSERT OR IGNORE INTO processed VALUES(?,?,?,?)');
        for(const event of events)add.run(stream,event.rowId.toLowerCase(),event.fieldId.toLowerCase(),event.version);
        db.prepare('UPDATE positions SET cursor=? WHERE stream=?').run(next,stream);
        db.exec('COMMIT');
        return true;
      }catch(error){db.exec('ROLLBACK');throw error;}
    }
  };
}

// Optional external callback. The worker supplies its own authenticated API
// client. Only one explicit source cell is watched, so unrelated writes cannot
// trigger the registration. Keep the target distinct from the source.
export function actionHook({rowId,fieldId,registrationId,inputs},api){
  assert(uuid(rowId) && uuid(fieldId) && uuid(registrationId));
  rowId=rowId.toLowerCase();
  fieldId=fieldId.toLowerCase();
  registrationId=registrationId.toLowerCase();
  const fixed=structuredClone(inputs);
  return async(event,invocationId)=>{
    if(event.rowId.toLowerCase()!==rowId || event.fieldId.toLowerCase()!==fieldId)return;
    const result=await api('/v1/registrations/'+registrationId+'/run','POST',{invocationId,inputs:structuredClone(fixed)});
    assert(result.accepted===true && result.invocationId===invocationId);
  };
}

export async function consume(ledger,get,hook){
  const root='/v1/tables/'+ledger.table;
  const start=ledger.after();
  assert(cursor(start));
  const {changes,nextCursor}=await get(root+'/changes?after='+start);
  assert(Array.isArray(changes) && changes.length<=100 && cursor(nextCursor));
  let last=start;
  const effects=[];
  for(const e of changes){
    assert(cursor(e.cursor) && BigInt(e.cursor)>BigInt(last) && typeof e.kind==='string');
    last=e.cursor;
    if(e.kind!=='cell')continue;
    assert(uuid(e.rowId) && uuid(e.fieldId) && Number.isSafeInteger(e.version) && e.version>=1);
    const exact=await get(root+'/rows/'+e.rowId+'/cells/'+e.fieldId+'/versions/'+e.version);
    assert(exact.version===e.version && typeof exact.state?.present==='boolean');
    effects.push({rowId:e.rowId.toLowerCase(),fieldId:e.fieldId.toLowerCase(),version:e.version});
  }
  assert(last===nextCursor);
  if(hook)for(const event of effects){
    const invocationId=ledger.reserve(event);
    if(invocationId)await hook({...event},invocationId);
  }
  if(changes.length)ledger.commit(start,nextCursor,effects);
  return changes.length;
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const {PIMS_ORIGIN:origin,PIMS_TABLE:table,PIMS_SUBSCRIPTION:subscriber,PIMS_SESSION:token}=process.env;
  let ledger;
  try{
    assert(token && subscriber);
    ledger=openLedger(process.env.PIMS_LEDGER??'events.sqlite',origin,table,subscriber);
    const get=async path=>{
      const response=await fetch(origin+path,{redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{authorization:'Bearer '+token}});
      if(!response.ok)throw Error('Host refused the read.');
      return response.json();
    };
    if(process.argv.includes('--replay'))ledger.replay();
    do{
      const count=await consume(ledger,get);
      if(count===100)continue;
      console.log('Committed versions processed',ledger.count());
      if(process.argv.includes('--once'))break;
      await delay(3000);
    }while(true);
  }catch{
    console.error('Consumption stopped. Check the subscription, connection and current read session.');
    process.exitCode=1;
  }finally{ledger?.close();}
}
