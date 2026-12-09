import { clipExpr, splitAttributes } from './hcl';

/** Parse a `.tfvars` or `.tfvars.json` file into variable name -> clipped value string. */
export function parseTfvars(src: string, file: string): Record<string, string> {
  if (file.endsWith('.json')) {
    try {
      const parsed = JSON.parse(src);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        out[k] = clipExpr(JSON.stringify(v));
      }
      return out;
    } catch {
      return {};
    }
  }

  const out: Record<string, string> = {};
  for (const attr of splitAttributes(src)) {
    out[attr.key] = clipExpr(attr.expr);
  }
  return out;
}
