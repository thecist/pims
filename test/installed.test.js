import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {loadTypes} from '../host/types/registry.js';
import {isolatedStore,request,session} from './support.js';

const directory = process.env.PIMS_TEST_STRING_TYPES;
const fingerprint = process.env.PIMS_TEST_STRING_FINGERPRINT;

test('FIELD-05 HISTORY-01 PORT-01 a signed String uses the regular proposal and transfer workflow',
  {skip:!directory && !fingerprint}, async t => {
    assert.ok(directory && fingerprint,'Supply the verified installation and fingerprint together');
    const load=()=>loadTypes(directory,fingerprint);
    const types=await load();
    const {id,version,digest,manifestDigest}=types.receipt.packages.find(p=>p.name==='string'&&p.version==='3.0.0');
    const binding={pin:{id,version,digest,manifestDigest},settings:{},required:false,approval:'manual'};
    const workspace=randomUUID();
    const start=await isolatedStore(t);
    const {app}=await start(workspace,'owner',types);
    const owner=await session(app,'owner');
    const guest=await session(app,'guest');
    const table=await request(app,'POST','/v1/tables',owner,{name:'Notes'},201);
    const base='/v1/tables/'+table.id;
    const post=(url,data)=>request(app,'POST',base+url,owner,data,201);
    const field=await post('/fields',{name:'Title',binding});
    const initial='  e\u0301 👩‍💻 **literal** 🌿\r\n';
    const populated=await post('/rows',{values:{[field.id]:initial}});
    const blank=await post('/rows',{values:{[field.id]:''}});
    const omitted=await post('/rows',{values:{}});
    const cell=row=>base+'/rows/'+row.id+'/cells/'+field.id;
    const read=row=>request(app,'GET',cell(row),owner);
    const state=async (row,version,expected)=>{
      const saved=await read(row);
      assert.equal(saved.version,version);
      assert.deepEqual(saved.state,expected);
    };
    await state(populated,1,{present:true,value:initial});
    await state(blank,1,{present:true,value:''});
    await state(omitted,0,{present:false});
    await request(app,'PUT',base+'/grants',owner,{subject:'guest'});
    const exportData=(service,token)=>request(service,'GET','/v1/workspace/export',token);
    const before=await exportData(app,owner);
    const proposal={proposalId:randomUUID(),revision:1,baseVersion:1,inputs:[{kind:'append',text:'!'}]};
    const url=cell(populated);
    await request(app,'POST',url+'/proposals',guest,proposal,403);
    await request(app,'PATCH',base+'/rows/'+populated.id,owner,{values:{[field.id]:'bypass'}},404);
    assert.deepEqual(await exportData(app,owner),before);
    await request(app,'POST',url+'/proposals',owner,proposal);
    await state(populated,1,{present:true,value:initial});
    await request(app,'POST',url+'/decisions',owner,{
      proposalId:proposal.proposalId, revision:1, headVersion:1, action:'approve'
    });
    await state(populated,2,{present:true,value:initial+'!'});
    const exported=await exportData(app,owner);
    const reopened=await start(workspace,'owner',await load());
    assert.deepEqual(await exportData(reopened.app,owner),exported);
    const destination=await (await isolatedStore(t))(workspace,'next',await load());
    const dest=await session(destination.app,'next');
    await request(destination.app,'POST','/v1/workspace/import',dest,exported,201);
    assert.deepEqual(await exportData(destination.app,dest),exported);
    assert.deepEqual((await request(destination.app,'GET',base+'/grants',dest)).grants,[]);
  });
