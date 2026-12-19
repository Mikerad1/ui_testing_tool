import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig, safePath } from '../config/config.js';

type BridgeRecord = { endpoint: string; token: string; pid: number; config: string };
const equal = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
async function bridgeFile(root: string, configPath: string) {
  const key = createHash('sha256').update(await realpath(configPath)).digest('hex').slice(0, 24);
  return safePath(root, `.umb/desktop-bridge-${key}.json`);
}

/** A loopback proxy gives stdio clients a disposable credential instead of the MCP token. */
export async function publishDesktopBridge(root: string, configPath: string, upstream: URL, upstreamToken: string) {
  if (upstream.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(upstream.hostname) || upstream.pathname !== '/mcp') throw Error('Invalid local MCP endpoint.');
  const file = await bridgeFile(root, configPath);
  await mkdir(path.dirname(file), { recursive: true });
  const token = randomBytes(32).toString('hex');
  const proxy = createServer((req, res) => {
    const host = `127.0.0.1:${(proxy.address() as { port: number }).port}`;
    if (req.headers.host !== host || req.headers.origin || !equal(req.headers.authorization ?? '', `Bearer ${token}`)) {
      res.writeHead(403).end(); return;
    }
    if (req.url === '/health' && req.method === 'GET') { res.writeHead(200).end('ok'); return; }
    if (req.url !== '/mcp' || !['GET', 'POST', 'DELETE'].includes(req.method ?? '')) { res.writeHead(404).end(); return; }
    const headers: Record<string, string> = { authorization: `Bearer ${upstreamToken}` };
    for (const name of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const forwarded = request(upstream, { method: req.method, headers }, response => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    });
    forwarded.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on('close', () => forwarded.destroy());
    req.pipe(forwarded);
  });
  await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
  const endpoint = `http://127.0.0.1:${(proxy.address() as { port: number }).port}/mcp`;
  const record: BridgeRecord = { endpoint, token, pid: process.pid, config: await realpath(configPath) };
  const temporary = `${file}.${token}.tmp`;
  try { await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
  catch (error) { await unlink(temporary).catch(() => {}); proxy.closeAllConnections(); proxy.close(); throw error; }
  return async () => {
    try {
      const current = JSON.parse(await readFile(file, 'utf8')) as BridgeRecord;
      if (current.token === token) await unlink(file);
    } catch { /* The record may already have been removed. */ }
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  };
}

/** Forward the complete MCP protocol, including server requests and elicitation. */
export async function connectDesktopStdio(configPath: string): Promise<boolean> {
  const { root } = await loadConfig(configPath);
  const file = await bridgeFile(root, configPath);
  let record: BridgeRecord;
  try { record = JSON.parse(await readFile(file, 'utf8')) as BridgeRecord; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw Error('Invalid desktop bridge record.'); }
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(record.endpoint) || !/^[a-f0-9]{64}$/.test(record.token) || !Number.isSafeInteger(record.pid) || record.config !== await realpath(configPath)) throw Error('Invalid desktop bridge record.');
  const health = new URL('/health', record.endpoint);
  try {
    const response = await fetch(health, { headers: { authorization: `Bearer ${record.token}` }, signal: AbortSignal.timeout(2000), redirect: 'error' });
    if (!response.ok) throw Error('Desktop bridge refused the connection.');
  } catch {
    try { process.kill(record.pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    }
    throw Error('The desktop MCP bridge is unavailable. Close and reopen the desktop project.');
  }
  const remote = new StreamableHTTPClientTransport(new URL(record.endpoint), { requestInit: { headers: { authorization: `Bearer ${record.token}` } } });
  const local = new StdioServerTransport();
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  local.onmessage = message => { void remote.send(message).catch(() => finish()); };
  remote.onmessage = message => { void local.send(message).catch(() => finish()); };
  local.onclose = finish; remote.onclose = finish;
  local.onerror = remote.onerror = () => finish();
  process.stdin.once('end', finish); process.stdin.once('close', finish);
  process.once('SIGTERM', finish); process.once('SIGINT', finish);
  try { await remote.start(); await local.start(); await done; }
  finally {
    process.stdin.off('end', finish); process.stdin.off('close', finish);
    process.off('SIGTERM', finish); process.off('SIGINT', finish);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([remote.terminateSession().catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]);
    if (timer) clearTimeout(timer);
    await Promise.allSettled([local.close(), remote.close()]);
  }
  return true;
}
