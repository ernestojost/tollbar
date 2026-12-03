import type { FileDiff, Finding } from '../types.ts';
import type { Rule, RuleContext } from './common.ts';
import { secretsRule } from './secrets.ts';
import { sensitiveFilesRule } from './files.ts';
import { makeCodeRule } from './code.ts';
import { makeImportsRule } from './imports.ts';

export async function runRules(files: FileDiff[], ctx: RuleContext, disabledRules: string[]): Promise<Finding[]> {
  const disabled = new Set(disabledRules);
  const rules: Rule[] = [secretsRule, sensitiveFilesRule, makeCodeRule(disabledRules), makeImportsRule()];
  const out: Finding[] = [];
  for (const file of files) {
    for (const rule of rules) {
      if (disabled.has(rule.id)) continue;
      const found = await rule.check(file, ctx);
      out.push(...found.filter((f) => !f.rule || !disabled.has(f.rule)));
    }
  }
  return out;
}
