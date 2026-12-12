/**
 * @module jsonc
 *
 * Minimal JSONC parser (line comments, block comments, trailing commas)
 * for reading tsconfig.json / jsconfig.json files.
 */

export function parseJsonc(text: string): unknown {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const noComments = stripComments(input);
  const cleaned = stripTrailingCommas(noComments);
  return JSON.parse(cleaned);
}

function stripComments(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i++;
      if (i < input.length) out += input[i]!;
    } else if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n' || input[i] === '\r') out += input[i]!;
        i++;
      }
      if (i >= input.length) throw new SyntaxError('Unterminated block comment in JSONC');
      i++; // advance past '/' of '*/'
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

function stripTrailingCommas(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === ',') {
      let j = i + 1;
      while (j < input.length && (input[j] === ' ' || input[j] === '\t' || input[j] === '\r' || input[j] === '\n')) {
        j++;
      }
      if (input[j] === '}' || input[j] === ']') continue;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}
