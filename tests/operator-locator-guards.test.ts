import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSafeRecordedCss, safeRecordedDirectPath, safeOperatorLocatorTarget, safeOperatorPickCandidates } from '../src/browser/operator-recorder.js';
import { workflowLocatorTargetSchema } from '../src/workflow/contract.js';

test('recorder only accepts bounded exact selectors for stable named attributes',()=>{
 for(const selector of ['#invoice-review','a[href="#north-report"]','[aria-controls="ledger-overview"]','section.revenue-region > div > button'])assert(isSafeRecordedCss(selector),selector);
 for(const selector of ['#generated-12','a[href="https://example.com"]','a[href="#foo"], button','[aria-controls="private-token"]','#email-address','button:nth-child(2)','[aria-controls="ledger-2"]','a[href="#john@example.com"]',undefined])assert(!isSafeRecordedCss(selector),String(selector));
});

test('structural candidates use only direct, named tag paths and carry exact semantic identity',()=>{
 assert.deepEqual(safeRecordedDirectPath(['mat-expansion-panel','div','button']),['mat-expansion-panel','div','button']);
 for(const value of [[],['div > button'],['button:nth-child(2)'],['*'],['div','div','div','div','div','div','button'],['secret'],[1],undefined])assert.equal(safeRecordedDirectPath(value),undefined);
 assert(workflowLocatorTargetSchema.safeParse({by:'role',role:'button',name:'Accounting',scope:[{by:'disclosure_parent',value:'Finance'}],direct_path:['div','button']}).success);
 assert(!workflowLocatorTargetSchema.safeParse({by:'role',role:'button',name:'Accounting',scope:[{by:'disclosure_parent',value:'Finance'}],direct_path:['div > button']}).success);
});

test('wrapped group scope is bounded and cannot contain positional or arbitrary selectors',()=>{
 const target={by:'role',role:'button',name:'Accounting',scope:[{by:'branch_scope',anchor:'disclosure',value:'Finance',path:['div','section']}]};
 assert(workflowLocatorTargetSchema.safeParse(target).success);
 assert(workflowLocatorTargetSchema.safeParse({...target,scope:[{by:'branch_scope',anchor:'text',value:'Receipts area',path:['div','div','div','div','section']}]}).success);
 assert(isSafeRecordedCss('div > button',true));assert(!isSafeRecordedCss('div > button'));
 for(const path of [[],['div','*'],['div','button:nth-child(2)'],Array(11).fill('div')])assert(!workflowLocatorTargetSchema.safeParse({...target,scope:[{...target.scope[0],path}]}).success);
});

test('recorder and picker retain safe alternatives after invalid candidates and accept the root frame',()=>{
 const root={by:'role',role:'button',name:'Accounting',frame:{route:'/',name:'accounting-frame'}};
 assert.deepEqual(safeOperatorLocatorTarget(root),root);
 const invalid={target:{by:'css',value:'button:nth-child(2)'},description:'Invalid option',verified:true};
 const candidates=[invalid,invalid,invalid,{target:root,description:'Accounting in frame',verified:true},{target:{by:'css',value:'section.revenue-region > button'},description:'Within revenue region',verified:true}];
 assert.equal(safeOperatorPickCandidates(candidates).length,2);
 assert.deepEqual(safeOperatorPickCandidates(candidates)[0]?.target,root);
});
