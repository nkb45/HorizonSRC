const SENSITIVE_KEY_PATTERN =
  /key|secret|token|password|passphrase|auth|cookie|session|credential|cipher|iv|url|target|payload|query/i;

function sanitizeValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return '[REDACTED]';
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactInlineSecrets(value.message),
    };
  }
  if (typeof value === 'string') {
    return redactInlineSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(key, item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeValue(k, v);
    }
    return out;
  }
  return value;
}

function redactInlineSecrets(input: string): string {
  return input
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL_REDACTED]')
    .replace(/(sid|u|token|key|secret|password)=[^&\s]+/gi, '$1=[REDACTED]');
}

function writeLog(level: 'INFO' | 'WARN' | 'ERROR', event: string, meta?: Record<string, unknown>): void {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
  };
  if (meta) {
    for (const [k, v] of Object.entries(meta)) {
      entry[k] = sanitizeValue(k, v);
    }
  }
  const line = JSON.stringify(entry);
  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  info(event: string, meta?: Record<string, unknown>): void {
    writeLog('INFO', event, meta);
  },
  warn(event: string, meta?: Record<string, unknown>): void {
    writeLog('WARN', event, meta);
  },
  error(event: string, meta?: Record<string, unknown>): void {
    writeLog('ERROR', event, meta);
  },
};
