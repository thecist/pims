import {randomUUID} from 'node:crypto';
import {trustedPairs} from './config.js';
import {conflict,hidden} from './errors.js';
import {obj,array,cellParams} from './contract.js';

const version={type:'integer',minimum:1,maximum:2147483647};
const axis={type:'number',minimum:0,maximum:1};
const signal={oneOf:[
  obj({kind:{type:'string',enum:['caret']},version,unit:{type:'string',enum:['grapheme','codePoint','utf16']},
    offset:{type:'integer',minimum:0,maximum:2147483647}}),
  obj({kind:{type:'string',enum:['pointer']},version,x:axis,y:axis})
]};
const ttl=4000;
export function signalBoard(now=()=>performance.now()){
  const entries=new Map();
  function prune(){
    const time=now();
    for(const [key,item] of entries)if(item.until<=time)entries.delete(key);
  }
  return {
    clear(){entries.clear();},prune,
    publish(cell,session,data){
      prune();
      const key=cell+'/'+session+'/'+data.kind;
      const item={key,cell,session,data,marker:entries.get(key)?.marker??randomUUID(),until:now()+ttl};
      entries.delete(key);
      if(entries.size>=4096)entries.delete(entries.keys().next().value);
      entries.set(key,item);
    },
    forget(item){if(entries.get(item.key)===item)entries.delete(item.key);},
    read(cell,head){
      prune();
      return [...entries.values()].filter(x=>x.cell===cell && x.data.version===head).slice(-64);
    }
  };
}

// Ephemeral per-host presence. No record, log, grant, pending draft or sender
// identity is returned. Session digests stay internal to access revalidation.
export function signalRoutes(app,route,store,path){
  const board=signalBoard();
  const interval=setInterval(board.prune,1000);
  interval.unref();
  app.addHook('onClose',async()=>{clearInterval(interval);board.clear();});
  async function access(r,body){
    const {tableId,rowId,fieldId}=r.params;
    const key=[tableId,rowId,fieldId].join('/');
    const me=r.principal.digest.toString('hex');
    const data=await store.transaction(async db=>{
      await store.table(db,r.principal,tableId);
      const {rows:[current]}=await db.query(
        `SELECT v.version FROM pims_cell_versions v
          JOIN pims_rows r ON r.id=v.row_id
          JOIN pims_fields f ON f.id=v.field_id AND f.table_id=r.table_id
          WHERE r.table_id=$1 AND r.id=$2 AND f.id=$3 ORDER BY v.version DESC LIMIT 1`,
        [tableId,rowId,fieldId]);
      if(!current)throw hidden();
      if(body){
        if(current.version!==body.version)throw conflict('Refresh the saved version before publishing a signal.');
        return {expiresInMs:ttl};
      }
      const items=board.read(key,current.version).filter(item=>item.session!==me);
      const signals=[];
      if(items.length){
        const {rows}=await db.query(
          `SELECT encode(digest,'hex') AS key,issuer,subject,scopes,table_id AS "tableId",view_id AS "viewId"
           FROM pims_sessions WHERE digest=ANY($1::bytea[]) AND workspace_id=$2 AND expires_at>statement_timestamp()
             AND (issuer,audience) IN (SELECT * FROM unnest($3::text[],$4::text[]))`,
          [items.map(i=>Buffer.from(i.session,'hex')),store.config.workspaceId,...trustedPairs(store.config)]);
        const valid=new Set();
        for(const sender of rows){
          try{await store.table(db,sender,tableId);valid.add(sender.key);}
          catch(e){if(e.status!==404 && e.status!==403)throw e;}
        }
        for(const item of items){
          if(!valid.has(item.session)){board.forget(item);continue;}
          const remaining=Math.floor(item.until-performance.now());
          if(remaining>0)signals.push({...item.data,marker:item.marker,expiresInMs:remaining});
        }
      }
      return {version:current.version,signals};
    },' ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if(body)board.publish(key,me,body);
    return data;
  }
  const params={params:cellParams,querystring:obj({})};
  const duration={type:'integer',minimum:1,maximum:ttl};
  const visible={oneOf:signal.oneOf.map(s=>obj({...s.properties,marker:{type:'string',format:'uuid'},expiresInMs:duration}))};
  route('GET',path+'/signals','Read short-lived signals on the current saved cell','read:view',
    params,200,obj({version,signals:array(visible)}),r=>access(r));
  route('POST',path+'/signals','Publish a position without writing cell history','read:view',
    {...params,body:signal},200,obj({expiresInMs:duration}),r=>access(r,r.body));
}
