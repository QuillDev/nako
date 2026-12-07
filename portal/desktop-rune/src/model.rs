use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Me {
    pub signed_in: bool,
    pub has_passkeys: bool,
    pub connected: bool,
    pub origin: Option<String>,
    pub name: Option<String>,
    pub environments: Option<bool>,
    pub machine_load: Option<bool>,
    pub backend: Option<Backends>,
    pub prs: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Backends {
    pub active: String,
    pub backends: Vec<BackendInfo>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct BackendInfo {
    pub id: String,
    pub connected: bool,
    pub version: Option<String>,
    pub build: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct AgentBuild {
    pub version: String,
    pub build: String,
    pub queued: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ChatGroup {
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub goal: Option<String>,
    #[serde(default)]
    pub lead_session: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SessionRow {
    pub id: String,
    pub title: String,
    pub started_at: f64,
    pub pinned: Option<bool>,
    pub notifications: Option<bool>,
    pub unread: Option<bool>,
    pub status: Option<String>,
    pub group_status: Option<String>,
    pub finished: Option<bool>,
    pub group: Option<ChatGroup>,
}

impl SessionRow {
    pub fn is_pinned(&self) -> bool {
        self.pinned.unwrap_or(false)
    }

    pub fn is_notifications(&self) -> bool {
        self.notifications.unwrap_or(false)
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct CommandItem {
    pub name: String,
    pub description: String,
    pub skill: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Sender {
    pub session: String,
    pub title: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Origin {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "role")]
pub enum HistoryMessage {
    #[serde(rename = "user")]
    User {
        #[serde(default)]
        text: String,
        #[serde(default)]
        row_id: Option<Value>,
        #[serde(default)]
        timestamp: Option<f64>,
        #[serde(default)]
        images: Option<Vec<String>>,
        #[serde(default)]
        steered: Option<bool>,
        #[serde(default)]
        sender: Option<Sender>,
        #[serde(default)]
        origin: Option<Origin>,
    },
    #[serde(rename = "assistant")]
    Assistant {
        #[serde(default)]
        text: String,
        #[serde(default)]
        timestamp: Option<f64>,
        #[serde(default)]
        reasoning: Option<String>,
        #[serde(default)]
        label: Option<String>,
        #[serde(default)]
        row_id: Option<Value>,
    },
    #[serde(rename = "tool")]
    Tool {
        #[serde(default)]
        name: String,
        #[serde(default)]
        context: Option<String>,
        #[serde(default)]
        tool_call_id: Option<String>,
    },
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct PortalRequest {
    pub id: String,
    pub method: String,
    pub answerable: bool,
    pub params: RequestParams,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct RequestParams {
    pub description: Option<String>,
    pub command: Option<String>,
    pub choices: Option<Vec<String>>,
    pub questions: Option<Vec<ClarifyQuestion>>,
    pub name: Option<String>,
    pub note: Option<String>,
    pub replace: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ClarifyQuestion {
    pub qid: String,
    pub question: String,
    pub choices: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct QueuedMessage {
    pub id: String,
    pub text: String,
    pub timestamp: f64,
    pub images: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct LiveMessage {
    pub id: String,
    pub text: String,
    pub after: Option<usize>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct LiveTool {
    pub id: String,
    pub name: String,
    pub context: String,
    pub state: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Live {
    pub messages: Vec<LiveMessage>,
    pub tools: Vec<LiveTool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct OpenSession {
    pub session: String,
    pub source: Option<String>,
    pub title: String,
    pub messages: Vec<HistoryMessage>,
    pub start: i64,
    pub cursor: Option<i64>,
    pub next: Option<i64>,
    pub running: bool,
    pub status: Option<String>,
    pub requests: Vec<PortalRequest>,
    pub live: Option<Live>,
    pub queued: Option<Vec<QueuedMessage>>,
    pub moved_to: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ModelProvider {
    pub provider: String,
    pub label: String,
    pub models: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ModelChoice {
    pub provider: String,
    pub model: String,
    #[serde(rename = "presetId")]
    pub preset_id: Option<String>,
    pub providers: Option<Vec<ModelProvider>>,
    pub effort: Option<String>,
    pub speed: Option<String>,
    pub efforts: Option<Vec<String>>,
    pub speeds: Option<Vec<String>>,
    pub overridden: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ModelSelection {
    #[serde(rename = "presetId", skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SearchHit {
    pub id: String,
    pub title: String,
    pub snippet: String,
    pub archived: bool,
    pub at: f64,
}

#[derive(Clone, Debug)]
pub struct CommandNote {
    pub key: String,
    pub at: usize,
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct ToolStep {
    pub key: String,
    pub name: String,
    pub context: String,
    pub state: String,
}

#[derive(Clone, Debug)]
pub enum TranscriptBlock {
    Day {
        key: String,
        label: String,
    },
    User {
        key: String,
        row_id: Option<i64>,
        text: String,
        at: Option<f64>,
        images: Vec<String>,
        steered: bool,
    },
    Assistant {
        key: String,
        row_id: Option<i64>,
        text: String,
        files: Vec<String>,
        at: Option<f64>,
        reasoning: Option<String>,
        label: Option<String>,
        sender_title: Option<String>,
    },
    Tools {
        key: String,
        steps: Vec<ToolStep>,
    },
    System {
        key: String,
        first_line: String,
        rest: String,
        at: Option<f64>,
    },
    Handoff {
        key: String,
        note: String,
    },
    Note {
        key: String,
        text: String,
    },
}

pub fn row_id_i64(v: &Option<Value>) -> Option<i64> {
    v.as_ref().and_then(|val| val.as_i64())
}

pub fn format_time(unix_secs: f64) -> String {
    let secs = unix_secs as i64;
    chrono::DateTime::from_timestamp(secs, 0)
        .map(|dt| {
            dt.with_timezone(&chrono::Local)
                .format("%-I:%M %p")
                .to_string()
        })
        .unwrap_or_default()
}

pub fn format_day(unix_secs: f64) -> String {
    let secs = unix_secs as i64;
    let Some(dt) = chrono::DateTime::from_timestamp(secs, 0) else {
        return String::new();
    };
    let local = dt.with_timezone(&chrono::Local).date_naive();
    let today = chrono::Local::now().date_naive();
    if local == today {
        "Today".to_owned()
    } else if local + chrono::Duration::days(1) == today {
        "Yesterday".to_owned()
    } else {
        local.format("%b %-d, %Y").to_string()
    }
}

fn day_bucket(unix_secs: f64) -> Option<i32> {
    chrono::DateTime::from_timestamp(unix_secs as i64, 0).map(|dt| {
        let d = dt.with_timezone(&chrono::Local).date_naive();
        d.num_days_from_ce()
    })
}

use chrono::Datelike;

pub fn is_image_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// Extracts `MEDIA:` file paths from an assistant reply while respecting fenced code blocks.
pub fn split_reply_media(text: &str) -> (String, Vec<String>) {
    let mut out_lines = Vec::new();
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let mut in_fence = false;

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            out_lines.push(line.to_owned());
            continue;
        }
        if !in_fence {
            if let Some(rest) = trimmed
                .strip_prefix("MEDIA:")
                .or_else(|| trimmed.strip_prefix("media:"))
            {
                let path = rest
                    .trim()
                    .trim_matches(|c| c == '`' || c == '"' || c == '\'')
                    .to_owned();
                if !path.is_empty() && seen.insert(path.clone()) {
                    files.push(path);
                }
                continue;
            }
            if trimmed.starts_with("<signoff>") && trimmed.ends_with("</signoff>") {
                continue;
            }
        }
        out_lines.push(line.to_owned());
    }

    let body = out_lines.join("\n").trim().to_owned();
    (body, files)
}

/// Extracts inline `[Image attached at: ...]` hints and `@image:` lines from user turns.
pub fn split_user_media(text: &str) -> (String, Vec<String>) {
    let mut out_lines = Vec::new();
    let mut images = Vec::new();
    let mut seen = HashSet::new();

    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("[Image attached at:")
            && let Some(path) = rest.strip_suffix(']')
        {
            let p = path.trim().to_owned();
            if is_image_path(&p) && seen.insert(p.clone()) {
                images.push(p);
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("@image:") {
            let p = rest
                .trim()
                .trim_matches(|c| c == '`' || c == '"' || c == '\'')
                .to_owned();
            if is_image_path(&p) && seen.insert(p.clone()) {
                images.push(p);
            }
            continue;
        }
        if trimmed == "[image]" || trimmed == "[screenshot]" {
            continue;
        }
        out_lines.push(line.to_owned());
    }

    (out_lines.join("\n").trim().to_owned(), images)
}

fn one_line(s: Option<&str>) -> String {
    let raw = s.unwrap_or("").trim();
    raw.lines().next().unwrap_or("").trim().to_owned()
}

/// Groups raw session history messages into renderable transcript blocks (matching Portal web).
pub fn build_transcript_blocks(
    messages: &[HistoryMessage],
    notes: &[CommandNote],
) -> Vec<TranscriptBlock> {
    let mut out = Vec::new();
    let mut steps: Vec<ToolStep> = Vec::new();
    let mut current_day: Option<i32> = None;

    let flush_tools = |out: &mut Vec<TranscriptBlock>, steps: &mut Vec<ToolStep>| {
        if !steps.is_empty() {
            out.push(TranscriptBlock::Tools {
                key: format!("tools-{}", out.len()),
                steps: std::mem::take(steps),
            });
        }
    };

    let push_notes =
        |out: &mut Vec<TranscriptBlock>, steps: &mut Vec<ToolStep>, idx: usize, total: usize| {
            for note in notes {
                let matches = if idx < total {
                    note.at == idx
                } else {
                    note.at >= idx
                };
                if matches {
                    flush_tools(out, steps);
                    out.push(TranscriptBlock::Note {
                        key: note.key.clone(),
                        text: note.text.clone(),
                    });
                }
            }
        };

    for (idx, msg) in messages.iter().enumerate() {
        push_notes(&mut out, &mut steps, idx, messages.len());
        match msg {
            HistoryMessage::Tool {
                name,
                context,
                tool_call_id,
                ..
            } => {
                steps.push(ToolStep {
                    key: tool_call_id
                        .clone()
                        .unwrap_or_else(|| format!("tool-{idx}")),
                    name: if name.is_empty() {
                        "tool".to_owned()
                    } else {
                        name.clone()
                    },
                    context: one_line(context.as_deref()),
                    state: "done".to_owned(),
                });
            }
            HistoryMessage::Assistant {
                text,
                timestamp,
                reasoning,
                label,
                row_id,
                ..
            } => {
                if text.trim().is_empty() && reasoning.as_deref().unwrap_or("").trim().is_empty() {
                    continue;
                }
                flush_tools(&mut out, &mut steps);
                let key = row_id_i64(row_id)
                    .map(|r| format!("a-{r}"))
                    .unwrap_or_else(|| format!("a-{idx}"));
                if let Some(at) = *timestamp
                    && day_bucket(at) != current_day
                {
                    current_day = day_bucket(at);
                    out.push(TranscriptBlock::Day {
                        key: format!("day-{key}"),
                        label: format_day(at),
                    });
                }
                let (body, files) = split_reply_media(text);
                out.push(TranscriptBlock::Assistant {
                    key,
                    row_id: row_id_i64(row_id),
                    text: body,
                    files,
                    at: *timestamp,
                    reasoning: reasoning.clone().filter(|r| !r.trim().is_empty()),
                    label: label.clone(),
                    sender_title: None,
                });
            }
            HistoryMessage::User {
                text,
                row_id,
                timestamp,
                images,
                steered,
                sender,
                origin,
            } => {
                flush_tools(&mut out, &mut steps);
                let key = row_id_i64(row_id)
                    .map(|r| format!("u-{r}"))
                    .unwrap_or_else(|| format!("u-{idx}"));
                if let Some(at) = *timestamp
                    && day_bucket(at) != current_day
                {
                    current_day = day_bucket(at);
                    out.push(TranscriptBlock::Day {
                        key: format!("day-{key}"),
                        label: format_day(at),
                    });
                }
                let origin_kind = origin.as_ref().map(|o| o.kind.as_str()).unwrap_or("");
                if origin_kind == "handoff" {
                    out.push(TranscriptBlock::Handoff {
                        key,
                        note: text.clone(),
                    });
                    continue;
                }
                if origin_kind == "process" || origin_kind == "agent" {
                    let clean = text.trim().trim_start_matches('[').trim_end_matches(']');
                    let mut lines = clean.lines();
                    let first_line = lines.next().unwrap_or("").to_owned();
                    let rest = lines.collect::<Vec<_>>().join("\n");
                    out.push(TranscriptBlock::System {
                        key,
                        first_line,
                        rest,
                        at: *timestamp,
                    });
                    continue;
                }
                if origin_kind == "cron" && sender.is_none() {
                    let (body, files) = split_reply_media(text);
                    out.push(TranscriptBlock::Assistant {
                        key,
                        row_id: row_id_i64(row_id),
                        text: body,
                        files,
                        at: *timestamp,
                        reasoning: None,
                        label: origin
                            .as_ref()
                            .and_then(|o| o.id.clone())
                            .or_else(|| Some("cron".to_owned())),
                        sender_title: None,
                    });
                    continue;
                }
                if let Some(sender) = sender {
                    let (body, files) = split_reply_media(text);
                    out.push(TranscriptBlock::Assistant {
                        key,
                        row_id: row_id_i64(row_id),
                        text: body,
                        files,
                        at: *timestamp,
                        reasoning: None,
                        label: None,
                        sender_title: Some(sender.title.clone()),
                    });
                    continue;
                }
                let (clean_text, parsed_images) = split_user_media(text);
                let mut all_images = images.clone().unwrap_or_default();
                for img in parsed_images {
                    if !all_images.contains(&img) {
                        all_images.push(img);
                    }
                }
                out.push(TranscriptBlock::User {
                    key,
                    row_id: row_id_i64(row_id),
                    text: clean_text,
                    at: *timestamp,
                    images: all_images,
                    steered: steered.unwrap_or(false),
                });
            }
        }
    }
    push_notes(&mut out, &mut steps, messages.len(), messages.len());
    flush_tools(&mut out, &mut steps);
    out
}

pub struct SidebarSections<'a> {
    pub inbox: Option<&'a SessionRow>,
    pub pinned: Vec<&'a SessionRow>,
    pub groups: Vec<(ChatGroup, Vec<&'a SessionRow>)>,
    pub ungrouped: Vec<&'a SessionRow>,
}

pub fn partition_sidebar<'a>(sessions: &'a [SessionRow], filter: &str) -> SidebarSections<'a> {
    let q = filter.trim().to_ascii_lowercase();
    let matches = |row: &SessionRow| {
        q.is_empty()
            || row.title.to_ascii_lowercase().contains(&q)
            || row
                .group
                .as_ref()
                .is_some_and(|g| g.name.to_ascii_lowercase().contains(&q))
    };

    let inbox = sessions.iter().find(|s| s.is_notifications() && matches(s));
    let mut pinned = Vec::new();
    let mut group_order: Vec<String> = Vec::new();
    let mut group_meta: BTreeMap<String, ChatGroup> = BTreeMap::new();
    let mut group_rows: BTreeMap<String, Vec<&SessionRow>> = BTreeMap::new();
    let mut ungrouped = Vec::new();

    for row in sessions
        .iter()
        .filter(|s| !s.is_notifications() && matches(s))
    {
        if row.is_pinned() && row.group.is_none() {
            pinned.push(row);
        } else if let Some(group) = &row.group {
            if !group_meta.contains_key(&group.id) {
                group_order.push(group.id.clone());
                group_meta.insert(group.id.clone(), group.clone());
            }
            group_rows.entry(group.id.clone()).or_default().push(row);
        } else {
            ungrouped.push(row);
        }
    }

    let groups = group_order
        .into_iter()
        .filter_map(|id| {
            let meta = group_meta.remove(&id)?;
            let rows = group_rows.remove(&id).unwrap_or_default();
            Some((meta, rows))
        })
        .collect();

    SidebarSections {
        inbox,
        pinned,
        groups,
        ungrouped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_media_and_signoff_out_of_replies() {
        let raw =
            "here is the chart\n\nMEDIA:/tmp/chart.png\n\n<signoff>checked the chart</signoff>";
        let (body, files) = split_reply_media(raw);
        assert_eq!(body, "here is the chart");
        assert_eq!(files, vec!["/tmp/chart.png"]);
    }

    #[test]
    fn groups_consecutive_tool_calls() {
        let msgs = vec![
            HistoryMessage::User {
                text: "check tests".into(),
                row_id: Some(Value::from(1)),
                timestamp: Some(1_700_000_000.0),
                images: None,
                steered: None,
                sender: None,
                origin: None,
            },
            HistoryMessage::Tool {
                name: "run_command".into(),
                context: Some("cargo test".into()),
                tool_call_id: Some("t1".into()),
            },
            HistoryMessage::Tool {
                name: "read_file".into(),
                context: Some("src/main.rs".into()),
                tool_call_id: Some("t2".into()),
            },
            HistoryMessage::Assistant {
                text: "all green".into(),
                timestamp: Some(1_700_000_010.0),
                reasoning: Some("checked output".into()),
                label: None,
                row_id: Some(Value::from(4)),
            },
        ];

        let blocks = build_transcript_blocks(&msgs, &[]);
        assert_eq!(blocks.len(), 4);
        assert!(matches!(blocks[0], TranscriptBlock::Day { .. }));
        assert!(matches!(blocks[1], TranscriptBlock::User { .. }));
        match &blocks[2] {
            TranscriptBlock::Tools { steps, .. } => assert_eq!(steps.len(), 2),
            other => panic!("expected tools block, got {other:?}"),
        }
        assert!(matches!(blocks[3], TranscriptBlock::Assistant { .. }));
    }
}
