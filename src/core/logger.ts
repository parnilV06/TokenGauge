import * as vscode from 'vscode';

export type LogLevel = 'info' | 'warn' | 'error';

const REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  [/\bsk-[A-Za-z0-9._-]+/g, '[REDACTED]'],
  [/((?:x-[a-z0-9-]+-)?csrf[_-]?token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [
    /("?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret|password)"?\s*[:=]\s*"?)[^\s"',}]+/gi,
    '$1[REDACTED]',
  ],
  [/([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*)[^\s"']+/g, '$1[REDACTED]'],
];

/**
 * Remove bearer tokens, CSRF tokens, and API keys from a log line.
 */
export function redactSecrets(input: string): string {
  let output = typeof input === 'string' ? input : String(input);
  for (const [pattern, replacement] of REDACTION_RULES) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

export class Logger {
  private channel: vscode.OutputChannel | undefined;

  private ensureChannel(): vscode.OutputChannel {
    if (this.channel === undefined) {
      this.channel = vscode.window.createOutputChannel('TokenGauge');
    }
    return this.channel;
  }

  log(level: LogLevel, message: string): void {
    const safeMessage = redactSecrets(message);
    const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${safeMessage}`;
    this.ensureChannel().appendLine(line);
  }

  info(message: string): void {
    this.log('info', message);
  }

  warn(message: string): void {
    this.log('warn', message);
  }

  error(message: string): void {
    this.log('error', message);
  }

  show(preserveFocus = true): void {
    this.ensureChannel().show(preserveFocus);
  }

  dispose(): void {
    this.channel?.dispose();
    this.channel = undefined;
  }
}
