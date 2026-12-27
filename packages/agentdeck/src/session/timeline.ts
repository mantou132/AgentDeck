import { getStringFromTemplate } from '@mantou/tap-ui/lib/utils';
import { i18n } from 'src/i18n';
import { parseMessageLink } from 'src/lib/links';
import type { Elicitation } from 'src/session/elicitation';
import type {
  ChatMessage,
  SubagentMessage,
  TextMessage,
  ThoughtMessage,
  ToolCallData,
  ToolMessage,
} from 'src/session/types';

export type ProcessGroup = { id: string; items: (ThoughtMessage | ToolMessage)[]; pending: boolean };

type TimelineItem =
  | { type: 'message'; message: TextMessage }
  | { type: 'group'; group: ProcessGroup }
  | { type: 'elicitation'; elicitation: Elicitation }
  | { type: 'subagent'; message: SubagentMessage };

export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'ended';

export const getToolStatus = (tool: ToolCallData, live: boolean) => {
  const status = tool.status || 'pending';
  return !live && (status === 'pending' || status === 'in_progress') ? 'ended' : status;
};

export const getProcessSummary = (group: ProcessGroup): string => {
  const tools = group.items.filter((item) => item.type === 'tool');
  if (!group.pending) {
    return tools.length
      ? getStringFromTemplate(i18n.get('timeline.toolCalls', String(tools.length)))
      : i18n.get('timeline.thought');
  }
  const active = tools.findLast(
    (tool) => !tool.data.status || tool.data.status === 'pending' || tool.data.status === 'in_progress',
  );
  return active ? getToolCommand(active.data) : i18n.get('timeline.thinking');
};

export const getToolCommand = ({ rawInput, title }: ToolCallData) => {
  if (typeof rawInput === 'string' && rawInput.trim()) return rawInput;
  if (rawInput && typeof rawInput === 'object') {
    const input = rawInput as { command?: unknown; cmd?: unknown };
    const command = input.command ?? input.cmd;
    if (typeof command === 'string' && command.trim()) return command;
  }
  return title || i18n.get('timeline.toolCall');
};

export const getToolTitle = ({ rawInput, title }: ToolCallData) => {
  if (rawInput && typeof rawInput === 'object' && 'description' in rawInput) {
    const { description } = rawInput;
    if (typeof description === 'string' && description.trim()) return description;
  }
  return title || i18n.get('timeline.toolCall');
};

export type ToolParsedOutputs = {
  texts: string[];
  raw?: unknown;
};

const toolImages = (data: ToolCallData) => {
  const images = new Set<string>();
  const addImage = (uri: unknown) => {
    if (typeof uri !== 'string') return;
    const link = parseMessageLink(uri);
    if (link?.type !== 'file') return;
    const path = encodeURI(link.path).replaceAll('#', '%23').replaceAll('?', '%3F');
    images.add(`![](<${path}>)`);
  };

  for (const item of data.content || []) {
    if (item.type !== 'content') continue;
    const nested = item.content;
    if (nested && typeof nested === 'object' && 'type' in nested && nested.type === 'image' && 'uri' in nested) {
      addImage(nested.uri);
    }
  }
  const output = data.rawOutput;
  if (
    !images.size &&
    data.title === 'Image generation' &&
    output &&
    typeof output === 'object' &&
    'savedPath' in output
  ) {
    addImage(output.savedPath);
  }
  return [...images];
};

// Keep inspected files and screenshots inside tool details. Only generated artwork belongs in chat.
export const generatedImageMarkdown = (group: ProcessGroup) => {
  const images = group.items.flatMap((item) =>
    item.type === 'tool' && item.data.title === 'Image generation' && item.data.status === 'completed'
      ? toolImages(item.data)
      : [],
  );
  return [...new Set(images)].join('\n\n');
};

export const parseToolOutputs = (data: ToolCallData): ToolParsedOutputs => {
  const texts: string[] = [];
  if (Array.isArray(data.content)) {
    for (const item of data.content) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (record.type === 'text' && typeof record.text === 'string' && record.text.trim()) {
        texts.push(record.text);
      } else if (record.type === 'content' && record.content && typeof record.content === 'object') {
        const nested = record.content as Record<string, unknown>;
        if (nested.type === 'text' && typeof nested.text === 'string' && nested.text.trim()) {
          texts.push(nested.text);
        }
      }
    }
  }

  texts.push(...toolImages(data));

  let raw: unknown;
  if (data.rawOutput !== undefined && data.rawOutput !== null) {
    if (typeof data.rawOutput === 'string') {
      const trimmed = data.rawOutput.trim();
      const alreadyIncluded = texts.some((t) => t.includes(trimmed) || trimmed.includes(t.trim()));
      if (trimmed && !alreadyIncluded && texts.length === 0) {
        texts.push(data.rawOutput);
      }
    } else if (texts.length === 0) {
      raw = data.rawOutput;
    }
  }

  return { texts, raw };
};

/**
 * Questions follow the tool call that asked them, splitting its process group; a question without one follows the
 * message it arrived with. Only pending questions fall back to the end.
 */
export const groupTimelineMessages = (
  messages: ChatMessage[],
  sessionPending: boolean,
  elicitations: Elicitation[] = [],
): TimelineItem[] => {
  const result: TimelineItem[] = [];
  const unplaced = new Set(elicitations);
  // Message id → questions that arrived after it, so the per-message lookup stays constant time.
  const anchored = new Map<string, Elicitation[]>();
  for (const elicitation of unplaced) {
    if (!elicitation.anchorId) continue;
    const list = anchored.get(elicitation.anchorId);
    if (list) list.push(elicitation);
    else anchored.set(elicitation.anchorId, [elicitation]);
  }
  let currentGroup: ProcessGroup | null = null;
  const lastUserIndex = messages.findLastIndex((message) => 'role' in message && message.role === 'user');

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isLast = i === messages.length - 1;

    if ('type' in msg && (msg.type === 'thought' || msg.type === 'tool')) {
      const isMsgPending =
        sessionPending &&
        i > lastUserIndex &&
        ((msg.type === 'thought' && (msg.pending || isLast)) ||
          (msg.type === 'tool' &&
            (!msg.data.status || msg.data.status === 'pending' || msg.data.status === 'in_progress')));

      if (!currentGroup) {
        currentGroup = {
          id: `group-${msg.id}`,
          items: [msg],
          pending: Boolean(isMsgPending),
        };
        result.push({ type: 'group', group: currentGroup });
      } else {
        currentGroup.items.push(msg);
        if (isMsgPending) {
          currentGroup.pending = true;
        }
      }
      if (msg.type === 'tool') {
        for (const elicitation of unplaced) {
          if (elicitation.request.toolCallId !== msg.data.toolCallId) continue;
          unplaced.delete(elicitation);
          result.push({ type: 'elicitation', elicitation });
          currentGroup = null;
        }
      }
    } else if ('type' in msg && msg.type === 'subagent') {
      currentGroup = null;
      result.push({ type: 'subagent', message: msg });
    } else {
      const textMsg = msg as TextMessage;
      if (textMsg.role !== 'agent' || textMsg.text?.trim() || textMsg.attachments?.length) {
        currentGroup = null;
        result.push({ type: 'message', message: textMsg });
      }
    }

    // Some agents ask without tagging the tool call (dsh's legacy ask tool), so the question keeps the place it
    // arrived at instead of following the whole turn to the end.
    for (const elicitation of anchored.get(msg.id) ?? []) {
      // Already placed after its tool call above when the question arrived on that same message.
      if (!unplaced.delete(elicitation)) continue;
      result.push({ type: 'elicitation', elicitation });
      currentGroup = null;
    }
  }

  // While a task is still running, the trailing group remains waiting for follow-up events even if all tools have completed
  const last = result.at(-1);
  if (sessionPending && last?.type === 'group') last.group.pending = true;

  // Full replay can replace message IDs. Don't move old answers into the latest turn.
  for (const elicitation of unplaced) {
    if (!elicitation.response) result.push({ type: 'elicitation', elicitation });
  }

  return result;
};
