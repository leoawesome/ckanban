//! Deleted teammates in the registry. Deleting moves the teammate from `bots` to `gone` and hands its defaults on, in one
//! write of `index.json`; Undo moves it back in one write. What stays in `gone` is its name for old work and who it was:
//! nothing can pick it, and its handle is free. Its folder (instructions) and its face stay too, for Undo.
//!
//! The defaults are a list of `{board, key: "default", was, now}` (`board` null: for all boards) in the deletion's plan;
//! a value is an id, "inherit" (a board that follows the one for all boards) or null (never set).
use super::*;
use serde_json::json;

#[derive(Clone, Serialize, Deserialize, Debug)]
pub(super) struct Gone {
    pub(super) bot: Bot,
    pub(super) at: String,
    /// Where it was in the list, whether it was hidden, and its home board, for Undo.
    place: usize,
    #[serde(default)]
    hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    home: Option<String>,
}

const INHERIT: &str = "inherit";

fn set_on(i: &Index, board: Option<&str>) -> Value {
    match board {
        None => json!(i.routing.core),
        Some(b) => match i.routing.boards.get(b) {
            None => Value::Null,
            Some(None) => json!(INHERIT),
            Some(Some(id)) => json!(id),
        },
    }
}
fn put_on(i: &mut Index, board: Option<&str>, v: &Value) {
    let v = v.as_str().map(str::to_owned);
    match (board, v) {
        (None, v) => i.routing.core = v,
        (Some(b), None) => _ = i.routing.boards.remove(b),
        (Some(b), Some(v)) => _ = i.routing.boards.insert(b.into(), Some(v).filter(|v| v != INHERIT)),
    }
}
fn each(list: &Value) -> impl Iterator<Item = (Option<&str>, &Value)> {
    list.as_array().into_iter().flatten().map(|x| (x["board"].as_str(), x))
}

impl Store {
    /// `change` on the list as it is, again when somebody else saved in between. `f` may run more than once.
    pub(super) fn change_now(&self, f: impl Fn(&mut Index) -> io::Result<()>) -> io::Result<()> {
        let mut last = Ok(());
        for _ in 0..5 {
            let i = self.current()?;
            last = self.change(i.revision, &f);
            if last.is_ok() || self.current()?.revision == i.revision {
                break;
            }
        }
        last
    }

    /// The defaults that name `id`, each with what it becomes when `next` takes them over. `boards`: every board there is.
    pub(crate) fn defaults_of(&self, id: &str, next: Option<&str>, boards: &[String]) -> io::Result<Value> {
        let mut i = self.current()?;
        let g = self.scope(None)?;
        let mut out = Vec::new();
        let now = json!(next);
        if Self::default_id(&i, None, &g, &Scope::default()).as_deref() == Some(id) || i.routing.core.as_deref() == Some(id) {
            out.push(json!({ "board": null, "key": "default", "was": set_on(&i, None), "now": now }));
            put_on(&mut i, None, &now);
        }
        for b in boards {
            if Self::default_id(&i, Some(b), &g, &self.scope(Some(b))?).as_deref() == Some(id) {
                out.push(json!({ "board": b, "key": "default", "was": set_on(&i, Some(b)), "now": now }));
            }
        }
        Ok(Value::Array(out))
    }

    /// The row `delete_bot` keeps of `id`, for the deletion's plan: an older program drops `gone` when it saves the list,
    /// and Undo still works after that.
    pub(crate) fn gone_row(&self, id: &str) -> io::Result<Value> {
        let i = self.current()?;
        let place = i.bots.iter().position(|b| b.id == id).ok_or_else(|| bad("Unknown teammate ID"))?;
        Ok(serde_json::to_value(Gone { bot: i.bots[place].clone(), at: String::new(), place, hidden: i.routing.hidden.contains(id), home: i.routing.homes.get(id).cloned() })?)
    }

    /// Deletes `id` and hands its defaults on. Again after a stop: nothing more.
    pub(crate) fn delete_bot(&self, id: &str, at: &str, defaults: &Value) -> io::Result<()> {
        if self.current()?.gone.iter().any(|g| g.bot.id == id) {
            return Ok(());
        }
        self.change_now(|i| {
            let place = i.bots.iter().position(|b| b.id == id).ok_or_else(|| bad("Unknown teammate ID"))?;
            let bot = i.bots.remove(place);
            for (board, x) in each(defaults) {
                if set_on(i, board) == x["was"] {
                    put_on(i, board, &x["now"]);
                }
            }
            // Left of a board that is gone: a new one of that name starts without it.
            i.routing.boards.retain(|_, v| v.as_deref() != Some(id));
            let hidden = i.routing.hidden.remove(id);
            let home = i.routing.homes.remove(id);
            i.gone.push(Gone { bot, at: at.into(), place, hidden, home });
            Ok(())
        })
    }

    /// Takes `delete_bot` back. Each of `defaults` that reads `held` (the value its deletion left, followed through later
    /// ones) is its own again; one somebody picked since stays. `boards`: every board there is. `row`: `gone_row`, or null.
    pub(crate) fn restore_bot(&self, id: &str, defaults: &Value, held: &[Value], boards: &[String], row: &Value) -> io::Result<()> {
        if self.current()?.bots.iter().any(|b| b.id == id) {
            return Ok(());
        }
        self.change_now(|i| {
            let g = Self::gone_of(i, id, row).ok_or_else(|| bad("Its record is gone"))?;
            if i.bots.iter().any(|b| b.profile.name == g.bot.profile.name) {
                return Err(bad("A new teammate has that name"));
            }
            i.gone.retain(|g| g.bot.id != id);
            i.bots.insert(g.place.min(i.bots.len()), g.bot);
            if g.hidden {
                i.routing.hidden.insert(id.into());
            }
            if let Some(h) = g.home.filter(|h| boards.contains(h)) {
                i.routing.homes.insert(id.into(), h);
            }
            for ((board, x), held) in each(defaults).zip(held) {
                if set_on(i, board) == *held {
                    put_on(i, board, &x["was"]);
                }
            }
            Ok(())
        })
    }

    fn gone_of(i: &Index, id: &str, row: &Value) -> Option<Gone> {
        i.gone.iter().find(|g| g.bot.id == id).cloned().or_else(|| serde_json::from_value::<Gone>(row.clone()).ok().filter(|g| g.bot.id == id))
    }

    /// Whether another teammate has the handle of the deleted `id` now.
    pub(crate) fn handle_taken(&self, id: &str, row: &Value) -> io::Result<bool> {
        let i = self.current()?;
        Ok(!i.bots.iter().any(|b| b.id == id) && Self::gone_of(&i, id, row).is_some_and(|g| i.bots.iter().any(|b| b.profile.name == g.bot.profile.name)))
    }
}
