//! A bounded PTY journal. Keep recent bytes verbatim (including partial
//! writes), but fold the prefix that would be lost into a terminal screen.
//! Small sessions incur no emulation cost and plain logs retain scrollback.
use std::collections::VecDeque;
use std::num::NonZeroU16;

const LIMIT: usize = 256 * 1024;
const PAGE: usize = 64 * 1024;
// The PTY and the parser must agree. Bounds prevent a client's resize from
// allocating two enormous grids on the daemon.
pub(super) fn size(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(10, 400), rows.clamp(4, 150))
}

pub(super) struct Replay {
    bytes: Vec<u8>,
    prefix: Option<vt100::Parser>,
    // Byte offsets in the unparsed tail. Only the writer can resize.
    resizes: VecDeque<(usize, u16, u16)>,
}

fn parser() -> vt100::Parser {
    let (cols, rows) = crate::pty::MANAGED_SIZE;
    vt100::Parser::new(
        NonZeroU16::new(rows).unwrap(),
        NonZeroU16::new(cols).unwrap(),
        0,
    )
}

impl Replay {
    pub(super) fn new() -> Self {
        Self {
            bytes: Vec::new(),
            prefix: None,
            resizes: VecDeque::new(),
        }
    }

    pub(super) fn resize(&mut self, cols: u16, rows: u16) {
        let offset = self.bytes.len();
        if self.resizes.back().is_some_and(|&(at, ..)| at == offset) {
            self.resizes.pop_back();
        }
        if self
            .resizes
            .back()
            .is_some_and(|&(_, c, r)| (c, r) == (cols, rows))
        {
            return;
        }
        if self.resizes.len() == 256 {
            // Bound a pathological sequence of single-byte writes and resizes.
            self.resizes.pop_front();
        }
        self.resizes.push_back((offset, cols, rows));
    }

    pub(super) fn push(&mut self, data: &[u8]) {
        self.bytes.extend_from_slice(data);
        if self.bytes.len() <= LIMIT {
            return;
        }
        let start = self.bytes.len() - LIMIT + PAGE;
        let tail = &self.bytes[start..start + 8192];
        // Restart the journal at the beginning of an escape sequence or
        // after a complete line. For a very long line keep UTF-8 intact.
        let cut = start
            + tail
                .iter()
                .enumerate()
                .find_map(|(i, &b)| match b {
                    b'\n' => Some(i + 1),
                    0x1b => Some(i),
                    _ => None,
                })
                .unwrap_or_else(|| {
                    tail.iter()
                        .take(3)
                        .take_while(|&&b| b & 0xc0 == 0x80)
                        .count()
                });
        let screen = self.prefix.get_or_insert_with(parser);
        let mut from = 0;
        while let Some(&(at, cols, rows)) = self.resizes.front() {
            if at > cut {
                break;
            }
            self.resizes.pop_front();
            screen.process(&self.bytes[from..at]);
            screen.set_size(
                NonZeroU16::new(rows).unwrap(),
                NonZeroU16::new(cols).unwrap(),
            );
            from = at;
        }
        screen.process(&self.bytes[from..cut]);
        self.bytes.drain(..cut);
        for (at, ..) in &mut self.resizes {
            *at -= cut;
        }
    }

    pub(super) fn tail(&self, limit: usize) -> &[u8] {
        &self.bytes[self.bytes.len().saturating_sub(limit)..]
    }

    pub(super) fn render(&self) -> Vec<u8> {
        let Some(prefix) = &self.prefix else {
            return self.bytes.clone();
        };
        let screen = prefix.screen();
        let mut output = Vec::new();
        if screen.alternate_screen() {
            // Rebuild both buffers. Leaving vim/less must reveal the shell
            // that was behind it, even if ?1049h rolled out of the journal.
            let mut original = parser();
            *original.screen_mut() = screen.clone();
            original.process(b"\x1b[?1049l");
            output.extend(original.screen().state_formatted().as_bytes());
            output.extend(b"\x1b[?1049h");
        }
        output.extend(screen.state_formatted().as_bytes());
        output.extend(&self.bytes);
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_alternate_screen_primary_shell_and_late_output() {
        let mut replay = Replay::new();
        replay.push(b"working in staging\r\n\x1b[?1049h\x1b[H\x1b[36mATLAS\x1b[m\x1b[?25l");
        for n in 0..25_000 {
            replay.push(format!("\x1b[5;1H\x1b[2Kstep {n}").as_bytes());
        }
        assert!(replay.bytes.len() <= LIMIT);
        let mut client = parser();
        client.process(&replay.render());
        let screen = client.screen();
        assert!(screen.alternate_screen());
        assert!(screen.hide_cursor());
        assert_eq!(screen.cell(0, 0).unwrap().fgcolor(), vt100::Color::Idx(6));
        assert_eq!(screen.contents(), "ATLAS\n\n\n\nstep 24999");
        client.process(b" done");
        assert!(client.screen().contents().ends_with("step 24999 done"));
        client.process(b"\x1b[?1049l");
        assert_eq!(client.screen().contents(), "working in staging");
    }

    #[test]
    fn keeps_raw_tail_and_applies_writer_size_at_the_correct_offset() {
        let mut replay = Replay::new();
        replay.push(b"hi");
        replay.resize(80, 20);
        replay.resize(150, 42);
        replay.push(b"\x1b[32;121Hwide");
        for _ in 0..10_000 {
            replay.push("\x1b[2;1Happ ready · 東京 — 🦀     ".as_bytes());
        }
        let mut client = parser();
        client.set_size(42.try_into().unwrap(), 150.try_into().unwrap());
        client.process(&replay.render());
        assert_eq!(client.screen().cell(31, 120).unwrap().contents(), "w");
        assert!(client.screen().contents().contains("app ready · 東京 — 🦀"));
        assert!(replay.tail(8192).ends_with("🦀     ".as_bytes()));
        assert_eq!(size(u16::MAX, 0), (400, 4));
    }

    #[test]
    fn ordinary_logs_keep_scrollback_and_split_writes() {
        let mut replay = Replay::new();
        replay.push(b"\x1b[");
        assert_eq!(replay.render(), b"\x1b[");
        replay.push(b"m");
        let log = "a line of readable history\r\n".repeat(12_000);
        replay.push(log.as_bytes());
        replay.push("latest 🐈".as_bytes());
        let output = String::from_utf8(replay.render()).unwrap();
        assert!(output.matches("a line of readable history").count() > 6000);
        assert!(output.ends_with("latest 🐈"));
    }
}
