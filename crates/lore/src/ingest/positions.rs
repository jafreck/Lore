use scip::types::{
    MultiLineRange, Occurrence, PositionEncoding as Encoding, SingleLineRange,
    occurrence::{Typed_enclosing_range, Typed_range},
};

use super::spans;

fn single(r: SingleLineRange) -> Vec<i32> {
    vec![r.line, r.start_character, r.end_character]
}

fn multi(r: MultiLineRange) -> Vec<i32> {
    vec![r.start_line, r.start_character, r.end_line, r.end_character]
}

// Fields 8–11 supersede the repeated int32 fields, including for duplicate detection.
pub(super) fn resolve_typed(occ: &mut Occurrence) {
    match occ.typed_range.take() {
        Some(Typed_range::SingleLineRange(r)) => occ.range = single(r),
        Some(Typed_range::MultiLineRange(r)) => occ.range = multi(r),
        _ => {}
    }
    match occ.typed_enclosing_range.take() {
        Some(Typed_enclosing_range::SingleLineEnclosingRange(r)) => occ.enclosing_range = single(r),
        Some(Typed_enclosing_range::MultiLineEnclosingRange(r)) => occ.enclosing_range = multi(r),
        _ => {}
    }
}

pub(super) fn encoding(encoding: Encoding, language: &str) -> Option<Encoding> {
    use Encoding::*;
    match encoding {
        UnspecifiedPositionEncoding if matches!(language, "c" | "cpp") => {
            Some(UTF8CodeUnitOffsetFromLineStart)
        }
        UnspecifiedPositionEncoding | UTF16CodeUnitOffsetFromLineStart => None,
        other => Some(other),
    }
}

/// Offsets within `text` are UTF-8 byte offsets. All database columns count UTF-16 units.
pub(super) struct Source<'a> {
    pub text: &'a str,
    pub starts: Vec<usize>,
}

impl<'a> Source<'a> {
    pub fn new(text: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.match_indices('\n').map(|(i, _)| i + 1));
        Self { text, starts }
    }

    pub fn line(&self, line: usize) -> Option<&'a str> {
        let start = *self.starts.get(line)?;
        let end = self.starts.get(line + 1).map_or(self.text.len(), |i| i - 1);
        let line = &self.text[start..end];
        Some(line.strip_suffix('\r').unwrap_or(line))
    }

    pub fn byte_offset(&self, line: usize, units: usize) -> Option<usize> {
        let text = self.line(line)?;
        Some(self.starts[line] + utf16_prefix(text, units))
    }

    fn column(&self, line: i32, character: i32, encoding: Encoding) -> i32 {
        let Some(text) = self.line(line as usize) else {
            return 0;
        };
        let offset = character.max(0) as usize;
        if text.is_ascii() {
            return offset.min(text.len()) as i32;
        }
        if encoding == Encoding::UTF8CodeUnitOffsetFromLineStart {
            let end = text.floor_char_boundary(offset.min(text.len()));
            text[..end].encode_utf16().count() as i32
        } else {
            text.chars()
                .take(offset)
                .map(char::len_utf16)
                .sum::<usize>() as i32
        }
    }

    fn normalize_range(&self, range: &mut [i32], encoding: Encoding) {
        match range {
            [line, start, end] => {
                *start = self.column(*line, *start, encoding);
                *end = self.column(*line, *end, encoding);
            }
            [line, start, end_line, end, ..] => {
                *start = self.column(*line, *start, encoding);
                *end = self.column(*end_line, *end, encoding);
            }
            _ => {}
        }
    }

    pub fn normalize(&self, occurrences: &mut [Occurrence], encoding: Encoding) {
        if self.text.is_ascii() {
            return;
        }
        for occ in occurrences {
            self.normalize_range(&mut occ.range, encoding);
            self.normalize_range(&mut occ.enclosing_range, encoding);
        }
    }
}

pub(super) fn utf16_prefix(text: &str, mut units: usize) -> usize {
    if text.len() <= units {
        return text.len();
    }
    if text.as_bytes()[..units].is_ascii() {
        return units;
    }
    for (i, c) in text.char_indices() {
        if c.len_utf16() > units {
            return i;
        }
        units -= c.len_utf16();
    }
    text.len()
}

pub(super) fn selection(occ: &Occurrence) -> (i32, i32) {
    (
        occ.range.first().copied().unwrap_or(0),
        occ.range.get(1).copied().unwrap_or(0),
    )
}

#[derive(Debug, PartialEq)]
pub(super) struct Location {
    pub start: (usize, usize),
    pub end: (usize, usize),
    pub selection: (usize, usize),
}

impl Location {
    pub fn new(
        source: &Source,
        occ: &Occurrence,
        language: &str,
        kind: &str,
        lines: usize,
    ) -> Self {
        let (line, col) = selection(occ);
        let token_end = occ
            .range
            .get(3)
            .or_else(|| occ.range.get(2))
            .copied()
            .unwrap_or(col);
        let (start, end) = match *occ.enclosing_range.as_slice() {
            [l, a, b] => ((l, a), (l, b)),
            [l, a, r, b, ..] => ((l, a), (r, b)),
            _ => ((line, col), (line, token_end)),
        };
        // Some indexers start an enclosing range after the identifier on a typed RHS.
        let start = start.min((line, col));
        let end = end.max((line, token_end));
        let last = lines - 1;
        let line = (line.max(0) as usize).min(last);
        let col = col.max(0) as usize;
        let sl = (start.0.max(0) as usize).min(line);
        let sc = if sl == start.0 as usize {
            start.1.max(0) as usize
        } else {
            col
        };
        let mut el = (end.0.max(0) as usize).clamp(line, last);
        let mut ec = if el == end.0 as usize {
            end.1.max(0) as usize
        } else {
            col
        };
        if el == sl
            && let Some((l, c)) = spans::recover(source, language, kind, line, col)
            && l > el
        {
            el = l.min(last);
            ec = c;
        }
        if sl == el {
            ec = ec.max(sc);
        }
        Self {
            start: (sl + 1, sc + 1),
            end: (el + 1, ec + 1),
            selection: (line + 1, col + 1),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_ranges_precede_legacy_and_normalize_both_endpoints() {
        let source = Source::new("🚀 α\r\n🦀!\n");
        let mut occ = Occurrence {
            range: vec![7, 9, 10],
            ..Default::default()
        };
        occ.set_single_line_range(SingleLineRange {
            line: 0,
            start_character: 5,
            end_character: 7,
            ..Default::default()
        });
        occ.set_multi_line_enclosing_range(MultiLineRange {
            start_line: 0,
            start_character: 2,
            end_line: 1,
            end_character: 5,
            ..Default::default()
        });
        resolve_typed(&mut occ);
        source.normalize(
            std::slice::from_mut(&mut occ),
            encoding(Encoding::UnspecifiedPositionEncoding, "cpp").unwrap(),
        );
        assert_eq!(occ.range, [0, 3, 4]);
        assert_eq!(occ.enclosing_range, [0, 0, 1, 3]);
        assert_eq!(
            source.column(0, 3, Encoding::UTF32CodeUnitOffsetFromLineStart),
            4
        );
        assert_eq!(source.byte_offset(0, 4), Some(7));
    }
}
