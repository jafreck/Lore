use std::collections::HashSet;

use scip::types::SymbolInformation;

pub(super) fn global(scip: &str) -> bool {
    !scip.is_empty() && !scip.starts_with("local ")
}

pub(super) fn id(scip: &str) -> String {
    crate::SymbolId::from_scip(scip).0
}

pub(super) fn package(scip: &str) -> Option<&str> {
    let mut parts = scip.split(' ');
    let pkg = parts.nth(2)?;
    parts.next()?;
    (!matches!(pkg, "" | ".")).then_some(pkg)
}

fn descriptors(scip: &str) -> Option<&str> {
    let (i, _) = scip
        .match_indices(' ')
        .filter(|(i, _)| !scip[..*i].ends_with(' '))
        .nth(3)?;
    Some(&scip[i + 1..])
}

pub(super) fn parent(scip: &str) -> Option<&str> {
    let body = descriptors(scip)?;
    let mut name = body.strip_suffix(['.', '#', '/', ':', '!'])?;
    if body.ends_with('.')
        && let Some((prefix, _)) = name.rsplit_once(')')
        && let Some((prefix, _)) = prefix.rsplit_once('(')
    {
        name = prefix;
    }
    let prefix = if let Some(mut quoted) = name.strip_suffix('`') {
        loop {
            let (before, _) = quoted.rsplit_once('`')?;
            if let Some(escaped) = before.strip_suffix('`') {
                quoted = escaped;
            } else {
                break before;
            }
        }
    } else {
        name.trim_end_matches(|c: char| c.is_ascii_alphanumeric() || "_+-$".contains(c))
    };
    (!prefix.is_empty()).then(|| &scip[..scip.len() - body.len() + prefix.len()])
}

pub(super) fn name(scip: &str, info: Option<&SymbolInformation>) -> String {
    if let Some(info) = info.filter(|s| !s.display_name.is_empty()) {
        return info.display_name.clone();
    }
    let body = descriptors(scip).unwrap_or(scip);
    let body = body.strip_suffix(['.', '#', '/', ':', '!']).unwrap_or(body);
    let body = re!(r"\(\+?[0-9]*\)$").replace(body, "");
    let body = re!(r"\([0-9a-f]{8,}\)$").replace(&body, "");
    let quoted = re!(r"`([^`]*(?:``[^`]*)*)`\s*$").captures(&body);
    let simple = match &quoted {
        Some(m) => m[1].replace("``", "`"),
        None => body
            .rsplit(['.', '#', '/', ':'])
            .next()
            .unwrap_or("")
            .replace('`', ""),
    };
    let mut simple = simple
        .trim_start()
        .strip_prefix('$')
        .map_or(simple.as_str(), str::trim_start);
    if quoted.is_none()
        && let Some(inner) = simple.strip_prefix('(').and_then(|s| s.strip_suffix(')'))
    {
        simple = inner;
    }
    if simple.is_empty() { scip } else { simple }.to_owned()
}

pub(super) fn signature(doc: &str) -> Option<String> {
    let cleaned = re!(r"(?i)```[a-z0-9_+-]*\n")
        .replace_all(doc, "")
        .replace("```", "");
    let sig = cleaned.trim();
    (!sig.is_empty()).then(|| sig.to_owned())
}

fn callable(scip: &str) -> bool {
    re!(r"\(\+?[0-9]*\)\.$").is_match(scip)
}

fn hashed_function(scip: &str) -> bool {
    re!(r"\([0-9a-f]{8,}\)\.$").is_match(scip)
}

pub(super) fn kind(scip: &str, info: Option<&SymbolInformation>) -> &'static str {
    let hint = info
        .and_then(|s| s.documentation.first())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let interface = hint.contains("interface ") || hint.contains("trait ");
    // SCIP SymbolInformation.Kind values, including language-specific variants.
    match info.map_or(0, |s| s.kind.value()) {
        18 | 26 | 45 | 66..=72 | 74 | 76 | 80 => "method",
        17 => "function",
        9 => "constructor",
        7 | 75 if interface => "interface",
        7 | 75 => "class",
        49 => "struct",
        21 | 42 | 53 => "interface",
        11 => "enum",
        12 => "enum_member",
        54..=57 => "type_alias",
        8 => "constant",
        15 | 41 | 79 | 81 => "property",
        60 | 61 | 77 | 82 => "variable",
        29 | 30 | 35 | 36 | 64 => "module",
        27 | 37 | 38 | 44 | 52 | 58 => "parameter",
        25 => "macro",
        _ if callable(scip) => {
            if hint.contains("constructor") {
                "constructor"
            } else if scip.contains('#') {
                "method"
            } else {
                "function"
            }
        }
        _ if scip.ends_with('#') => {
            if interface {
                "interface"
            } else if hint.contains("struct ") {
                "struct"
            } else if hint.contains("enum ") {
                "enum"
            } else if hint.contains("type ") {
                "type_alias"
            } else {
                "class"
            }
        }
        _ if scip.ends_with('/') => "module",
        _ if scip.ends_with('.') => {
            if hint.contains("(enum member)") {
                "enum_member"
            } else if hint.contains("const ") {
                "constant"
            } else if hint.contains("(property)") {
                "property"
            } else if hashed_function(scip) {
                "function"
            } else {
                "variable"
            }
        }
        _ if scip.ends_with(':') && hint.contains("(module)") => "module",
        _ if scip.ends_with(':') => "property",
        _ if scip.ends_with('!') => "macro",
        _ if scip.ends_with([')', ']']) => "parameter",
        _ => "variable",
    }
}

pub(super) fn edge_kind(
    scip: &str,
    syntax: i32,
    target: Option<&str>,
    import: bool,
) -> &'static str {
    if import {
        return "import";
    }
    match target {
        Some("function" | "method" | "constructor" | "macro") => "call",
        Some("class" | "interface" | "struct" | "enum" | "type_alias") => "type_ref",
        Some(_) => "reference",
        None if matches!(syntax, 15..=18) => "call",
        None if matches!(syntax, 19 | 20) => "type_ref",
        None if callable(scip) || hashed_function(scip) => "call",
        None if scip.ends_with(['#', ']']) => "type_ref",
        None => "reference",
    }
}

pub(super) fn priority(path: &str) -> u8 {
    if re!(r"(?i)\.(?:c|cc|cpp|cxx|c\+\+|m|mm)$").is_match(path) {
        0
    } else if re!(r"(?i)\.(?:h|hh|hpp|hxx|h\+\+|inl|ipp)$").is_match(path) {
        2
    } else {
        1
    }
}

pub(super) fn exports<'a>(language: &str, source: &'a str) -> HashSet<&'a str> {
    let mut names = HashSet::new();
    if matches!(language, "typescript" | "javascript") {
        for m in re!(r"(?m)^\s*export\s+(?:type\s+)?\{([^}]+)\}").captures_iter(source) {
            let rest = &source[m.get(0).unwrap().end()..];
            if re!(r"^\s*from\b").is_match(rest) {
                continue;
            }
            for part in m.get(1).unwrap().as_str().split(',') {
                let part = re!(r"^type\s+")
                    .find(part)
                    .map_or(part, |m| &part[m.end()..]);
                let local = re!(r"\s+as\s+")
                    .split(part.trim())
                    .next()
                    .unwrap_or("")
                    .trim();
                if re!(r"^[a-zA-Z_$][a-zA-Z0-9_$]*$").is_match(local) {
                    names.insert(local);
                }
            }
        }
        for m in re!(r"(?mR)^\s*export\s+default\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*;?$")
            .captures_iter(source)
        {
            let name = m.get(1).unwrap().as_str();
            if !matches!(
                name,
                "async" | "function" | "class" | "abstract" | "interface" | "const" | "let" | "var"
            ) {
                names.insert(name);
            }
        }
        for m in
            re!(r"\b(?:module\.)?exports\.([A-Za-z_$][a-zA-Z0-9_$]*)\s*=").captures_iter(source)
        {
            names.insert(m.get(1).unwrap().as_str());
        }
    } else if language == "python"
        && let Some(all) = re!(r"(?s)\b__all__\s*=\s*[\[(](.*?)[\])]").captures(source)
    {
        for m in
            re!(r#"['"]([A-Za-z_][a-zA-Z0-9_]*)['"]"#).captures_iter(all.get(1).unwrap().as_str())
        {
            names.insert(m.get(1).unwrap().as_str());
        }
    }
    names
}

pub(super) fn exported(
    language: &str,
    path: &str,
    name: &str,
    kind: &str,
    parent: bool,
    declaration: &str,
    explicit: bool,
) -> bool {
    match language {
        "typescript" | "javascript" => !parent && (explicit
            || re!(r"^export\b").is_match(declaration)
            || re!(r"\bexport\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|namespace)\b").is_match(declaration)
            || (path.ends_with(".d.ts") && re!(r"^declare\b").is_match(declaration))),
        "go" => (!parent || kind == "method") && name.starts_with(|c: char| c.is_ascii_uppercase()),
        "rust" => (!parent || kind == "method")
            && !re!(r"\bpub\s*\(\s*(?:self|super)\s*\)").is_match(declaration)
            && re!(r"\bpub(?:\s*\([^)]*\))?\b").is_match(declaration),
        "java" | "csharp" | "php" | "swift" => {
            !re!(r"\b(?:private|protected|internal|fileprivate)\b").is_match(declaration)
                && (re!(r"\bpublic\b").is_match(declaration)
                    || (language == "swift" && re!(r"\bopen\b").is_match(declaration)))
        }
        "kotlin" | "scala" => !parent && !re!(r"\b(?:private|protected|internal)\b").is_match(declaration),
        "python" => !parent && explicit,
        "c" | "cpp" | "objc" => !parent && (priority(path) == 2 || !re!(r"\bstatic\b").is_match(declaration)),
        "zig" => !parent && re!(r"\bpub\b").is_match(declaration),
        _ => !parent && !name.starts_with('_'),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_escaped_descriptors_and_disambiguators() {
        let scip = "s m p v src/`a.ts`/Foo#`back``tick`(+1).";
        assert_eq!(parent(scip), Some("s m p v src/`a.ts`/Foo#"));
        assert_eq!(name(scip, None), "back`tick");
        assert_eq!(kind(scip, None), "method");
        assert_eq!(name("s m p v $ parse(39d222e79bbfb7c0).", None), "parse");
        assert_eq!(parent("s m p v f()."), None);
        assert_eq!(
            signature("```c++\nint f();\n```").as_deref(),
            Some("int f();")
        );
    }

    #[test]
    fn collects_local_exports_not_reexports() {
        let source = "export { a, b as other };\nexport { c } from './x';\nexport default d;\nmodule.exports.e = 1;";
        assert_eq!(
            exports("typescript", source),
            HashSet::from(["a", "b", "d", "e"])
        );
        assert_eq!(
            exports("python", "__all__ = ('a',\n \"_b\")"),
            HashSet::from(["a", "_b"])
        );
    }
}
