//! The parsing half of sessions (`ckanban-board-sessions` has the rest and re-exports these at the same paths): the
//! board's own meaning of text and tool calls (markers, cards, text), settling sub-agent rows, the parse cache and the
//! change feed. Here, in the base crate, because the providers' chat readers use them.

pub mod js;

pub mod cards;
pub mod markers;
pub mod text;

pub mod settle;

pub mod cache;
pub mod chat_cache;
pub mod feed;

/// A JS object: keys in insertion order (`serde_json` with `preserve_order`).
pub type Obj = serde_json::Map<String, serde_json::Value>;
