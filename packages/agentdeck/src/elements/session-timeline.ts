import { addListener } from '@mantou/gem';
import type { Emitter } from '@mantou/gem/lib/decorators';
import { repeat } from '@mantou/gem/lib/element';
import type { GenActionDetail, GenChangeDetail, GenSurfaceElement } from '@mantou/gem-genui';
import type { CalloutItem } from '@mantou/tap-ui/elements/callout';
import { Sheet } from '@mantou/tap-ui/elements/sheet';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { activeEffect } from '@mantou/tap-ui/lib/decorators';
import { closestElement } from '@mantou/tap-ui/lib/element';
import { blockContainer } from '@mantou/tap-ui/lib/styles';
import type { ElicitationResponse } from 'src/agent/api';
import { extractMessageAttachments } from 'src/attachment/message';
import type { Attachment } from 'src/attachment/types';
import { DeckStreamMarkdownElement } from 'src/elements/stream-markdown';
import { i18n } from 'src/i18n';
import { hapticImpact } from 'src/lib/haptics';
import { clearSelectionMenuItems, setSelectionMenuItems } from 'src/lib/selection-menu';
import { openMessageLink } from 'src/navigation';
import type { Elicitation } from 'src/session/elicitation';
import {
  generatedImageMarkdown,
  getProcessSummary,
  getToolStatus,
  groupTimelineMessages,
  type ProcessGroup,
} from 'src/session/timeline';
import type { ChatMessage, TextMessage } from 'src/session/types';
import { stripVoiceChatMarker } from 'src/session/voice-chat';
import { isSplitView } from 'src/state/layout';
import { answerElicitation } from 'src/state/user-input';
import { getCachedWidgetState, loadSessionWidgetStates, saveWidgetState } from 'src/state/widget-state';
import { icons } from 'src/styles/icons';

/** Fork up to the agent message `messageId`, then edit and resend the user message that followed it. */
export type ForkRequest = { messageId: string; text: string; attachments: Attachment[] };

@customElement('deck-session-timeline')
@adoptedStyle(blockContainer)
export class DeckSessionTimelineElement extends GemElement {
  @property sessionKey = '';
  /** The root session of a subagent's timeline; its subagents (nested ones too) are kept there. */
  @property rootSessionKey = '';
  @property cwd = '';
  @property messages: ChatMessage[] = [];
  @property elicitations: Elicitation[] = [];
  @boolattribute pending: boolean;
  /** Shown while pending instead of "Thinking…", e.g. while the host installs the agent. */
  @attribute status: string;
  /** The agent can fork at a given message. */
  @boolattribute forkable: boolean;
  /** Enables the native text-selection "Send to" menu for reply text. */
  @boolattribute sendable: boolean;
  @emitter preview: Emitter<Attachment>;
  /** Selected reply text to send to a session the user picks. */
  @emitter sendTo: Emitter<string>;
  @emitter fork: Emitter<ForkRequest>;
  @emitter widgetSend: Emitter<string>;

  /** User message id → the latest agent message before it, where a fork keeps the history up to. */
  @memo((i) => [i.messages, i.forkable])
  get #forkPoints() {
    const points = new Map<string, string>();
    if (!this.forkable) return points;
    let messageId = '';
    for (const message of this.messages) {
      if (!('role' in message)) continue;
      if (message.role === 'agent' && message.messageId) messageId = message.messageId;
      if (message.role === 'user' && messageId) points.set(message.id, messageId);
    }
    return points;
  }

  // User messages are not selectable: long press opens their callout menu instead.
  #renderMarkdown = (text: string, streamKey = '', streaming = false, user = false) => html`
    <deck-stream-markdown
      class=${user ? '' : 'select-text'}
      .text=${text}
      .streamKey=${streamKey}
      ?streaming=${streaming}
      ?user=${user}
      cwd=${this.cwd}
      @click=${(event: MouseEvent) => openMessageLink(event, this.cwd)}
    ></deck-stream-markdown>
  `;

  #copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      Toast.open('success', i18n.get('global.copied'));
    } catch {
      Toast.open('error', i18n.get('global.copyFailed'));
    }
  };

  #openProcessSheet = (group: ProcessGroup) => {
    Sheet.open({
      maskClosable: true,
      hasStack: true,
      // Pulling up scales only the Stack beside the split view sidebar; fit the content instead
      snap: !isSplitView(),
      body: html`
        <deck-process-detail
          .sessionId=${this.sessionKey}
          .groupId=${group.id}
        ></deck-process-detail>
      `,
    });
  };

  #renderProcessGroup = (group: ProcessGroup) => {
    const summary = getProcessSummary(group);
    const images = generatedImageMarkdown(group);
    const hasTools = group.items.some((item) => item.type === 'tool');
    const hasFailed = group.items.some(
      (item) => item.type === 'tool' && getToolStatus(item.data, group.pending) === 'failed',
    );
    const icon = group.pending ? icons.loading : hasFailed ? icons.error : hasTools ? icons.terminal : icons.sparkles;

    return html`
      <div class="mb-2 flex min-w-0 items-center">
        <button
          type="button"
          class="-mx-2 inline-flex min-h-10 max-w-[calc(100%+1rem)] min-w-0 cursor-pointer items-center gap-2 rounded-xl border-0 bg-transparent px-2 py-1.5 text-left text-sm text-describe outline-none transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-focus active:bg-bg-hover"
          title=${summary}
          @click=${() => this.#openProcessSheet(group)}
        >
          <tap-use
            class=${classMap({
              'size-4 shrink-0': true,
              'text-primary-strong': group.pending,
              'text-negative': !group.pending && hasFailed,
            })}
            .element=${icon}
          ></tap-use>
          <span class="min-w-0 truncate">${summary}</span>
          <tap-use class="size-3.5 shrink-0 text-disabled" .element=${icons.right}></tap-use>
        </button>
      </div>
      ${images ? html`<div class="mb-4 min-w-0">${this.#renderMarkdown(images, `${this.sessionKey}:${group.id}:images`)}</div>` : null}
    `;
  };

  #resolveSurface = (event: Event, messageId: string) => {
    const surface = event
      .composedPath()
      .find(
        (node): node is GenSurfaceElement => node instanceof Element && node.tagName.toLowerCase() === 'gen-surface',
      );
    if (!surface) return undefined;
    const root = surface.getRootNode();
    const surfaces =
      root instanceof ShadowRoot || root instanceof Document ? [...root.querySelectorAll('gen-surface')] : [];
    const index = Math.max(0, surfaces.indexOf(surface));
    return { surface, widgetKey: `${messageId}:${index}` };
  };

  #onGenReady = (event: Event, messageId: string) => {
    if (!this.sessionKey) return;
    const resolved = this.#resolveSurface(event, messageId);
    if (!resolved) return;
    const { surface, widgetKey } = resolved;
    const cached = getCachedWidgetState(this.sessionKey, widgetKey);
    if (cached) {
      if (Object.keys(cached).length) surface.hydrate(cached);
      return;
    }
    const sessionKey = this.sessionKey;
    loadSessionWidgetStates(sessionKey)
      .then((widgets) => {
        if (this.sessionKey !== sessionKey || !surface.isConnected) return;
        const saved = widgets[widgetKey];
        if (saved && Object.keys(saved).length) surface.hydrate(saved);
      })
      .catch(console.error);
  };

  #onGenChange = (event: CustomEvent<GenChangeDetail>, messageId: string) => {
    if (!this.sessionKey) return;
    const resolved = this.#resolveSurface(event, messageId);
    if (!resolved || !event.detail?.state) return;
    saveWidgetState(this.sessionKey, resolved.widgetKey, event.detail.state);
  };

  // A widget's choices answer the reply it sits in; once the user has sent another message, they are out of context.
  #onGenAction = (event: CustomEvent<GenActionDetail>, messageId: string) => {
    const { type, payload } = event.detail || {};
    if (type === 'copy') {
      event.stopPropagation();
      const value = String(payload ?? '').trim();
      if (!value || navigator.userActivation?.isActive === false) return;
      this.#copy(value);
      return;
    }
    if (type !== 'send') return;
    event.stopPropagation();
    const value = String(payload ?? '').trim();
    if (!value || navigator.userActivation?.isActive === false) return;
    const lastUserIndex = this.messages.findLastIndex((message) => 'role' in message && message.role === 'user');
    if (lastUserIndex >= this.messages.findIndex(({ id }) => id === messageId)) {
      Toast.open('warning', i18n.get('widget.stale'));
      return;
    }
    this.widgetSend(value);
  };

  #renderTextMessage = (message: TextMessage) => {
    const { attachments: linked, markdown } = extractMessageAttachments(
      message.role === 'user' ? stripVoiceChatMarker(message.text) : message.text,
      i18n.get('attachment.imageDefaultName'),
    );
    const attachments = [...(message.attachments ?? []), ...linked];

    if (message.role === 'user') {
      const forkPoint = this.#forkPoints.get(message.id);
      const menu: CalloutItem[] = [];
      if (markdown.trim()) menu.push({ label: i18n.get('global.copy'), handle: () => this.#copy(markdown) });
      if (forkPoint) {
        menu.push({
          label: i18n.get('timeline.fork'),
          handle: () => this.fork({ messageId: forkPoint, text: markdown, attachments }),
        });
      }
      return html`
        <div class="mt-8 mb-4 flex justify-end first:mt-0">
          <tap-callout
            class="max-w-[min(86%,560px)]"
            @show=${() => hapticImpact('medium')}
            .menu=${menu}
          >
            <div class="flex flex-col items-end">
              <span v-if=${!!message.sessionMessageId} class="mb-1 text-xs text-describe">
                ${i18n.get('subagent.fromParent')}
              </span>
              <div v-if=${attachments.length} class="mb-2 flex max-w-full flex-col items-end gap-2">
                ${attachments.map(
                  (attachment) => html`
                    <deck-attachment
                      .attachment=${attachment}
                      @preview=${(event: CustomEvent<Attachment>) => this.preview(event.detail)}
                    ></deck-attachment>
                  `,
                )}
              </div>
              <div
                v-if=${!!markdown.trim()}
                class="max-w-full overflow-hidden rounded-[19px_19px_5px_19px] bg-primary-soft px-4 py-3 text-base leading-[1.6] text-highlight"
              >
                <deck-foldable
                  size="small"
                  cwd=${this.cwd}
                  label=${i18n.get('timeline.userMessage')}
                  .markdown=${markdown}
                  ?disabled=${message.streaming}
                >
                  ${this.#renderMarkdown(markdown, `${this.sessionKey}:${message.id}`, message.streaming, true)}
                </deck-foldable>
              </div>
            </div>
          </tap-callout>
        </div>
      `;
    }

    return html`
      <article
        @pointerdown=${this.#syncSelectionMenu}
        @gen-ready=${(event: Event) => this.#onGenReady(event, message.id)}
        @gen-change=${(event: CustomEvent<GenChangeDetail>) => this.#onGenChange(event, message.id)}
        @gen-action=${(event: CustomEvent<GenActionDetail>) => this.#onGenAction(event, message.id)}
        class="mb-4 min-w-0 text-base leading-[1.68] text-text">
        <div v-if=${attachments.length} class="mb-2 flex flex-wrap gap-2">
          ${attachments.map(
            (attachment) => html`
              <deck-attachment .attachment=${attachment} @preview=${(event: CustomEvent<Attachment>) => this.preview(event.detail)}></deck-attachment>
            `,
          )}
        </div>
        ${this.#renderMarkdown(markdown, `${this.sessionKey}:${message.id}`, message.streaming)}
      </article>
    `;
  };

  #renderElicitation = (elicitation: Elicitation) => html`
    <deck-elicitation
      class="mb-4"
      .elicitation=${elicitation}
      @respond=${(event: CustomEvent<ElicitationResponse>) => answerElicitation(elicitation.request, event.detail)}
    ></deck-elicitation>
  `;

  #syncSelectionMenu = () => {
    if (!this.sendable) return;
    const selection = window.getSelection();
    const anchor = selection?.anchorNode;
    // Android WebView retargets the anchor out of the markdown shadow root to `deck-stream-markdown` itself.
    const ele = anchor instanceof Element ? anchor : anchor?.parentElement;
    // Only replies: user messages render with `user`, process details live in sheets outside the timeline.
    const markdown = ele && selection?.toString().trim() ? closestElement(ele, DeckStreamMarkdownElement) : undefined;
    if (markdown && !markdown.user && this.contains(markdown)) {
      setSelectionMenuItems({
        items: [{ label: i18n.get('timeline.sendTo'), onClick: ({ text }) => this.sendTo(text) }],
      });
    } else {
      clearSelectionMenuItems();
    }
  };

  @activeEffect((i) => [i.sendable])
  #watchSelection = () => {
    if (!this.sendable) return;
    const offSelection = addListener(document, 'selectionchange', this.#syncSelectionMenu);
    return () => {
      offSelection();
      clearSelectionMenuItems();
    };
  };

  @template()
  #render = () => {
    const timelineItems = groupTimelineMessages(
      this.messages.filter((message) => !('failed' in message && message.failed)),
      this.pending,
      this.elicitations,
    );
    const last = timelineItems.at(-1);

    return html`
      ${repeat(
        timelineItems,
        (item) =>
          item.type === 'group'
            ? item.group.id
            : item.type === 'elicitation'
              ? item.elicitation.request.requestId
              : item.message.id,
        (item) =>
          item.type === 'group'
            ? this.#renderProcessGroup(item.group)
            : item.type === 'elicitation'
              ? this.#renderElicitation(item.elicitation)
              : item.type === 'subagent'
                ? html`<deck-subagent-card
                    .sessionId=${this.rootSessionKey || this.sessionKey}
                    .subagentId=${item.message.sessionId}
                  ></deck-subagent-card>`
                : this.#renderTextMessage(item.message),
      )}
      <div
        v-if=${this.pending && last?.type === 'message' && last.message.role === 'user'}
        role="status"
        class="mb-2 flex min-h-10 items-center gap-2 text-sm text-describe"
      >
        <tap-use class="size-4 shrink-0 text-primary-strong" .element=${icons.loading}></tap-use>
        ${this.status || i18n.get('timeline.thinking')}
      </div>
    `;
  };
}
