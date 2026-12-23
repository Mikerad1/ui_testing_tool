import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSafeRecordedCss, safeRecordedDirectPath } from '../src/browser/operator-recorder.js';
import { workflowLocatorTargetSchema } from '../src/workflow/contract.js';

test('recorder only accepts bounded exact selectors for stable named attributes',()=>{
 for(const selector of ['#invoice-review','a[href="#north-report"]','[aria-controls="ledger-overview"]'])assert(isSafeRecordedCss(selector),selector);
 for(const selector of ['#generated-12','a[href="https://example.com"]','a[href="#foo"], button','[aria-controls="private-token"]','#email-address','button:nth-child(2)','[aria-controls="ledger-2"]','a[href="#john@example.com"]',undefined])assert(!isSafeRecordedCss(selector),String(selector));
});

test('structural candidates use only direct, named tag paths and carry exact semantic identity',()=>{
 assert.deepEqual(safeRecordedDirectPath(['mat-expansion-panel','div','button']),['mat-expansion-panel','div','button']);
 for(const value of [[],['div > button'],['button:nth-child(2)'],['*'],['div','div','div','div','div','div','button'],['secret'],[1],undefined])assert.equal(safeRecordedDirectPath(value),undefined);
 assert(workflowLocatorTargetSchema.safeParse({by:'role',role:'button',name:'Accounting',scope:[{by:'disclosure_parent',value:'Finance'}],direct_path:['div','button']}).success);
 assert(!workflowLocatorTargetSchema.safeParse({by:'role',role:'button',name:'Accounting',scope:[{by:'disclosure_parent',value:'Finance'}],direct_path:['div > button']}).success);
});
