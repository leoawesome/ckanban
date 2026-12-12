//! Claude's list prices: the API-equivalent cost of one assistant message from its `usage` block (Bun's
//! `src/usage/ticket-usage.ts`). Used for the live cost of runs, quick chats, huddle helpers and the plan meter.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::sessions::js;


struct Price {
    input: f64,
    output: f64,
    cache_read: f64,
}

const OPUS_5_5: Price = Price { input: 4.0, output: 20.0, cache_read: 0.2 };

static PRICES: LazyLock<Vec<(Regex, Price)>> = LazyLock::new(|| {
    let p = |i, o, c| Price { input: i, output: o, cache_read: c };
    vec![
        (Regex::new(r"(fable|mythos)-5-1").unwrap(), p(10.0, 50.0, 0.25)),
        (Regex::new(r"fable|mythos").unwrap(), p(10.0, 50.0, 1.0)),
        (Regex::new(r"opus-5-5|^opus$").unwrap(), OPUS_5_5),
        (Regex::new(r"opus-(5|4-[5-9])").unwrap(), p(5.0, 25.0, 0.5)),
        (Regex::new(r"opus").unwrap(), p(15.0, 75.0, 1.5)),
        (Regex::new(r"sonnet-5").unwrap(), p(2.0, 10.0, 0.2)),
        (Regex::new(r"sonnet").unwrap(), p(3.0, 15.0, 0.3)),
        (Regex::new(r"haiku-4").unwrap(), p(1.0, 5.0, 0.1)),
        (Regex::new(r"haiku").unwrap(), p(0.8, 4.0, 0.08)),
    ]
});
static MODEL_TAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[.*\]$").unwrap());

fn price_for(model: &str) -> &'static Price {
    let lower = model.to_lowercase();
    let m = MODEL_TAIL.replace(&lower, "");
    PRICES.iter().find(|(re, _)| re.is_match(&m)).map_or(&OPUS_5_5, |(_, p)| p)
}

fn pos(v: Option<&Value>) -> f64 {
    js::finite(v).filter(|x| *x > 0.0).unwrap_or(0.0)
}

/// API-equivalent cost of one assistant message from its `usage` block.
pub fn message_cost(model: &str, usage: &Value) -> f64 {
    if !matches!(usage, Value::Object(_) | Value::Array(_)) {
        return 0.0;
    }
    let p = price_for(model);
    let created = pos(usage.get("cache_creation_input_tokens"));
    let split = usage.get("cache_creation").filter(|v| js::truthy(Some(v)));
    let w5m = split.map_or(0.0, |s| pos(s.get("ephemeral_5m_input_tokens")));
    let w1h = split.map_or(created, |s| pos(s.get("ephemeral_1h_input_tokens")));
    let dollars = pos(usage.get("input_tokens")) * p.input
        + pos(usage.get("output_tokens")) * p.output
        + pos(usage.get("cache_read_input_tokens")) * p.cache_read
        + w5m * p.input * 1.25
        + w1h * p.input * 2.0;
    (dollars / 1e6) * if usage.get("speed").and_then(Value::as_str) == Some("fast") { 2.0 } else { 1.0 }
}

