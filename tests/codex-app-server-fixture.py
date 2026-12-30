import json
import os
import pathlib
import sys
import time


def send(value):
    print(json.dumps(value), flush=True)


args = sys.argv[1:]
args_file = os.environ.get('UMB_CODEX_FIXTURE_ARGS_FILE')
if args_file:
    pathlib.Path(args_file).write_text(json.dumps(args))
cwd_file = os.environ.get('UMB_CODEX_FIXTURE_CWD_FILE')
if cwd_file:
    pathlib.Path(cwd_file).write_text(str(pathlib.Path.cwd()))
if args[0] == '--version':
    print('codex-cli ' + os.environ.get('UMB_CODEX_FIXTURE_VERSION', '0.146.0'))
    raise SystemExit(0)

if args[:2] == ['app-server', 'generate-ts']:
    output = pathlib.Path(args[args.index('--out') + 1])
    (output / 'v2').mkdir(parents=True)
    methods = ['thread/start', 'thread/resume', 'thread/fork', 'turn/start', 'turn/interrupt', 'mcpServerStatus/list']
    if os.environ.get('UMB_CODEX_FIXTURE_MISSING') == 'resume':
        methods.remove('thread/resume')
    requests = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput']
    (output / 'ClientRequest.ts').write_text('\n'.join('"method": "%s"' % method for method in methods))
    (output / 'ServerRequest.ts').write_text('\n'.join('"method": "%s"' % method for method in requests))
    (output / 'ServerNotification.ts').write_text('"method": "item/agentMessage/delta"\n"method": "turn/completed"')
    (output / 'v2' / 'SandboxMode.ts').write_text('export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";')
    (output / 'v2' / 'ThreadStartParams.ts').write_text('cwd?: string | null, sandbox?: SandboxMode | null')
    (output / 'v2' / 'ThreadResumeParams.ts').write_text('cwd?: string | null, sandbox?: SandboxMode | null')
    (output / 'v2' / 'ThreadForkParams.ts').write_text('cwd?: string | null, sandbox?: SandboxMode | null')
    (output / 'v2' / 'CommandExecutionApprovalDecision.ts').write_text('export type CommandExecutionApprovalDecision = "accept" | "decline";')
    (output / 'v2' / 'FileChangeApprovalDecision.ts').write_text('export type FileChangeApprovalDecision = "accept" | "decline";')
    (output / 'v2' / 'PermissionsRequestApprovalResponse.ts').write_text('scope: "turn", permissions: GrantedPermissionProfile')
    (output / 'v2' / 'ToolRequestUserInputResponse.ts').write_text('export type ToolRequestUserInputResponse = { answers: Record<string, string[]> };')
    raise SystemExit(0)

if args[0] != 'app-server':
    raise SystemExit(2)
if os.environ.get('UMB_CODEX_FIXTURE_MALFORMED') == '1':
    sys.stdout.write('not-json\n')
    sys.stdout.flush()

turn_sequence = 0
active_turn = None
threads = {}
def mark_turn(thread_id, turn_id, status):
    thread = threads.get(thread_id)
    if not thread:
        return
    turns = thread.setdefault('turns', [])
    thread.setdefault('status', {})['type'] = 'active' if status == 'inProgress' else 'idle'
    for turn in turns:
        if turn.get('id') == turn_id:
            turn['status'] = status
            return
    turns.append({'id': turn_id, 'status': status, 'items': [], 'error': None})


for line in sys.stdin:
    try:
        message = json.loads(line)
    except Exception:
        raise SystemExit(9)
    method = message.get('method')
    params = message.get('params') or {}
    if method == 'initialize':
        send({'id': message['id'], 'result': {'userAgent': 'fixture', 'codexHome': '/tmp/codex', 'platformFamily': 'unix', 'platformOs': 'linux'}})
    elif method == 'account/read':
        auth_mode = os.environ.get('UMB_CODEX_FIXTURE_AUTH', 'chatgpt')
        if any(key in os.environ for key in ('OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN')) or auth_mode in ('none', 'custom-no-auth'):
            account = None
        elif auth_mode == 'api-key':
            account = {'type': 'apiKey'}
        elif auth_mode == 'bedrock':
            account = {'type': 'amazonBedrock', 'usesCodexManagedCredentials': False}
        elif auth_mode == 'unknown':
            account = {'type': 'futureProvider'}
        elif auth_mode == 'malformed':
            account = {'type': 'chatgpt', 'email': 7, 'planType': 'plus'}
        else:
            account = {'type': 'chatgpt', 'email': 'private@example.test', 'planType': 'plus'}
        requires_openai_auth = auth_mode not in ('bedrock', 'custom-no-auth', 'unknown', 'malformed')
        send({'id': message['id'], 'result': {'account': account, 'requiresOpenaiAuth': requires_openai_auth}})
    elif method == 'mcpServerStatus/list':
        status_file = os.environ.get('UMB_CODEX_FIXTURE_STATUS_FILE')
        if status_file:
            pathlib.Path(status_file).write_text(json.dumps({'threadId': params.get('threadId'), 'serverName': params.get('serverName'), 'detail': params.get('detail')}))
        send({'id': message['id'], 'result': {'data': [{
            'name': params.get('serverName', 'fixture'),
            'runtimeStatus': 'connected',
            'serverInfo': {'name': 'Synthetic MCP', 'version': 'fixture-1'},
            'serverCapabilities': {'tools': {}, 'resources': {}, 'prompts': None, 'logging': None},
            'tools': {}, 'toolsError': None, 'resources': [], 'resourceTemplates': [],
            'authStatus': {'type': 'notRequired'},
            'httpOrigin': None, 'pluginId': None, 'toolListMeta': None,
        }], 'nextCursor': None}})
    elif method == 'thread/start':
        thread = {'id': 'thr-primary', 'sessionId': 'session-root', 'cwd': params['cwd'], 'status': {'type': 'idle'}, 'turns': []}
        threads[thread['id']] = thread
        send({'id': message['id'], 'result': {'thread': thread, 'cwd': thread['cwd']}})
    elif method == 'thread/fork':
        parent = threads[params['threadId']]
        thread = {'id': 'thr-context', 'sessionId': parent['sessionId'], 'cwd': params['cwd'], 'status': {'type': 'idle'}, 'turns': []}
        threads[thread['id']] = thread
        send({'id': message['id'], 'result': {'thread': thread, 'cwd': thread['cwd']}})
    elif method == 'thread/resume':
        thread_id = params['threadId']
        existing = threads.get(thread_id, {})
        root = os.environ.get('UMB_CODEX_FIXTURE_ROOT_ID', existing.get('sessionId', 'session-root'))
        cwd = os.environ.get('UMB_CODEX_FIXTURE_RESUME_CWD', params.get('cwd', existing.get('cwd', os.getcwd())))
        status = os.environ.get('UMB_CODEX_FIXTURE_RESUME_STATUS', existing.get('status', {}).get('type', 'idle'))
        thread = {'id': thread_id, 'sessionId': root, 'cwd': cwd, 'status': {'type': status}, 'turns': list(existing.get('turns', []))}
        threads[thread_id] = thread
        send({'id': message['id'], 'result': {'thread': thread, 'cwd': cwd}})
    elif method == 'turn/start':
        turn_sequence += 1
        active_turn = 'turn-' + str(turn_sequence)
        thread_id = params['threadId']
        prompt = params['input'][0]['text']
        mark_turn(thread_id, active_turn, 'inProgress')
        if os.environ.get('UMB_CODEX_FIXTURE_MODEL_UNAVAILABLE') == '1':
            send({'id': message['id'], 'error': {'code': 'model_not_found', 'message': 'status 400 model_not_found subreason model_not_in_accessible_catalog: this model is not supported when using Codex with a ChatGPT account'}})
            continue
        if prompt.startswith('offline:'):
            send({'id': message['id'], 'error': {'code': 'network_unavailable', 'message': 'Network connection is offline.'}})
            continue
        if os.environ.get('UMB_CODEX_FIXTURE_COMPLETE_BEFORE_START_RESPONSE') == '1':
            mark_turn(thread_id, active_turn, 'completed')
            send({'method': 'turn/started', 'params': {'threadId': thread_id, 'turn': {'id': active_turn}}})
            send({'method': 'turn/completed', 'params': {'threadId': thread_id, 'turn': {'id': active_turn, 'status': 'completed', 'error': None}}})
            send({'id': message['id'], 'result': {'turn': {'id': active_turn, 'status': 'inProgress', 'items': [], 'error': None}}})
            active_turn = None
            continue
        send({'id': message['id'], 'result': {'turn': {'id': active_turn, 'status': 'inProgress', 'items': [], 'error': None}}})
        send({'method': 'turn/started', 'params': {'threadId': thread_id, 'turn': {'id': active_turn}}})
        if prompt.startswith('approval:'):
            send({'id': 'approval-' + str(turn_sequence), 'method': 'item/commandExecution/requestApproval', 'params': {'threadId': thread_id, 'turnId': active_turn, 'itemId': 'item-approval', 'command': 'echo safe', 'cwd': os.getcwd(), 'reason': 'Fixture approval'}})
        elif prompt.startswith('permission:'):
            send({'id': 'permission-' + str(turn_sequence), 'method': 'item/permissions/requestApproval', 'params': {'threadId': thread_id, 'turnId': active_turn, 'itemId': 'item-permission', 'cwd': os.getcwd(), 'reason': 'Fixture permission', 'permissions': {'network': None, 'fileSystem': {'read': None, 'write': ['/tmp/codex-fixture.txt']}}}})
        elif prompt.startswith('question:'):
            send({'id': 'question-' + str(turn_sequence), 'method': 'item/tool/requestUserInput', 'params': {'threadId': thread_id, 'turnId': active_turn, 'itemId': 'item-question', 'questions': [
                {'id': 'choice', 'header': 'Choice', 'question': 'Choose one', 'isOther': True, 'isSecret': False, 'options': [{'label': 'A', 'description': 'First option'}, {'label': 'B', 'description': 'Second option'}]},
                {'id': 'secret', 'header': 'Secret', 'question': 'Enter a private value', 'isOther': False, 'isSecret': True, 'options': None}
            ]}})
        elif not prompt.startswith('hold:'):
            send({'method': 'item/agentMessage/delta', 'params': {'threadId': thread_id, 'turnId': active_turn, 'itemId': 'item-message', 'delta': 'READY'}})
            send({'method': 'turn/completed', 'params': {'threadId': thread_id, 'turn': {'id': active_turn, 'status': 'completed', 'error': None}}})
            mark_turn(thread_id, active_turn, 'completed')
            active_turn = None
    elif method == 'turn/steer':
        send({'id': message['id'], 'result': {'turnId': params['expectedTurnId']}})
    elif method == 'turn/interrupt':
        marker = os.environ.get('UMB_CODEX_FIXTURE_INTERRUPT_MARKER')
        if marker:
            pathlib.Path(marker).write_text('interrupt sent', encoding='utf8')
        order = os.environ.get('UMB_CODEX_FIXTURE_INTERRUPT_ORDER')
        if order == 'no-active-then-completed':
            send({'id': message['id'], 'error': {'code': -32600, 'message': 'no active turn to interrupt'}})
            time.sleep(0.02)
            send({'method': 'turn/completed', 'params': {'threadId': params['threadId'], 'turn': {'id': params['turnId'], 'status': 'completed', 'error': None}}})
            mark_turn(params['threadId'], params['turnId'], 'completed')
        elif order == 'permission-error':
            send({'id': message['id'], 'error': {'code': 'permission_denied', 'message': 'interrupt permission denied'}})
        elif order == 'notification-first':
            mark_turn(params['threadId'], params['turnId'], 'interrupted')
            send({'method': 'turn/completed', 'params': {'threadId': params['threadId'], 'turn': {'id': params['turnId'], 'status': 'interrupted', 'error': None}}})
            send({'id': message['id'], 'result': {}})
        else:
            send({'id': message['id'], 'result': {}})
            mark_turn(params['threadId'], params['turnId'], 'interrupted')
            send({'method': 'turn/completed', 'params': {'threadId': params['threadId'], 'turn': {'id': params['turnId'], 'status': 'interrupted', 'error': None}}})
        active_turn = None
    elif str(message.get('id', '')).startswith(('approval-', 'permission-', 'question-')):
        send({'method': 'item/agentMessage/delta', 'params': {'threadId': 'thr-primary', 'turnId': active_turn, 'itemId': 'item-reply', 'delta': json.dumps(message.get('result'), separators=(',', ':'))}})
        send({'method': 'turn/completed', 'params': {'threadId': 'thr-primary', 'turn': {'id': active_turn, 'status': 'completed', 'error': None}}})
        active_turn = None
    elif method == 'initialized':
        pass
