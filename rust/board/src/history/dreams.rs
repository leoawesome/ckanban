use super::*;
use std::time::SystemTime;

#[derive(Default)]
pub(super) struct Calendar {
    changed: Option<SystemTime>,
    days: HashMap<PathBuf, Arc<Day>>,
    order: BTreeMap<Position, Arc<Value>>,
}

struct Day {
    stamp: (SystemTime, u64),
    rows: Vec<(Position, Arc<Value>)>,
}

fn rows(root: &Path, date: &str, d: &Value) -> io::Result<Vec<(Position, Arc<Value>)>> {
    let nights = list(d, "nights");
    let mut out = vec![];
    let mut owners = HashMap::new();
    let fallback = nights.iter().rposition(|n| n["state"] == "done").unwrap_or(0);
    // Changes live on the day. Only the reviewers' answers associate an id
    // with a particular run, and those files eventually expire.
    if nights.len() > 1 {
        for n in 1..=nights.len() {
            let answers = ckanban_core::datafile::read_json(&root.join(format!("dreaming/nights/{date}-{n}.json")))?.unwrap_or_default();
            for part in list(&answers, "parts") {
                for id in list(part, "agreed").iter().filter_map(Value::as_str) {
                    owners.insert(id.to_owned(), n - 1);
                }
            }
        }
    }
    for (i, night) in nights.iter().enumerate() {
        let Some(at) = utc(s(night, "endedAt")).or_else(|| utc(s(night, "at"))) else { continue };
        let key = format!("dream:{date}/{}/", i + 1);
        if night["state"] == "failed" {
            let error = &night["error"];
            let title = match s(error, "text").trim() {
                _ if error["code"] == "stopped" => crate::dreaming::night::STOPPED_REASON,
                "" => "The reason isn’t known.",
                reason => reason,
            };
            out.push((
                (at.clone(), format!("{key}!")),
                Arc::new(json!({"kinds":["learned"],"board":null,"boardName":null,"who":null,"title":title,
                "text":"","open":{"to":"dreaming","board":null,"date":date},"learned":0,"outcome":"failed"})),
            ));
        }
        for b in list(d, "boards") {
            let titles: Vec<_> = list(b, "changes")
                .iter()
                .filter(|c| c.is_object() && !c["undoneAt"].is_string() && owners.get(s(c, "id")).copied().unwrap_or(fallback) == i)
                .map(|c| s(c, "title"))
                .collect();
            let Some((title, others)) = titles.split_first() else { continue };
            let slug = b["slug"].as_str();
            let text = if others.is_empty() { String::new() } else { format!("And: {}", others.join("; ")) };
            out.push((
                (at.clone(), format!("{key}{}", slug.unwrap_or("*"))),
                Arc::new(json!({"kinds":["learned"],"board":slug,"boardName":slug.map(|_|&b["name"]),"who":null,"title":title,
                "text":text,"open":{"to":"dreaming","board":slug,"date":date},"learned":titles.len(),"outcome":"learned"})),
            ));
        }
    }
    Ok(out)
}
impl History {
    pub(super) fn dreams(&self, page: &mut Page, root: &Path) -> io::Result<()> {
        let files = crate::dreaming::store::Files::new(root);
        // Dreaming writes each day by atomic replacement (including Undo), so
        // only a changed directory needs another walk. Never hold the cache
        // lock while reading the folder, a day or its reviewers' answers.
        let dir = files.dir.join("days");
        let changed = match dir.metadata() {
            Ok(m) => m.modified()?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        let previous = self.days.lock().changed;
        if previous != Some(changed) {
            let mut next = Calendar { changed: Some(changed), ..Default::default() };
            for e in entries(&dir)? {
                let e = e?;
                let name = e.file_name();
                let Some(date) = name.to_str().and_then(|n| n.strip_suffix(".json")).filter(|d| is_date(d)) else { continue };
                let path = e.path();
                let m = e.metadata()?;
                let stamp = (m.modified()?, m.len());
                let cached = self.days.lock().days.get(&path).filter(|d| d.stamp == stamp).cloned();
                let day = if let Some(day) = cached {
                    day
                } else {
                    let Ok(Some(day)) = files.day(date) else {
                        page.missing.insert("learned");
                        next.changed = None;
                        continue;
                    };
                    Arc::new(Day { stamp, rows: rows(root, date, &day)? })
                };
                next.order.extend(day.rows.iter().cloned());
                next.days.insert(path, day);
            }
            let mut cache = self.days.lock();
            if cache.changed == previous {
                *cache = next;
            }
        }
        for (pos, v) in self.days.lock().order.range(..page.before.clone()).rev().take(page.limit + 1) {
            page.add(pos.clone(), Pick::Dream(v.clone()));
        }
        Ok(())
    }
}

#[test]
fn failed_night_shows_the_reason_once() {
    for (error, expected) in [
        (json!({"code":"stopped","text":"The board stopped while the night was running."}), "The board stopped before Dreaming was done."),
        (json!({"code":"limit","text":"Usage limit reached."}), "Usage limit reached."),
        (Value::Null, "The reason isn’t known."),
    ] {
        let day = json!({"nights":[{"at":"2026-10-12T01:00:00.000Z","state":"failed","error":error}]});
        let result = rows(Path::new("."), "2026-10-12", &day).unwrap();
        assert_eq!(result[0].1["title"], expected);
        assert_eq!(result[0].1["text"], "");
    }
}
