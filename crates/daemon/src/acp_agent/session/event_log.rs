use crate::acp_agent::{AgentEvent, SequencedEvent};

/// Ordered per-session event log. Adjacent text chunks with the same kind and
/// matching `child_session_id` and `messageId` are merged in place so long
/// streaming sessions keep one JSON value per message run instead of one per
/// token, while recording UTF-8 byte end offsets so `since_seq` slicing stays
/// exact even mid-stream.
#[derive(Default)]
pub(super) struct EventLog {
    pub(super) entries: Vec<StoredEvent>,
    next_seq: u64,
}

impl EventLog {
    pub(super) fn next_seq(&self) -> u64 {
        self.next_seq
    }

    pub(super) fn push(&mut self, event: AgentEvent) {
        self.next_seq += 1;
        self.append(SequencedEvent {
            seq: self.next_seq,
            event,
        });
    }

    pub(super) fn push_with(&mut self, event: AgentEvent, on_event: impl FnOnce(&SequencedEvent)) {
        self.next_seq += 1;
        let sequenced = SequencedEvent {
            seq: self.next_seq,
            event,
        };
        on_event(&sequenced);
        self.append(sequenced);
    }

    fn append(&mut self, sequenced: SequencedEvent) {
        if let Some(last) = self.entries.last_mut()
            && last.try_merge(&sequenced)
        {
            return;
        }
        self.entries.push(StoredEvent::new(sequenced));
    }

    pub(super) fn all(&self) -> Vec<SequencedEvent> {
        self.entries
            .iter()
            .map(|entry| entry.event.clone())
            .collect()
    }

    pub(super) fn since(&self, since_seq: u64) -> Vec<SequencedEvent> {
        let start = self.entries.partition_point(|e| e.event.seq <= since_seq);
        self.entries[start..]
            .iter()
            .enumerate()
            .map(|(i, entry)| {
                if i == 0 {
                    entry.slice_after(since_seq)
                } else {
                    entry.event.clone()
                }
            })
            .collect()
    }
}

pub(super) struct StoredEvent {
    first_seq: u64,
    event: SequencedEvent,
    /// Populated once merged (`event.seq > first_seq`): `byte_ends[i]` is the
    /// UTF-8 byte end in `content.text` immediately after `seq = first_seq +
    /// i`.
    byte_ends: Vec<usize>,
}

impl StoredEvent {
    fn new(event: SequencedEvent) -> Self {
        Self {
            first_seq: event.seq,
            event,
            byte_ends: Vec::new(),
        }
    }

    fn try_merge(&mut self, next: &SequencedEvent) -> bool {
        if next.seq != self.event.seq + 1 {
            return false;
        }
        let Some((prev_len, new_len)) = try_merge_text_chunk(&mut self.event, next) else {
            return false;
        };
        if self.byte_ends.is_empty() {
            self.byte_ends.push(prev_len);
        }
        self.byte_ends.push(new_len);
        true
    }

    fn slice_after(&self, since_seq: u64) -> SequencedEvent {
        if since_seq < self.first_seq {
            return self.event.clone();
        }
        let mut sliced = self.event.clone();
        let index = (since_seq - self.first_seq) as usize;
        if let Some(&byte_start) = self.byte_ends.get(index)
            && let AgentEvent::SessionUpdate { update, .. } = &mut sliced.event
            && let Some(serde_json::Value::String(text)) = update
                .get_mut("content")
                .and_then(serde_json::Value::as_object_mut)
                .and_then(|content| content.get_mut("text"))
        {
            text.drain(..byte_start);
        }
        sliced
    }
}

fn try_merge_text_chunk(
    prev: &mut SequencedEvent,
    next: &SequencedEvent,
) -> Option<(usize, usize)> {
    let (
        AgentEvent::SessionUpdate {
            update: prev_update,
            child_session_id: prev_child,
        },
        AgentEvent::SessionUpdate {
            update: next_update,
            child_session_id: next_child,
        },
    ) = (&mut prev.event, &next.event)
    else {
        return None;
    };
    if prev_child != next_child {
        return None;
    }
    let kind = prev_update
        .get("sessionUpdate")
        .and_then(serde_json::Value::as_str);
    if !matches!(kind, Some("agent_message_chunk" | "agent_thought_chunk"))
        || next_update
            .get("sessionUpdate")
            .and_then(serde_json::Value::as_str)
            != kind
    {
        return None;
    }
    if prev_update.get("messageId") != next_update.get("messageId") {
        return None;
    }
    let next_text = match next_update
        .get("content")
        .and_then(serde_json::Value::as_object)
    {
        Some(content)
            if content.get("type").and_then(serde_json::Value::as_str) == Some("text") =>
        {
            content.get("text").and_then(serde_json::Value::as_str)?
        }
        _ => return None,
    };
    let prev_content = prev_update
        .get_mut("content")
        .and_then(serde_json::Value::as_object_mut)?;
    if prev_content.get("type").and_then(serde_json::Value::as_str) != Some("text") {
        return None;
    }
    let serde_json::Value::String(prev_text) = prev_content.get_mut("text")? else {
        return None;
    };
    let prev_len = prev_text.len();
    prev_text.push_str(next_text);
    let new_len = prev_text.len();
    prev.seq = next.seq;
    Some((prev_len, new_len))
}
