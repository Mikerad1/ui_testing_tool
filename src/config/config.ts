import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { projectRepositoriesSchema } from './repositories.js';
import { McpServersSchema } from './mcp.js';
import { isConfiguredMemoryEnvironment } from '../memory/environment.js';
import { qaConfigSchema, type QaConfig, requireQaExecutionEnvironment, type QaExecutionEnvironment } from './qa.js';
const serverSchema=z.object({host:z.string().default('127.0.0.1'),port:z.number().int().min(1).max(65535).default(7317),auth:z.object({mode:z.enum(['token','none']).default('token'),token_env:z.string().default('UMB_MCP_TOKEN')}).strict().default({})}).strict().default({});
const approvalRule=z.object({action:z.union([z.enum(['click','fill','press','select','type','keyboard','upload']),z.literal('any')]),target:z.discriminatedUnion('by',[z.object({by:z.literal('test_id'),value:z.string().min(1).max(200)}).strict(),z.object({by:z.literal('role'),role:z.string().min(1).max(100),name:z.string().min(1).max(200)}).strict()]),origin:z.string().url().optional(),description:z.string().min(1).max(300)}).strict();
const authConfig=z.discriminatedUnion('mode',[z.object({mode:z.literal('interactive')}).strict(),z.object({mode:z.literal('workflow'),workflow_id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/)}).strict()]);
export const configSchema=z.object({version:z.literal(1),project:z.object({id:z.string().regex(/^[\w-]+$/),name:z.string().min(1),base_url:z.string().url()}).strict(),repositories:projectRepositoriesSchema.optional(),server:serverSchema,browser:z.object({engine:z.enum(['chromium','firefox','webkit']).default('chromium'),headless:z.boolean().default(true),ignore_https_errors:z.boolean().default(false),viewport:z.object({width:z.number().int().positive(),height:z.number().int().positive()}).default({width:1440,height:900}),allowed_origins:z.array(z.string().url()).default([]),diagnostics:z.object({console_errors:z.boolean().default(true),page_errors:z.boolean().default(true),failed_requests:z.boolean().default(true),http_errors:z.boolean().default(true),capacity:z.number().int().min(1).max(1000).default(100)}).strict().default({}),snapshot:z.object({redact_selectors:z.array(z.string().min(1).max(500)).max(100).default([])}).strict().optional()}).strict().default({}),application_auth:authConfig.optional(),coordination:z.object({path:z.string().min(1).max(1024)}).strict().optional(),artifacts:z.object({directory:z.string().min(1).default('./.umb/artifacts'),max_file_bytes:z.number().int().min(1024).max(100000000).default(10000000),max_total_bytes:z.number().int().min(1024).max(1000000000).default(100000000),max_count:z.number().int().min(1).max(10000).default(100),max_age_days:z.number().int().min(1).max(3650).default(30)}).strict().optional(),security:z.object({high_risk: z.array(approvalRule).max(100)}).strict().optional(),memory:z.object({database:z.string().default('./.umb/memory.sqlite'),environment:z.string().refine(isConfiguredMemoryEnvironment).optional(),python_executable:z.string().min(1).max(1024).refine(value=>path.isAbsolute(value)).optional(),patterns_file:z.string().min(1).max(1024).optional(),persistent_learning_writes:z.boolean().default(false),trust_yaml_seeds:z.boolean().default(false)}).strict().default({}),knowledge:z.object({path:z.string().default('./umb-knowledge')}).strict().default({}),mcp_servers:McpServersSchema.optional(),qa:qaConfigSchema.optional()}).strict().superRefine((value,ctx)=>{if(value.application_auth?.mode==='interactive'&&value.browser.headless)ctx.addIssue({code:'custom',path:['browser','headless'],message:'Interactive application auth requires browser.headless: false'});const base=new URL(value.project.base_url);if(!['http:','https:'].includes(base.protocol)||base.username||base.password)ctx.addIssue({code:'custom',path:['project','base_url'],message:'The application base URL must use HTTP(S) and cannot contain credentials.'});for(const[index,originText]of value.browser.allowed_origins.entries()){try{const origin=new URL(originText);if(!['http:','https:'].includes(origin.protocol)||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw Error('not-origin');}catch{ctx.addIssue({code:'custom',path:['browser','allowed_origins',index],message:'Allowed origins must be plain HTTP(S) origins without credentials, paths, queries, or fragments.'});}}});
export const instanceManifestSchema=z.object({version:z.literal(1),server:serverSchema,max_browser_contexts:z.number().int().min(1).max(64).default(8),projects:z.array(z.string().min(1).max(2048)).min(1).max(64)}).strict();
type ParsedConfig=z.infer<typeof configSchema>;
export type Config=Omit<ParsedConfig,'browser'>&{browser:Omit<ParsedConfig['browser'],'engine'>&{engine?:ParsedConfig['browser']['engine']}};
export type { ProjectRepositories } from './repositories.js';
export type { QaConfig, QaExecutionEnvironment };
export type InstanceManifest=z.infer<typeof instanceManifestSchema>;
export type LoadedProject={config:Config;root:string;configPath:string};
/** Parse and strictly validate an in-memory project config without loading adjacent env files. */
export function parseConfigYaml(text:string):Config {
 const data=parse(text,{uniqueKeys:true,version:'1.2'});
 return configSchema.parse(data) as Config;
}
/** Parse the shared `umb serve --instance` manifest without loading dotenv or touching projects. */
export function parseInstanceManifestYaml(text:string):InstanceManifest {
 const data=parse(text,{uniqueKeys:true,version:'1.2'});
 return instanceManifestSchema.parse(data);
}
function decodeDoubleQuoted(value:string){let output='';for(let i=0;i<value.length;i++){const current=value[i]!;if(current==='\\'&&i+1<value.length){const next=value[++i]!;output+=next==='n'?'\n':next==='r'?'\r':next==='"'?'"':next==='\\'?'\\':`\\${next}`;}else output+=current;}return output;}
function parseEnv(content:string):Record<string,string>{
 const text=content.replace(/^\uFEFF/,'');const result:Record<string,string>={};let index=0;
 while(index<text.length){let end=text.indexOf('\n',index);if(end<0)end=text.length;let line=text.slice(index,end).replace(/\r$/,'');index=end+1;line=line.trim();if(!line||line.startsWith('#'))continue;line=line.replace(/^export\s+/,'');const match=line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);if(!match)continue;const key=match[1]!,raw=match[2]??'';let value='';const quote=raw[0];if(quote==='"'||quote==="'"||quote==='`'){
   let body=raw.slice(1),closed=false;for(;;){let at=-1,escaped=false;for(let i=0;i<body.length;i++){if(body[i]===quote&&!escaped){at=i;break;}if(body[i]==='\\'&&quote==='"')escaped=!escaped;else escaped=false;}if(at>=0){value=body.slice(0,at);closed=true;break;}if(index>=text.length){value=body;break;}const next=text.indexOf('\n',index);const stop=next<0?text.length:next;body+='\n'+text.slice(index,stop).replace(/\r$/,'');index=stop+1;}if(!closed)value=body;if(quote==='"')value=decodeDoubleQuoted(value);
  }else value=raw.replace(/\s+#.*$/,'').trim();result[key]=value;
 }
 return result;
}
/** Load an optional dotenv file next to a config/manifest without replacing host-provided variables. */
export async function loadEnvFile(filename:string):Promise<void>{const envPath=path.join(path.dirname(path.resolve(filename)),'.env');let content:string;try{content=await readFile(envPath,'utf8');}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}for(const[key,value]of Object.entries(parseEnv(content)))if(process.env[key]===undefined)process.env[key]=value;}
export async function loadConfig(filename:string,options:{loadEnv?:boolean}={}){const absolute=path.resolve(filename),root=path.dirname(absolute);if(options.loadEnv!==false)await loadEnvFile(absolute);return{config:parseConfigYaml(await readFile(absolute,'utf8')),root};}
export function permittedQaExecutionEnvironment(config: Pick<Config,'qa'>, environmentId: string): QaExecutionEnvironment {
 return requireQaExecutionEnvironment(config.qa, environmentId);
}
export async function loadInstanceManifest(filename:string):Promise<{manifest:InstanceManifest;root:string;projects:LoadedProject[]}>{
 const absolute=path.resolve(filename),root=path.dirname(absolute);await loadEnvFile(absolute);const manifest=parseInstanceManifestYaml(await readFile(absolute,'utf8'));
 const projects:LoadedProject[]=[];const ids=new Set<string>(),databases=new Set<string>();
 for(const configuredPath of manifest.projects){const configPath=path.resolve(root,configuredPath),loaded=await loadConfig(configPath,{loadEnv:false});if(ids.has(loaded.config.project.id))throw Error(`Duplicate project id in instance manifest: ${loaded.config.project.id}`);ids.add(loaded.config.project.id);const db=await canonicalTarget(loaded.root,loaded.config.memory.database);if(databases.has(db))throw Error(`Duplicate project database target in instance manifest: ${loaded.config.memory.database}`);databases.add(db);projects.push({...loaded,configPath});}
 return{manifest,root,projects};
}
async function canonicalTarget(root:string,target:string):Promise<string>{const absolute=await safePath(root,target);let probe=absolute;for(;;){try{const resolved=await realpath(probe);return path.resolve(resolved,path.relative(probe,absolute));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;const parent=path.dirname(probe);if(parent===probe)throw error;probe=parent;}}}
export async function safePath(root:string,target:string,allowMissing=true){const canonicalRoot=await realpath(root);const absolute=path.resolve(canonicalRoot,target),relative=path.relative(canonicalRoot,absolute);if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))throw Error(`Path escapes project root: ${target}`);let current=absolute;while(true){try{const resolved=await realpath(current);const r=path.relative(canonicalRoot,resolved);if(r==='..'||r.startsWith(`..${path.sep}`)||path.isAbsolute(r))throw Error(`Symlink escapes project root: ${target}`);return absolute;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT'||!allowMissing)throw e;const parent=path.dirname(current);if(parent===current)throw e;current=parent;}}}
