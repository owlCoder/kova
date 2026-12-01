import type { CommandAssessment } from './CommandAssessment.js';
import type { TargetPlatform } from './CommandExecutionMode.js';

const SHELL_SYNTAX_PATTERN = /[&|;<>`\r\n]|\$\(|[(){}\[\]?*~]|\$/;
const WINDOWS_ENV_EXPANSION_PATTERN = /%[A-Za-z_][A-Za-z0-9_]*%/;
const UNSAFE_UNICODE_CONTROL_PATTERN =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/;

/** Conservative syntax parsing; a shell expression can never be allowlisted. */
export class CommandRiskClassifier {
  assess(command: string, platform: TargetPlatform = 'posix'): CommandAssessment {
    const hasUnsafeControlChars = UNSAFE_UNICODE_CONTROL_PATTERN.test(command);
    const containsShellSyntax =
      SHELL_SYNTAX_PATTERN.test(command) ||
      (platform === 'win32' && WINDOWS_ENV_EXPANSION_PATTERN.test(command));

    const tokens: string[] = [];
    let token = '',
      quote = '',
      escaped = false,
      active = false,
      invalid = hasUnsafeControlChars;

    for (const char of command) {
      if (escaped) {
        token += char;
        escaped = false;
        active = true;
        continue;
      }
      if (char === '\\' && quote !== "'") {
        if (platform === 'win32' && quote === '') {
          token += char;
          active = true;
          continue;
        }
        escaped = true;
        active = true;
        continue;
      }
      if (quote) {
        if (char === quote) {
          quote = '';
          active = true;
        } else {
          token += char;
        }
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        active = true;
        continue;
      }
      if (/\s/.test(char)) {
        if (active) tokens.push(token);
        token = '';
        active = false;
        continue;
      }
      token += char;
      active = true;
    }

    if (active) tokens.push(token);
    if (
      quote ||
      escaped ||
      tokens.length === 0 ||
      !tokens[0] ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])
    ) {
      invalid = true;
    }

    const normalized = tokens.join(' ').toLowerCase();
    const destructive =
      /(?:^|[\s;&|])(?:rm|rmdir)\s+.*(?:-[a-z]*r|--recursive)/i.test(command) ||
      /(?:^|[\s;&|])find\b.*-delete\b/i.test(command) ||
      /\bgit\s+(?:clean\b.*-[a-z]*[fd]|reset\s+--hard)/i.test(command) ||
      /\b(?:remove-item|del|erase|format|mkfs(?:\.[a-z0-9]+)?)\b/i.test(normalized);

    const executionMode = invalid ? 'Invalid' : containsShellSyntax ? 'Shell' : 'Argv';
    const executable = executionMode === 'Argv' ? (tokens[0] ?? null) : null;
    const args = executionMode === 'Argv' ? Object.freeze(tokens.slice(1)) : Object.freeze([]);
    const allowlistKey =
      executionMode === 'Argv' && executable ? JSON.stringify([executable, ...args]) : null;

    const reasons: string[] = [];
    if (destructive) reasons.push('Destructive command pattern detected');
    if (invalid) reasons.push('Command cannot be parsed unambiguously');
    else if (containsShellSyntax)
      reasons.push('Command contains shell syntax and requires explicit shell approval');

    return Object.freeze({
      originalCommand: command,
      executionMode,
      executable,
      args,
      containsShellSyntax,
      allowlistKey,
      risk: destructive ? 'Destructive' : 'ProcessExecution',
      reasons: Object.freeze(reasons),
    });
  }

  matches(
    command: CommandAssessment,
    allowlist: readonly string[],
    platform: TargetPlatform = 'posix',
  ): boolean {
    if (command.executionMode !== 'Argv' || command.allowlistKey === null) return false;
    return allowlist.some((entry) => {
      const parsedEntry = this.assess(entry, platform);
      return (
        parsedEntry.executionMode === 'Argv' &&
        parsedEntry.allowlistKey !== null &&
        parsedEntry.allowlistKey === command.allowlistKey
      );
    });
  }
}
