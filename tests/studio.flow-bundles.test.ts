import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { buildFlowBundle, importFlowBundle, previewFlowBundle } from '../src/studio/flow-bundles.js';

const file=(pathname:string,content:string)=>({path:pathname,content,is_draft:false});
const snapshot=(files:Array<{path:string;content:string;is_draft:boolean}>)=>({files,deletions:[],source_revision:'a'.repeat(64),draft_revision:null,stale:false} as any);

test('versioned flow bundle exports the selected flow, recursive subflows and safe screen dependencies',async()=>{
  const root=await readFile(path.resolve('tests/fixtures/workflows/record-payment.yaml'),'utf8');
  const child=await readFile(path.resolve('tests/fixtures/workflows/create-invoice.yaml'),'utf8');
  const payment=parse(root) as any;payment.steps.find((step:any)=>step.id==='use-existing-invoice').target={screen:'billing-home',element:'invoice-id'};
  const source=snapshot([file('knowledge/workflows/record-payment.yaml',stringify(payment)),file('knowledge/workflows/create-invoice.yaml',child),file('config','server:\n  auth:\n    token: NEVER_EXPORT_THIS\n'),file('knowledge/.umb/session.yaml','session: NEVER_EXPORT_THIS'),file('.env','TOKEN=NEVER_EXPORT_THIS')]);
  const bundle=buildFlowBundle(source,'record-payment',{'invoice-choice':{x:120,y:90}});
  assert.equal(bundle.format,'umb-flow-bundle');assert.equal(bundle.version,1);assert.equal(bundle.root_workflow_id,'record-payment');
  assert.deepEqual(bundle.workflows.map(x=>x.id),['create-invoice','record-payment']);
  assert.deepEqual(bundle.missing_screens,['billing-home']);assert.deepEqual(bundle.missing_elements['billing-home'],['invoice-id']);
  assert.deepEqual(bundle.layout,{'invoice-choice':{x:120,y:90}});
  const serialized=JSON.stringify(bundle);assert(!serialized.includes('NEVER_EXPORT_THIS'));assert(!serialized.includes('.env'));assert(!serialized.includes('memory.sqlite'));
  const invalid=previewFlowBundle(source,{...bundle,version:999});assert.equal(invalid.valid,false);
});

test('two-project import preview remaps conflicting flows, missing screens and elements into a draft plan',async()=>{
  const root=await readFile(path.resolve('tests/fixtures/workflows/record-payment.yaml'),'utf8');
  const child=await readFile(path.resolve('tests/fixtures/workflows/create-invoice.yaml'),'utf8');
  const payment=parse(root) as any;payment.steps.find((step:any)=>step.id==='use-existing-invoice').target={screen:'billing-home',element:'invoice-id'};
  const source=snapshot([file('knowledge/workflows/record-payment.yaml',stringify(payment)),file('knowledge/workflows/create-invoice.yaml',child)]);
  const bundle=buildFlowBundle(source,'record-payment');
  const destinationPayment={...payment,name:'Local variant'};
  const destinationChild={...(parse(child) as any),name:'Local invoice flow'};
  const destination=snapshot([file('knowledge/workflows/record-payment.yaml',stringify(destinationPayment)),file('knowledge/workflows/create-invoice.yaml',stringify(destinationChild)),file('knowledge/payment/payment-screen.yaml','schema_version: 1\nkind: screen\nid: payment-home\nname: Payment home\nelements:\n  - id: invoice-number\n    locator: {by: test_id, value: invoice-number}\n')]);
  const preview=previewFlowBundle(destination,bundle);
  assert.equal(preview.valid,true);assert.equal(preview.items.find(x=>x.kind==='workflow'&&x.id==='record-payment')?.status,'conflict');
  assert(preview.items.some(x=>x.kind==='screen'&&x.id==='billing-home'&&x.status==='missing'));
  assert(preview.items.some(x=>x.kind==='element'&&x.id==='billing-home/invoice-id'));
  const choices={'workflow:record-payment':{strategy:'copy',id:'record-payment-shared'},'workflow:create-invoice':{strategy:'copy',id:'create-invoice-shared'},'screen:billing-home':{strategy:'map',id:'payment-home'},'element:billing-home/invoice-id':{strategy:'map',id:'invoice-number'}} as const;
  const plan=importFlowBundle(destination,bundle,choices);
  assert.equal(plan.root_workflow_id,'record-payment-shared');assert.deepEqual(plan.imported_workflows,['create-invoice-shared','record-payment-shared']);
  const imported=JSON.parse(plan.changes.find(change=>change.path==='knowledge/workflows/record-payment-shared.json')!.content);
  assert.equal(imported.steps.find((step:any)=>step.id==='create-invoice').workflow_id,'create-invoice-shared');
  assert.deepEqual(imported.steps.find((step:any)=>step.id==='use-existing-invoice').target,{screen:'payment-home',element:'invoice-number'});
  assert.equal(plan.changes.every(change=>change.path.startsWith('knowledge/')),true);
  const reserved=file('knowledge/workflows/record-payment-shared.json',JSON.stringify({schema_version:1,kind:'workflow',id:'unrelated-flow',name:'Unrelated flow',steps:[]}));
  const collisionPlan=importFlowBundle(snapshot([...destination.files,reserved]),bundle,choices);
  assert.notEqual(collisionPlan.changes.find(change=>parse(change.content).id==='record-payment-shared')?.path,reserved.path,'an unrelated JSON file is not overwritten by an imported workflow path');
  assert.throws(()=>importFlowBundle(destination,{...bundle,version:42},choices),/version/i);
  assert.throws(()=>importFlowBundle(destination,bundle,{}),/Choose what to do|Map missing/i);
  assert.throws(()=>importFlowBundle(destination,bundle,{...choices,'workflow:record-payment':{strategy:'copy',id:'create-invoice-shared'}}),/unique/i);
});

test('credentials in workflow fields and unsupported document fields fail closed',async()=>{
  const child=await readFile(path.resolve('tests/fixtures/workflows/create-invoice.yaml'),'utf8');
  const flow=parse(child) as any;flow.steps[0].value='Bearer abcd1234secretlongvalue';
  const source=snapshot([file('knowledge/workflows/create-invoice.yaml',stringify(flow))]);
  assert.throws(()=>buildFlowBundle(source,'create-invoice'),/credential/i);
  flow.steps[0].value='normal';flow.debug_file='/home/user/.env';
  assert.throws(()=>buildFlowBundle(snapshot([file('knowledge/workflows/create-invoice.yaml',stringify(flow))]),'create-invoice'),/unsupported field/i);
  delete flow.debug_file;flow.steps[0].action='fill';for(const key of ['condition','expected','match','capture_as'])delete flow.steps[0][key];flow.steps[0].target={by:'label',value:'Account password'};flow.steps[0].value='correct-horse-battery';
  assert.throws(()=>buildFlowBundle(snapshot([file('knowledge/workflows/create-invoice.yaml',stringify(flow))]),'create-invoice'),/literal credential input/i);
  flow.variables.password={from_env:'PORTAL_PASSWORD'};flow.steps[0].value='${{ variables.password }}';
  assert.doesNotThrow(()=>buildFlowBundle(snapshot([file('knowledge/workflows/create-invoice.yaml',stringify(flow))]),'create-invoice'),'environment-derived variable references can be shared without their local value');
});

test('screen action dependencies travel with copied screens and internal navigation is remapped',async()=>{
  const root=parse(await readFile(path.resolve('tests/fixtures/workflows/record-payment.yaml'),'utf8')) as any;
  const child=await readFile(path.resolve('tests/fixtures/workflows/create-invoice.yaml'),'utf8');
  root.steps.find((step:any)=>step.id==='use-existing-invoice').target={screen:'billing-home',element:'invoice-id'};
  const billing={schema_version:1,kind:'screen',id:'billing-home',name:'Billing',elements:[{id:'invoice-id',locator:{by:'test_id',value:'invoice-id'}}],actions:[{id:'open-invoice',element:'invoice-id',effect:{navigates_to:'invoice-details'}}]};
  const details={schema_version:1,kind:'screen',id:'invoice-details',name:'Invoice details',elements:[{id:'invoice-total',locator:{by:'test_id',value:'invoice-total'}}]};
  const source=snapshot([file('knowledge/workflows/record-payment.yaml',stringify(root)),file('knowledge/workflows/create-invoice.yaml',child),file('knowledge/screens/billing.yaml',stringify(billing)),file('knowledge/screens/details.yaml',stringify(details))]);
  const bundle=buildFlowBundle(source,'record-payment');assert.deepEqual(bundle.screens.map(item=>item.id),['billing-home','invoice-details']);
  const localBilling={...billing,name:'Local billing'},localDetails={...details,name:'Local invoice details'};
  const target=snapshot([file('knowledge/screens/billing.yaml',stringify(localBilling)),file('knowledge/screens/details.yaml',stringify(localDetails))]);
  const choices={'screen:billing-home':{strategy:'copy',id:'billing-shared'},'screen:invoice-details':{strategy:'copy',id:'invoice-details-shared'}} as const;
  const plan=importFlowBundle(target,bundle,choices),copied=parse(plan.changes.find(item=>item.path.includes('billing-shared.yaml'))!.content) as any;
  assert.deepEqual(copied.actions,[{id:'open-invoice',element:'invoice-id',effect:{navigates_to:'invoice-details-shared'}}]);
  assert.throws(()=>importFlowBundle(snapshot([...target.files,file('knowledge/screens/payment.yaml',stringify({schema_version:1,kind:'screen',id:'payment-home',name:'Payment',elements:[{id:'invoice-id',locator:{by:'test_id',value:'invoice-id'}},{id:'invoice-total',locator:{by:'test_id',value:'invoice-total'}}]}))]),bundle,{'screen:billing-home':{strategy:'map',id:'payment-home'},'screen:invoice-details':{strategy:'map',id:'payment-home'},'element:billing-home/invoice-id':{strategy:'map',id:'invoice-id'},'element:invoice-details/invoice-total':{strategy:'map',id:'invoice-total'}}),/more than one bundled screen/i);
});
