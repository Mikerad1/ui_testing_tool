import{test}from'node:test';import{strict as assert}from'node:assert';import{mkdtemp,rm,writeFile}from'node:fs/promises';import os from'node:os';import path from'node:path';import{safePath,loadConfig,parseConfigYaml}from'../src/config/config.js';
test('safePath rejects traversal',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-path-'));try{await assert.rejects(()=>safePath(root,path.join('..','outside')));}finally{await rm(root,{recursive:true,force:true});}});
test('browser HTTPS certificate errors default to strict and require a boolean opt-in',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-config-'));const file=path.join(root,'config.yaml'),base='version: 1\nproject: {id: demo, name: Demo, base_url: https://localhost:3000}\n';try{await writeFile(file,base);assert.equal((await loadConfig(file)).config.browser.ignore_https_errors,false);await writeFile(file,base+'browser: {ignore_https_errors: true}\n');assert.equal((await loadConfig(file)).config.browser.ignore_https_errors,true);await writeFile(file,base+'browser: {ignore_https_errors: "true"}\n');await assert.rejects(loadConfig(file));}finally{await rm(root,{recursive:true,force:true});}});
test('browser diagnostics capture categories default on and remain individually configurable',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-diagnostics-config-')),file=path.join(root,'config.yaml'),base='version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\n';try{await writeFile(file,base);assert.deepEqual((await loadConfig(file)).config.browser.diagnostics,{console_errors:true,page_errors:true,failed_requests:true,http_errors:true,capacity:100});await writeFile(file,base+'browser:\n  diagnostics:\n    http_errors: false\n');const configured=(await loadConfig(file)).config.browser.diagnostics;assert.equal(configured.http_errors,false);assert.equal(configured.console_errors,true);assert.equal(configured.page_errors,true);assert.equal(configured.failed_requests,true);}finally{await rm(root,{recursive:true,force:true});}});
test('strict artifact quotas and approval rules validate',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-config-'));const file=path.join(root,'config.yaml');const base=`version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\nartifacts: {max_file_bytes: 10000, max_total_bytes: 20000, max_count: 2, max_age_days: 3}\nsecurity:\n  high_risk:\n    - action: click\n      target: {by: test_id, value: delete}\n      description: Delete record\n`;try{await writeFile(file,base);const {config}=await loadConfig(file);assert.equal(config.artifacts?.max_count,2);await writeFile(file,base.replace('action: click','action: any'));assert.equal((await loadConfig(file)).config.security?.high_risk[0]?.action,'any');for(const invalid of [base.replace('max_count: 2','max_count: 0'),base.replace('by: test_id','by: text'),base.replace('action: click','action: navigate')]){await writeFile(file,invalid);await assert.rejects(loadConfig(file));}}finally{await rm(root,{recursive:true,force:true});}});
test('application auth config strictly selects interactive or workflow mode',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-auth-config-')),file=path.join(root,'config.yaml'),base='version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\n';try{await writeFile(file,base);assert.equal((await loadConfig(file)).config.application_auth,undefined);await writeFile(file,base+'browser: {headless: false}\napplication_auth: {mode: interactive}\n');assert.deepEqual((await loadConfig(file)).config.application_auth,{mode:'interactive'});await writeFile(file,base+'application_auth: {mode: workflow, workflow_id: sign-in}\n');assert.deepEqual((await loadConfig(file)).config.application_auth,{mode:'workflow',workflow_id:'sign-in'});for(const invalid of [base+'application_auth: {mode: interactive}\n',base+'browser: {headless: false}\napplication_auth: {mode: interactive, workflow_id: sign-in}\n',base+'application_auth: {mode: workflow}\n',base+'application_auth: {mode: workflow, workflow_id: "../secret"}\n']){await writeFile(file,invalid);await assert.rejects(loadConfig(file));}}finally{await rm(root,{recursive:true,force:true});}});

test('browser snapshot redaction selectors are bounded project configuration',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-snapshot-config-')),file=path.join(root,'config.yaml'),base='version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\n';try{await writeFile(file,base+'browser:\n  snapshot:\n    redact_selectors: ["input[name=secret]", "#private-field"]\n');assert.deepEqual((await loadConfig(file)).config.browser.snapshot?.redact_selectors,['input[name=secret]','#private-field']);await writeFile(file,base+'browser:\n  snapshot:\n    redact_selectors: [""]\n');await assert.rejects(loadConfig(file));}finally{await rm(root,{recursive:true,force:true});}});
test('memory config has no redaction controls and strictly validates persistence settings',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-memory-config-')),file=path.join(root,'config.yaml'),base='version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\n';try{await writeFile(file,base);const defaults=(await loadConfig(file)).config.memory;assert.equal(defaults.trust_yaml_seeds,false);assert.equal(defaults.persistent_learning_writes,false);await writeFile(file,base+'memory:\n  persistent_learning_writes: true\n  trust_yaml_seeds: true\n');const configured=(await loadConfig(file)).config.memory;assert.equal(configured.persistent_learning_writes,true);assert.equal(configured.trust_yaml_seeds,true);for(const invalid of [base+'memory: {sensitive_paths: ["/private"]}\n',base+'memory: {sensitive_values_env: [PRIVATE_VALUE]}\n',base+'artifacts: {redact_sensitive: true}\n',base+'memory: {trust_yaml_seeds: "yes"}\n',base+'memory: {persistent_learning_writes: "yes"}\n',base+'memory: {unknown: true}\n']){await writeFile(file,invalid);await assert.rejects(loadConfig(file));}}finally{await rm(root,{recursive:true,force:true});}});
test('memory environment is a canonical configured scope and reserves legacy for migration',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-memory-environment-')),file=path.join(root,'config.yaml'),base='version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\n';try{await writeFile(file,base);assert.equal((await loadConfig(file)).config.memory.environment,undefined);await writeFile(file,base+'memory: {environment: staging_1}\n');assert.equal((await loadConfig(file)).config.memory.environment,'staging_1');for(const invalid of ['legacy','Staging','staging west','staging/path','a'.repeat(65)]){await writeFile(file,base+`memory: {environment: ${JSON.stringify(invalid)}}\n`);await assert.rejects(loadConfig(file));}}finally{await rm(root,{recursive:true,force:true});}});
test('memory sidecar executable configuration requires an explicit absolute path',async()=>{const root=await mkdtemp(path.join(os.tmpdir(),'umb-memory-exec-')),file=path.join(root,'config.yaml'),base='version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\n';try{await writeFile(file,base+`memory: {python_executable: ${JSON.stringify(path.resolve('python.exe'))}}\n`);assert.equal((await loadConfig(file)).config.memory.python_executable,path.resolve('python.exe'));await writeFile(file,base+'memory: {python_executable: python}\n');await assert.rejects(loadConfig(file));}finally{await rm(root,{recursive:true,force:true});}});

test('project MCP definitions accept typed inert transports and reject unsafe or secret-bearing values',()=>{
 const base='version: 1\nproject: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}\n';
 const configured=parseConfigYaml(base+`mcp_servers:
  - name: local-fixture
    transport: stdio
    command: fixture-mcp
    args: ["--mode", "inert"]
    cwd: .
    env_vars: [MCP_FIXTURE_TOKEN]
  - name: remote-fixture
    transport: streamable_http
    enabled: true
    url: http://127.0.0.1:3217/mcp
    bearer_token_env_var: MCP_FIXTURE_TOKEN
    env_http_headers:
      - {header: X-Fixture, env_var: MCP_FIXTURE_HEADER}
`);
 assert.equal(configured.mcp_servers?.[0]?.enabled,false);
 assert.deepEqual(configured.mcp_servers?.[0]?.transport,'stdio');
 assert.deepEqual(configured.mcp_servers?.[0]?.args,['--mode','inert']);
 assert.equal(configured.mcp_servers?.[1]?.transport,'streamable_http');
 for(const invalid of [
  `mcp_servers:
  - {name: duplicate, transport: stdio, command: fixture}
  - {name: duplicate, transport: stdio, command: fixture}
`,
  `mcp_servers:
  - {name: outside, transport: streamable_http, url: http://mcp.example.test/server}
`,
  `mcp_servers:
  - {name: query, transport: streamable_http, url: https://mcp.example.test/server?token=secret}
`,
  `mcp_servers:
  - {name: credentials, transport: streamable_http, url: https://user:secret@mcp.example.test/server}
`,
  `mcp_servers:
  - {name: path-token, transport: streamable_http, url: https://mcp.example.test/mcp/access_token=private-sentinel}
`,
  `mcp_servers:
  - {name: traversal, transport: stdio, command: fixture, cwd: ../outside}
`,
  `mcp_servers:
  - {name: blank-command, transport: stdio, command: "   "}
`,
  `mcp_servers:
  - {name: raw, transport: stdio, command: fixture, args: ["Bearer private-sentinel"]}
`,
  `mcp_servers:
  - {name: raw-env, transport: stdio, command: fixture, env_vars: [MCP_TOKEN=private-sentinel]}
`,
 ]) assert.throws(()=>parseConfigYaml(base+invalid));
});
