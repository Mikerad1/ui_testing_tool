export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

export function negotiateSmokeMcpProtocolVersion(requested) {
  if (typeof requested !== 'string') return null;
  return SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
}

export function buildSmokeMcpConfigOverrides({ serverName, command, args, cwd }) {
  const configKey = 'mcp_servers.' + serverName;
  return [
    '--config', configKey + '.enabled=true',
    '--config', configKey + '.environment_id="local"',
    '--config', configKey + '.command=' + JSON.stringify(command),
    '--config', configKey + '.args=' + JSON.stringify(args),
    '--config', configKey + '.cwd=' + JSON.stringify(cwd),
  ];
}

export function buildSmokeMcpStatusParams(threadId, serverName) {
  return { threadId, serverName, detail:'toolsAndAuthOnly' };
}

export function parseCodexCliVersion(output) {
  const match = String(output).match(/(?:^|\s)codex(?:-cli)?\s+v?(\d+)\.(\d+)\.(\d+)(?:\s|$)/i);
  if (!match) return null;
  return {
    major:Number(match[1]),
    minor:Number(match[2]),
    patch:Number(match[3]),
    text:match[1] + '.' + match[2] + '.' + match[3],
  };
}

export function supportsCodexMcpStatusSmoke(output) {
  const version = parseCodexCliVersion(output);
  if (!version) return false;
  if (version.major > 0) return true;
  if (version.minor > 180) return true;
  if (version.minor < 180) return false;
  return version.patch >= 0;
}
