import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';

const root=path.resolve('dist/studio/browser');
const html=await readFile(path.join(root,'index.html'),'utf8');
assert.match(html,/<base href="\/studio\/">/,'Studio is mounted below /studio/');
assert.match(html,/<umb-root>/,'Angular Studio root is present');
const references=[...html.replace(/<base[^>]*>/,'').matchAll(/(?:src|href)="([^"]+)"/g)].map(match=>match[1]).filter(ref=>!ref.startsWith('data:'));
assert.ok(references.length>0,'production Studio has bundled assets');
for(const ref of references){assert.doesNotMatch(ref,/^(?:https?:)?\/\//i,'Studio must not load scripts or styles from external hosts');await access(path.resolve(root,ref.replace(/^\//,'')));}
for(const cssRef of references.filter(ref=>ref.endsWith('.css'))){
  const cssFile=path.resolve(root,cssRef.replace(/^\//,'')),css=await readFile(cssFile,'utf8');
  assert.doesNotMatch(css,/url\(["']?https?:\/\//i,'fonts and images are bundled locally');
  for(const [,raw] of css.matchAll(/url\(([^)]+)\)/g)){const ref=raw.trim().replace(/^['"]|['"]$/g,'');if(ref.startsWith('data:')||ref.startsWith('#'))continue;await access(path.resolve(path.dirname(cssFile),ref));}
}
console.log(`Studio asset smoke passed (${references.length} bundled entry assets, local-only paths).`);
