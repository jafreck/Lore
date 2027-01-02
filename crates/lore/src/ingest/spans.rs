use std::{cmp::Reverse, collections::BTreeSet};

use super::positions::{Source, utf16_prefix};

/// Sweep inclusively over each symbol's line interval. Width, later start, and
/// finally ID break ties in that order, independent of document insertion order.
pub(super) struct SpanIndex<'a>(Vec<(usize, Option<&'a str>)>);

impl<'a> SpanIndex<'a> {
    pub fn new(spans: impl IntoIterator<Item = (usize, usize, &'a str)>) -> Self {
        let mut events = Vec::new();
        for (start, end, id) in spans {
            let key = (end - start, Reverse(start), id);
            events.push((start, true, key));
            events.push((end + 1, false, key));
        }
        events.sort_unstable_by_key(|e| (e.0, e.1));
        let mut active = BTreeSet::new();
        let mut runs = Vec::new();
        for boundary in events.chunk_by(|a, b| a.0 == b.0) {
            for &(_, add, key) in boundary {
                if add {
                    active.insert(key);
                } else {
                    active.remove(&key);
                }
            }
            runs.push((boundary[0].0, active.first().map(|key| key.2)));
        }
        Self(runs)
    }

    pub fn find(&self, line: usize) -> Option<&'a str> {
        let i = self.0.partition_point(|&(start, _)| start <= line);
        self.0.get(i.checked_sub(1)?)?.1
    }
}

const MAX_LINES: usize = 10_000;
const MAX_UNITS: usize = 512 * 1024;

/// Recover a missing body end as a zero-based (line, UTF-16 column) pair.
pub(super) fn recover(
    src: &Source,
    lang: &str,
    kind: &str,
    line: usize,
    col: usize,
) -> Option<(usize, usize)> {
    let line_end = |n| Some((n, src.line(n)?.encode_utf16().count()));
    match lang {
        "python" | "ruby" => {
            if !matches!(kind, "function" | "method" | "class") {
                return None;
            }
            return line_end(if lang == "python" {
                python(src, line)?
            } else {
                ruby(src, line)?
            });
        }
        "c" | "cpp" if kind == "macro" => {
            let mut n = line;
            while n < line + 1024
                && src.line(n)?.trim_end_matches([' ', '\t']).ends_with('\\')
                && n + 1 < src.starts.len()
            {
                n += 1;
            }
            return line_end(n);
        }
        "objc" if !matches!(kind, "function" | "method" | "struct" | "enum") => return None,
        "c" | "cpp" | "go" | "java" | "kotlin" | "scala" | "csharp" | "rust" | "javascript"
        | "typescript" | "php" | "dart" | "swift" | "zig" | "objc" => {}
        _ => return None,
    }
    let js_variable =
        matches!(lang, "javascript" | "typescript") && matches!(kind, "variable" | "constant");
    if !js_variable
        && !matches!(
            kind,
            "function"
                | "method"
                | "constructor"
                | "class"
                | "interface"
                | "struct"
                | "enum"
                | "type_alias"
        )
    {
        return None;
    }
    let start = src.byte_offset(line, col)?;
    let line_limit = src
        .starts
        .get(line + MAX_LINES)
        .copied()
        .unwrap_or(src.text.len());
    let limit = start + utf16_prefix(&src.text[start..line_limit], MAX_UNITS);
    let scan = Scanner {
        code: &src.text.as_bytes()[..limit],
        lang,
    };
    let expression =
        matches!(lang, "kotlin" | "scala") && matches!(kind, "function" | "method" | "constructor");
    let open = scan.body(start, js_variable, expression)?;
    let close = scan.matching(open)?;
    let end = src.starts.partition_point(|&i| i <= close) - 1;
    Some((
        end,
        src.text[src.starts[end]..=close].encode_utf16().count(),
    ))
}

fn quoted(s: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    while i < s.len() {
        if s[i] == s[start] || s[i] == b'\n' {
            return i + 1;
        }
        i += if s[i] == b'\\' { 2 } else { 1 };
    }
    s.len()
}

fn indent(s: &str) -> usize {
    s.bytes()
        .take_while(|b| matches!(b, b' ' | b'\t'))
        .map(|b| if b == b'\t' { 4 } else { 1 })
        .sum()
}

fn python(src: &Source, line: usize) -> Option<usize> {
    let base = indent(src.line(line)?);
    let mut triple = None;
    let mut depth = 0usize;
    let mut colon = false;
    let mut end = line;
    for n in line..=(line + MAX_LINES).min(src.starts.len() - 1) {
        let text = src.line(n)?;
        if colon && triple.is_none() {
            let trimmed = text.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if indent(text) <= base {
                break;
            }
        }
        end = n;
        let s = text.as_bytes();
        let mut i = 0;
        while i < s.len() {
            if let Some(q) = triple {
                if s[i..].starts_with(&[q; 3]) {
                    triple = None;
                    i += 3;
                } else {
                    i += if s[i] == b'\\' { 2 } else { 1 };
                }
                continue;
            }
            match s[i] {
                b'#' => break,
                q @ (b'"' | b'\'') if s[i..].starts_with(&[q; 3]) => {
                    triple = Some(q);
                    i += 3;
                    continue;
                }
                b'"' | b'\'' => {
                    i = quoted(s, i);
                    continue;
                }
                b'(' | b'[' | b'{' => depth += 1,
                b')' | b']' | b'}' => depth = depth.saturating_sub(1),
                b':' if depth == 0 => colon = true,
                _ => {}
            }
            i += 1;
        }
    }
    (colon && end > line).then_some(end)
}

fn ruby_code(text: &str) -> String {
    let s = text.as_bytes();
    let mut code = String::new();
    let mut start = 0;
    let mut i = 0;
    while i < s.len() {
        match s[i] {
            b'#' => break,
            b'\'' | b'"' => {
                code.push_str(&text[start..i]);
                code.push(' ');
                i = quoted(s, i);
                start = i;
            }
            _ => i += 1,
        }
    }
    code.push_str(&text[start..i]);
    code
}

fn endless(code: &str) -> bool {
    re!(r"^[^;]*=(?:$|[^=>~])").is_match(code)
}

fn ruby_blocks(code: &str) -> (usize, usize) {
    let mut opens = re!(
        r"(?:^\s*|[;=(&|]\s*|\breturn\s+)(class|module|def|begin|case|if|unless|while|until|for)\b"
    )
    .captures_iter(code)
    .filter(|m| &m[1] != "def" || !endless(&code[m.get(0).unwrap().end()..]))
    .count();
    let mut ends = 0;
    for m in re!(r"\b(?:do|end)\b").find_iter(code) {
        if code[..m.start()].ends_with(['.', ':', '@', '$']) {
            continue;
        }
        if m.as_str() == "end" {
            ends += 1;
        } else if re!(r"^(?:\s*\|[^|]*\|)?\s*(?:;|$)").is_match(&code[m.end()..]) {
            opens += 1;
        }
    }
    (opens, ends)
}

fn ruby(src: &Source, line: usize) -> Option<usize> {
    let header = ruby_code(src.line(line)?);
    if re!(r"^\s*def\b").is_match(&header) && endless(&header) && !re!(r"\bdo\b").is_match(&header)
    {
        return None;
    }
    let (opens, ends) = ruby_blocks(&header);
    if ends > 0 && ends >= opens {
        return None;
    }
    let mut depth = 1;
    for n in line + 1..=line + MAX_LINES {
        let (opens, ends) = ruby_blocks(&ruby_code(src.line(n)?));
        depth += opens;
        if ends >= depth {
            return Some(n);
        }
        depth -= ends;
    }
    None
}

/// Braces, comments and literal delimiters all use ASCII, so the scanner can
/// walk bytes and convert just the result back to a UTF-16 column.
struct Scanner<'a> {
    code: &'a [u8],
    lang: &'a str,
}

impl Scanner<'_> {
    fn body(&self, mut i: usize, js_variable: bool, expression: bool) -> Option<usize> {
        let s = self.code;
        let mut assigned = !js_variable;
        let mut function = !js_variable;
        let (mut params, mut return_type) = (false, false);
        let (mut parens, mut brackets) = (0usize, 0usize);
        while i < s.len() {
            if let Some(end) = self.skip(i) {
                i = end;
                continue;
            }
            let top = parens == 0 && brackets == 0;
            let prev = i.checked_sub(1).and_then(|n| s.get(n));
            let next = s.get(i + 1);
            let assignment = s[i] == b'='
                && !matches!(next, Some(b'>' | b'='))
                && !matches!(prev, Some(b'!' | b'<' | b'>'));
            let ident = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$');
            match s[i] {
                b'(' => parens += 1,
                b')' if parens > 0 => {
                    parens -= 1;
                    if parens == 0 && brackets == 0 && assigned && !function {
                        params = true;
                    }
                }
                b'[' => brackets += 1,
                b']' => brackets = brackets.saturating_sub(1),
                _ if !top => {}
                b';' | b'}' => return None,
                b'=' if expression && assignment => {
                    // Scala and Kotlin expression bodies must not borrow the next function's braces.
                    i += 1;
                    while i < s.len() {
                        if s[i].is_ascii_whitespace() {
                            i += 1;
                        } else if s[i] == b'/' {
                            i = self.skip(i)?;
                        } else {
                            return (s[i] == b'{').then_some(i);
                        }
                    }
                    return None;
                }
                b'{' if function => return Some(i),
                b'{' if !assigned || return_type => {
                    // An inline TypeScript object type before the initializer or arrow.
                    i = self.matching(i)? + 1;
                    continue;
                }
                b'{' => return None,
                _ if !assigned => assigned = assignment,
                b':' if params => return_type = true,
                b'=' if next == Some(&b'>') => function = true,
                b'f' if s[i..].starts_with(b"function")
                    && !prev.is_some_and(ident)
                    && !s.get(i + 8).is_some_and(ident) =>
                {
                    function = true
                }
                _ => {}
            }
            i += 1;
        }
        None
    }

    fn matching(&self, open: usize) -> Option<usize> {
        let mut depth = 1;
        let mut i = open + 1;
        while i < self.code.len() {
            if let Some(end) = self.skip(i) {
                i = end;
                continue;
            }
            match self.code[i] {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(i);
                    }
                }
                _ => {}
            }
            i += 1;
        }
        None
    }

    fn skip(&self, i: usize) -> Option<usize> {
        let s = self.code;
        let rest = &s[i..];
        match s[i] {
            b'/' if rest.starts_with(b"//") => Some(self.skip_line(i)),
            b'\\' if self.lang == "zig" && rest.starts_with(b"\\\\") => Some(self.skip_line(i)),
            b'/' if rest.starts_with(b"/*") => {
                let nested = matches!(self.lang, "rust" | "kotlin" | "scala" | "swift");
                let mut depth = 1;
                let mut j = i + 2;
                while j + 1 < s.len() {
                    if nested && s[j..].starts_with(b"/*") {
                        depth += 1;
                        j += 2;
                    } else if s[j..].starts_with(b"*/") {
                        depth -= 1;
                        j += 2;
                        if depth == 0 {
                            return Some(j);
                        }
                    } else {
                        j += 1;
                    }
                }
                Some(s.len())
            }
            b'\'' if self.lang == "rust" => {
                // A lifetime/label is not a character literal.
                if rest.get(1) == Some(&b'\\') || rest.get(2) == Some(&b'\'') {
                    Some(quoted(s, i))
                } else {
                    Some(i + 1)
                }
            }
            q @ (b'\'' | b'"') => {
                let triple = self.lang == "dart"
                    || (q == b'"' && matches!(self.lang, "kotlin" | "scala" | "swift"));
                if !triple || !rest.starts_with(&[q; 3]) {
                    return Some(quoted(s, i));
                }
                let escapes = matches!(self.lang, "dart" | "swift");
                let mut j = i + 3;
                while j < s.len() {
                    if s[j..].starts_with(&[q; 3]) {
                        return Some(j + 3);
                    }
                    j += if escapes && s[j] == b'\\' { 2 } else { 1 };
                }
                Some(s.len())
            }
            b'`' if self.lang == "go" => Some(
                rest[1..]
                    .iter()
                    .position(|&b| b == b'`')
                    .map_or(s.len(), |n| i + n + 2),
            ),
            b'`' if matches!(self.lang, "javascript" | "typescript") => Some(self.template(i)),
            _ => None,
        }
    }

    fn skip_line(&self, start: usize) -> usize {
        self.code[start..]
            .iter()
            .position(|&b| b == b'\n')
            .map_or(self.code.len(), |n| start + n + 1)
    }

    fn template(&self, start: usize) -> usize {
        let s = self.code;
        // Each nested template remembers the interpolation depth it interrupted.
        let mut stack = Vec::new();
        let mut depth = 0;
        let mut i = start + 1;
        while i < s.len() {
            if depth == 0 {
                match s[i] {
                    b'\\' => i += 1,
                    b'`' => match stack.pop() {
                        Some(d) => depth = d,
                        None => return i + 1,
                    },
                    b'$' if s.get(i + 1) == Some(&b'{') => {
                        depth = 1;
                        i += 1;
                    }
                    _ => {}
                }
            } else if s[i] == b'`' {
                stack.push(depth);
                depth = 0;
            } else if let Some(end) = self.skip(i) {
                i = end;
                continue;
            } else if s[i] == b'{' {
                depth += 1;
            } else if s[i] == b'}' {
                depth -= 1;
            }
            i += 1;
        }
        s.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweep_handles_overlaps_and_equal_width_ties() {
        let index = SpanIndex::new([(1, 10, "o"), (3, 5, "b"), (3, 5, "a"), (4, 6, "z")]);
        assert_eq!(index.find(3), Some("a"));
        assert_eq!(index.find(4), Some("z"));
        assert_eq!(index.find(7), Some("o"));
        assert_eq!(index.find(11), None);
    }

    #[test]
    fn brace_recovery_skips_non_code_and_inline_types() {
        let ts = Source::new(
            "const f: () => {x: string} = (): {x: string} => {\n return {x: `} ${`}`}`};\n /*🚀*/ }",
        );
        assert_eq!(recover(&ts, "typescript", "constant", 0, 6), Some((2, 9)));
        let rust = Source::new("fn f<'a>(s: &'a str) {\n /* /* } */ } */ let c = '}';\n}");
        assert_eq!(recover(&rust, "rust", "function", 0, 3), Some((2, 1)));
        let scala = Source::new("def f() = 1\ndef g() = {\n  2\n}");
        assert_eq!(recover(&scala, "scala", "function", 0, 4), None);
        assert_eq!(recover(&scala, "scala", "function", 1, 4), Some((3, 1)));
    }

    #[test]
    fn non_brace_languages_handle_nested_blocks_and_literals() {
        let py = Source::new("def f(\n  a: int\n):\n  x = '''\nfake\n'''\n  pass\n# tail\nnext()");
        assert_eq!(recover(&py, "python", "function", 0, 4), Some((6, 6)));
        let rb = Source::new(
            "class C\n def a\n  x.each do |y|\n   puts 'end' if y\n  end\n end\n def b = 1\nend",
        );
        assert_eq!(recover(&rb, "ruby", "method", 1, 5), Some((5, 4)));
        assert_eq!(recover(&rb, "ruby", "class", 0, 6), Some((7, 3)));
    }
}
