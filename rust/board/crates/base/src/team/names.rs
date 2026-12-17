//! A teammate's or squad's plain name when none was typed: its handle in words.

/// Short forms written in capitals when they are a whole word of a handle (the page's list: `web/src/lib/handleName.ts`).
const CAPITALS: &[&str] = &["ai", "api", "pr", "qa", "seo", "ui", "ux"];

/// "fixer-lead" -> "Fixer lead", "qa-lead" -> "QA lead": the first word capitalised, dashes as spaces.
pub fn label_of(name: &str) -> String {
    let word = |(i, w): (usize, &str)| {
        if CAPITALS.contains(&w) {
            return w.to_uppercase();
        }
        let mut c = w.chars();
        match c.next() {
            Some(f) if i == 0 => f.to_uppercase().collect::<String>() + c.as_str(),
            _ => w.to_string(),
        }
    };
    name.split('-').enumerate().map(word).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_forms_are_capitals_only_as_whole_words() {
        for (handle, want) in [
            ("qa", "QA"),
            ("qa-lead", "QA lead"),
            ("ux-critic", "UX critic"),
            ("senior-qa", "Senior QA"),
            ("ui-ai-api-seo-pr", "UI AI API SEO PR"),
            ("quality", "Quality"),
            ("aide", "Aide"),
            ("hiring-manager", "Hiring manager"),
            ("plan-review", "Plan review"),
            ("", ""),
        ] {
            assert_eq!(label_of(handle), want);
        }
    }
}
