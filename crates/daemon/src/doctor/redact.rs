use std::path::Path;

pub(super) struct Redactor {
    home: Option<String>,
}

impl Redactor {
    pub(super) fn from_env() -> Self {
        let home = dirs::home_dir().map(|dir| {
            let s = dir.to_string_lossy().into_owned();
            s.trim_end_matches(['/', '\\']).to_owned()
        });
        Self::new(home)
    }

    pub(super) fn new(home: Option<String>) -> Self {
        let home = home
            .map(|h| h.trim_end_matches(['/', '\\']).to_owned())
            .filter(|h| !h.is_empty());
        Self { home }
    }

    pub(super) fn path(&self, path: &Path) -> String {
        let raw = path.to_string_lossy();
        let cleaned = strip_windows_verbatim(&raw);
        self.text(cleaned)
    }

    pub(super) fn text(&self, input: &str) -> String {
        let mut out = input.to_owned();
        if let Some(home) = &self.home {
            out = replace_home_prefix(&out, home);
            let swapped = if home.contains('\\') {
                home.replace('\\', "/")
            } else {
                home.replace('/', "\\")
            };
            if swapped != *home {
                out = replace_home_prefix(&out, &swapped);
            }
        }
        redact_pairing_tokens(&out)
    }
}

pub(super) fn strip_windows_verbatim(path: &str) -> &str {
    path.strip_prefix(r"\\?\").unwrap_or(path)
}

fn replace_home_prefix(text: &str, home: &str) -> String {
    if home.is_empty() {
        return text.to_owned();
    }
    if !cfg!(windows) {
        return text.replace(home, "~");
    }
    // Case-insensitive replacement for Windows paths.
    let lower_text = text.to_ascii_lowercase();
    let lower_home = home.to_ascii_lowercase();
    let mut result = String::with_capacity(text.len());
    let mut offset = 0;
    while let Some(pos) = lower_text[offset..].find(&lower_home) {
        let abs = offset + pos;
        result.push_str(&text[offset..abs]);
        result.push('~');
        offset = abs + home.len();
    }
    result.push_str(&text[offset..]);
    result
}

fn redact_pairing_tokens(text: &str) -> String {
    const PREFIX: &str = "adk1_";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(idx) = rest.find(PREFIX) {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + PREFIX.len()..];
        let token_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
            .count();
        if token_len >= 8 {
            out.push_str("adk1_<redacted>");
            rest = &after[token_len..];
        } else {
            out.push_str(PREFIX);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}
