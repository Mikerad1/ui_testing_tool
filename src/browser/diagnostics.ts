const URL_IN_TEXT = /\b(?:[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+|data:[^\s"'<>]+)/giu;

/** Keep only the non-secret portion of an HTTP URL for diagnostic output. */
export function sanitizeDiagnosticUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return `${url.protocol}//[redacted]`;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return `${url.origin}${url.pathname}`.slice(0, 2048);
  } catch {
    return '[invalid URL]';
  }
}

/** Redact common credential formats, embedded URLs, and bound untrusted page text. */
export function sanitizeDiagnosticText(value: string, limit = 1000): string {
  let text = value.slice(0, 8192).replace(URL_IN_TEXT, raw => {
    const trailing = raw.match(/[),.;:!?]+$/u)?.[0] ?? '';
    const candidate = trailing ? raw.slice(0, -trailing.length) : raw;
    return `${sanitizeDiagnosticUrl(candidate)}${trailing}`;
  });

  text = text
    .replace(/["']?\b(headers?|cookie|set-cookie|request[_ -]?body|response[_ -]?body|body)\b["']?\s*[:=]\s*(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\{[^}]*\}|\[[^\]]*\]|[^\s,;]+)/giu, '$1=[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b[a-z0-9_.-]*(?:api[_-]?key|api[_-]?token|token|access[_-]?token|refresh[_-]?token|secret[_-]?access[_-]?key|private[_-]?key|access[_-]?key|password|secret|authorization)\s*[:=]\s*["']?[^\s,;"']+["']?/giu, '[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED]')
    .replace(/\b(?:sk_live_|gh[pousr]_)[A-Za-z0-9_-]{12,}\b/giu, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/giu, '[REDACTED]');
  return text.slice(0, Math.max(0, limit));
}

export type BrowserSourceLocation = { url?: string; line?: number; column?: number };

export function sanitizeSourceLocation(location: { url?: unknown; lineNumber?: unknown; columnNumber?: unknown }): BrowserSourceLocation | undefined {
  const result: BrowserSourceLocation = {};
  if (typeof location.url === 'string' && location.url) result.url = sanitizeDiagnosticUrl(location.url);
  if (Number.isInteger(location.lineNumber) && (location.lineNumber as number) >= 0) result.line = location.lineNumber as number;
  if (Number.isInteger(location.columnNumber) && (location.columnNumber as number) >= 0) result.column = location.columnNumber as number;
  return Object.keys(result).length ? result : undefined;
}

export function sourceLocationFromStack(stack: string | undefined): BrowserSourceLocation | undefined {
  if (!stack) return undefined;
  const match = stack.match(/(?:^|\n)\s*(?:at .+?\()?([a-z][a-z0-9+.-]*:\/\/[^\s)]+):(\d+):(\d+)\)?/iu);
  if (!match) return undefined;
  return sanitizeSourceLocation({ url: match[1], lineNumber: Number(match[2]), columnNumber: Number(match[3]) });
}
