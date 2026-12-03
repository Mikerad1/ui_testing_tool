import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {loadConfig,loadInstanceManifest} from '../src/config/config.js';

const baseConfig=(id:string,database='./.umb/memory.sqlite')=>`version: 1\nproject: {id: ${id}, name: ${id}, base_url: http://127.0.0.1:3000}\nmemory: {database: ${database}}\n`;
const envNames=['UMB_ENV_FILE_PRECEDENCE_TEST','UMB_ENV_FILE_ONLY_TEST','UMB_ENV_FILE_PROJECT_LEAK_TEST','UMB_ENV_FILE_ESCAPED_TEST','UMB_ENV_FILE_MULTILINE_TEST'];
function restoreEnv(original:Record<string,string|undefined>){for(const key of envNames){const value=original[key];if(value===undefined)delete process.env[key];else process.env[key]=value;}}

test('project config loads adjacent .env values without replacing host values',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'umb-dotenv-config-')),file=path.join(root,'umb.config.yaml'),original=Object.fromEntries(envNames.map(key=>[key,process.env[key]]));
 try{delete process.env.UMB_ENV_FILE_ONLY_TEST;delete process.env.UMB_ENV_FILE_ESCAPED_TEST;delete process.env.UMB_ENV_FILE_MULTILINE_TEST;process.env.UMB_ENV_FILE_PRECEDENCE_TEST='host-value';await writeFile(file,baseConfig('dotenv-project'));await writeFile(path.join(root,'.env'),'UMB_ENV_FILE_PRECEDENCE_TEST=file-value\nUMB_ENV_FILE_ONLY_TEST="quoted value" # comment\nUMB_ENV_FILE_ESCAPED_TEST="quoted \\"value\\""\nUMB_ENV_FILE_MULTILINE_TEST="line one\nline two"\n');await loadConfig(file);assert.equal(process.env.UMB_ENV_FILE_PRECEDENCE_TEST,'host-value');assert.equal(process.env.UMB_ENV_FILE_ONLY_TEST,'quoted value');assert.equal(process.env.UMB_ENV_FILE_ESCAPED_TEST,'quoted "value"');assert.equal(process.env.UMB_ENV_FILE_MULTILINE_TEST,'line one\nline two');}
 finally{restoreEnv(original);await rm(root,{recursive:true,force:true});}
});

test('missing .env is allowed and instance mode loads only the shared manifest .env',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'umb-dotenv-instance-')),project=path.join(root,'project'),original=Object.fromEntries(envNames.map(key=>[key,process.env[key]]));
 try{await mkdir(project);await writeFile(path.join(project,'umb.config.yaml'),baseConfig('instance-project'));await writeFile(path.join(project,'.env'),'UMB_ENV_FILE_PROJECT_LEAK_TEST=project-secret\n');await writeFile(path.join(root,'umb.instance.yaml'),'version: 1\nprojects: [./project/umb.config.yaml]\n');await writeFile(path.join(root,'.env'),'UMB_ENV_FILE_ONLY_TEST=instance-value\n');delete process.env.UMB_ENV_FILE_PROJECT_LEAK_TEST;delete process.env.UMB_ENV_FILE_ONLY_TEST;const loaded=await loadInstanceManifest(path.join(root,'umb.instance.yaml'));assert.equal(loaded.projects[0]?.config.project.id,'instance-project');assert.equal(loaded.projects[0]?.root,path.resolve(project));assert.equal(loaded.manifest.max_browser_contexts,8);assert.equal(process.env.UMB_ENV_FILE_ONLY_TEST,'instance-value');assert.equal(process.env.UMB_ENV_FILE_PROJECT_LEAK_TEST,undefined);}
 finally{restoreEnv(original);await rm(root,{recursive:true,force:true});}
});

test('instance manifest rejects duplicate project IDs and database targets',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'umb-instance-invalid-'));
 try{await writeFile(path.join(root,'one.yaml'),baseConfig('duplicate-id'));await writeFile(path.join(root,'two.yaml'),baseConfig('duplicate-id','./other.sqlite'));await writeFile(path.join(root,'three.yaml'),baseConfig('unique-id'));await writeFile(path.join(root,'four.yaml'),baseConfig('other-id','./.umb/../.umb/memory.sqlite'));
  await writeFile(path.join(root,'ids.instance.yaml'),'version: 1\nprojects: [./one.yaml, ./two.yaml]\n');await assert.rejects(loadInstanceManifest(path.join(root,'ids.instance.yaml')),/Duplicate project id/);
  await writeFile(path.join(root,'databases.instance.yaml'),'version: 1\nprojects: [./three.yaml, ./four.yaml]\n');await assert.rejects(loadInstanceManifest(path.join(root,'databases.instance.yaml')),/Duplicate project database/);
 }finally{await rm(root,{recursive:true,force:true});}
});
