// Minimal leveled logger that redacts secrets before anything is printed.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function fmt(v) {
  if (v instanceof Error) return v.stack || v.message;
  if (typeof v === 'object' && v !== null) {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

export function createLogger({ level = 'info', secrets = [] } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const redact = (text) => {
    let out = String(text);
    for (const s of secrets) {
      if (s && String(s).length >= 6) out = out.split(String(s)).join('[redacted]');
    }
    return out;
  };
  const log = (lvl, args) => {
    if (LEVELS[lvl] < min) return;
    const line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${args.map(fmt).join(' ')}`;
    (LEVELS[lvl] >= LEVELS.warn ? console.error : console.log)(redact(line));
  };
  return {
    debug: (...a) => log('debug', a),
    info: (...a) => log('info', a),
    warn: (...a) => log('warn', a),
    error: (...a) => log('error', a),
  };
}
