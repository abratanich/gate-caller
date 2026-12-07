const LEVELS = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 } as const;
let min: number = LEVELS.INFO;

export function setLevel(l: string) { min = LEVELS[l as keyof typeof LEVELS] ?? LEVELS.INFO; }

const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const out = (lvl: keyof typeof LEVELS, msg: string) => { if (LEVELS[lvl] >= min) console.log(`${ts()} [${lvl}] ${msg}`); };

export const log = {
  debug: (m: string) => out('DEBUG', m),
  info: (m: string) => out('INFO', m),
  warn: (m: string) => out('WARNING', m),
  error: (m: string) => out('ERROR', m),
};
