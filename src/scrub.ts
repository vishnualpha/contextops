/** Remove things that look like credentials before any text leaves a developer's machine. */
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key removed]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[key removed]'],
  [/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, '[key removed]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[key removed]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[key removed]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[key removed]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[token removed]'],
  [/(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[token removed]'],
  [/((?:api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*["']?)[^\s"']{6,}/gi, '$1[removed]'],
  [/(:\/\/[^\s:/@]+:)[^\s@/]{3,}(@)/g, '$1[removed]$2'],
];

export function scrub(text: string | undefined): string | undefined {
  if (!text) return text;
  let t = text;
  for (const [re, rep] of PATTERNS) t = t.replace(re, rep);
  return t;
}
