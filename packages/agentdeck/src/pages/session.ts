import { history } from '@mantou/gem/lib/history';
import { addListener } from '@mantou/gem/lib/utils';
import type { EndEventDetail } from '@mantou/tap-ui/elements/gesture';
import type { TapPageElement } from '@mantou/tap-ui/elements/page';
import { Stack } from '@mantou/tap-ui/elements/stack';
import { Toast } from '@mantou/tap-ui/elements/toast';
import type { Attachment } from 'src/attachment/types';
import { draftKey, removeDraft, restoreDraft, saveDraft, setDraftQuote } from 'src/composer/drafts';
import { HOME_SHORTCUT_SKILLS, PLAYGROUND_RELAY_ID, SUPPORTED_SKILLS } from 'src/config';
import type { ComposerInput, DeckComposerElement } from 'src/elements/composer';
import { markSessionProposalStarted, type NewSessionProposal, updateSessionProposalId } from 'src/elements/new-session';
import { pickSendTarget } from 'src/elements/send-to';
import { openSessionConfig } from 'src/elements/session-config';
import type { ForkRequest } from 'src/elements/session-timeline';
import { getConnectionLabel, i18n, type LocaleKey } from 'src/i18n';
import { followBottom } from 'src/lib/follow-bottom';
import { hapticImpact, hapticSelection } from 'src/lib/haptics';
import { displayPath } from 'src/lib/path';
import { openAttachment, openChanges, openSession, openSettings, replaceSession } from 'src/navigation';
import { getConfigLabel, getConfigSelects } from 'src/session/config-options';
import { hasPendingElicitation } from 'src/session/elicitation';
import type { DeckSession } from 'src/session/types';
import { setSkillEnabled } from 'src/state/app';
import { startAgentLogin } from 'src/state/auth';
import { layoutStore } from 'src/state/layout';
import { suppressSessionPush } from 'src/state/push';
import {
  cancelTurn,
  closeSession,
  createPendingSession,
  discardPendingSession,
  ensureSessionLoaded,
  forkSession,
  getAgentStatusText,
  getSession,
  promotePendingSession,
  retrySessionLoad,
  sendPrompt,
  setSessionUnread,
  trackSessionPage,
} from 'src/state/sessions';
import { shareStore } from 'src/state/share';
import {
  agentdeckStore,
  getMessages,
  getRuntime,
  hostHome,
  isConnecting,
  isSkillEnabled,
  isSkillRestricted,
  isTurnRunning,
  messagesStore,
  sessionsStore,
  showErrorToast,
  updateRuntime,
} from 'src/state/store';
import { saveTaskFromSession, type TaskDraft } from 'src/state/tasks';
import { resolvePermission } from 'src/state/user-input';
import { icons } from 'src/styles/icons';

/** Also used by the subagent page. */
export const style = css`
  .session-header {
    padding-top: max(6px, var(--safe-area-inset-top, env(safe-area-inset-top, 0px)));
  }
`;

@customElement('agentdeck-session-page')
@adoptedStyle(style)
@connectStore(agentdeckStore)
@connectStore(layoutStore)
@connectStore(sessionsStore)
@connectStore(messagesStore)
@connectStore(history.store)
export class AgentDeckSessionPageElement extends GemElement {
  @property sessionId = '';
  /** Sent as soon as the page opens. */
  @property initialPrompt?: string;

  #state = createState({
    showJumpToLatest: false,
    deferTimeline: false,
    entered: false,
    voiceChat: false,
    composerEmpty: true,
  });
  #pageRef = createRef<TapPageElement>();
  #messagesContentRef = createRef<HTMLElement>();
  #composerRef = createRef<DeckComposerElement>();
  #following?: ReturnType<typeof followBottom>;

  #onEnd = (evt: CustomEvent<EndEventDetail>) => {
    if (evt.detail.pressed) {
      closeSession(this.sessionId);
      Stack.pop();
    }
  };

  #markRead = () => {
    if (
      this.isConnected &&
      document.visibilityState === 'visible' &&
      Stack.inCurrentStack(this) &&
      getRuntime(this.sessionId).unread
    ) {
      setSessionUnread(this.sessionId, false);
    }
  };

  @effect((instance) => [instance.sessionId, getRuntime(instance.sessionId).unread, history.store])
  #readCompletedResponse = () => queueMicrotask(this.#markRead);

  @effect(() => [])
  #watchVisibility = () => addListener(document, 'visibilitychange', this.#markRead);

  /** Selected reply text becomes a quote in the composer of the picked session. */
  #onSendTo = async ({ detail: text }: CustomEvent<string>) => {
    const target = await pickSendTarget(this.sessionId);
    if (target === 'current') {
      this.#composerRef.value?.quoteText(text);
    } else if (target === 'new') {
      shareStore({ quote: text.trim() });
    } else if (target) {
      const session = getSession(target.sessionId);
      if (!session) return;
      try {
        await setDraftQuote(draftKey(session), text.trim());
      } catch {
        Toast.open('error', i18n.get('composer.draftSaveFailed'));
      }
      openSession(session.sessionId);
    }
  };

  // The forked session opens with the user message in its composer, ready to edit and resend.
  #onFork = async ({ detail: { messageId, text, attachments } }: CustomEvent<ForkRequest>) => {
    const session = getSession(this.sessionId);
    if (!session) return;
    const forked = await forkSession(session, messageId);
    if (!forked) return;
    await saveDraft(forked.sessionId, { text, attachments }).catch(console.error);
    openSession(forked.sessionId);
  };

  @effect((instance) => [instance.sessionId])
  #trackPage = () => trackSessionPage(this.sessionId);

  @effect((instance) => [instance.sessionId, agentdeckStore.settings.relayId, history.store])
  #syncPushFilter = () => {
    if (!this.isConnected || !Stack.inCurrentStack(this)) return;
    return suppressSessionPush(agentdeckStore.settings.relayId, this.sessionId);
  };

  // Also runs once connected: a session opened while reconnecting loads then. A session opened from a push may also
  // wait for the list to have it.
  @effect((instance) => [instance.sessionId, agentdeckStore.connection, !!getSession(instance.sessionId)])
  #openSession = () => {
    const { load, cached } = getRuntime(this.sessionId);
    ensureSessionLoaded(this.sessionId);
    // Remote load or IndexedDB cache hydration may return midway through the enter animation; delay timeline rendering until animation finishes. Existing in-memory sessions render immediately.
    this.#state({ deferTimeline: !cached && (load === 'idle' || load === 'loading') });
  };

  get #loading() {
    const { deferTimeline, entered } = this.#state;
    const { load, cached } = getRuntime(this.sessionId);
    const canLoad = agentdeckStore.connection === 'connected' || isConnecting();
    return (!cached && (load === 'loading' || (load === 'idle' && canLoad))) || (deferTimeline && !entered);
  }

  // After history replay finishes, messages render all at once; jump directly to the bottom without smooth catching-up
  @effect((i) => [i.#loading])
  #jumpAfterHistory = () => {
    if (!this.#loading) this.#following?.resume();
  };

  @effect((i) => [i.sessionId, i.#pageRef.value, i.#messagesContentRef.value])
  #followMessages = () => {
    this.#following = followBottom(this.#pageRef.value?.scrollElement, this.#messagesContentRef.value, {
      onAwayChange: (showJumpToLatest) => this.#state({ showJumpToLatest }),
    });
    return this.#following?.disconnect;
  };

  @effect(() => [])
  // A pending session being created keeps going after the page closes; `#send` discards it once created.
  #cleanupPendingSession = () => () => {
    if (!isTurnRunning(this.sessionId)) discardPendingSession(this.sessionId);
  };

  #restoreFailedInput = async (session: DeckSession, input: ComposerInput) => {
    const key = draftKey(session);
    try {
      // Preserve new content typed by the user for the next turn.
      const restored = await restoreDraft(key, input);
      this.#composerRef.value?.restoreIfEmpty(key, restored);
    } catch {
      this.#composerRef.value?.restoreIfEmpty(key, input);
      updateRuntime(session.sessionId, { error: i18n.get('composer.draftSaveFailed') });
    }
  };

  #send = async (input: ComposerInput) => {
    const session = getSession(this.sessionId);
    if (!session) {
      this.#composerRef.value?.restore(input);
      return false;
    }

    const { text, attachments, voiceChat } = input;
    const originalDraftKey = draftKey(session);
    let targetSession = session;
    let accepted = false;
    let failed = false;
    let submissionComplete = false;

    const onFailed = () => {
      failed = true;
      // Record failure during submission first, then restore after session switching and old draft cleanup complete.
      if (submissionComplete) this.#restoreFailedInput(targetSession, input);
    };

    try {
      if (session.pendingCreation) {
        const liveSession = await promotePendingSession(session, text, attachments, onFailed, voiceChat);
        if (liveSession) {
          targetSession = liveSession;
          // Switch to the live session before dropping the pending one, so the page never renders without a session.
          updateSessionProposalId(session.sessionId, liveSession.sessionId);
          this.sessionId = liveSession.sessionId;
          discardPendingSession(session.sessionId);
          accepted = true;
        }
      } else {
        accepted = sendPrompt(session.sessionId, text, attachments, onFailed, voiceChat);
      }

      // Once submission is accepted, scroll back to the latest message and delete the original draft.
      if (accepted) {
        this.#following?.resume(true);
        await removeDraft(originalDraftKey);
      }
    } catch {
      failed = true;
    } finally {
      submissionComplete = true;
    }

    if (failed || !accepted) await this.#restoreFailedInput(targetSession, input);
    return accepted;
  };

  // Agent-built widgets (`deck-widget`) send through the same path as the composer, one turn at a time.
  #sendFromWidget = (event: CustomEvent<string>) => {
    const { connection } = agentdeckStore;
    if (connection !== 'connected') {
      Toast.open('warning', getConnectionLabel(connection));
      return;
    }
    if (isTurnRunning(this.sessionId)) {
      Toast.open('warning', i18n.get('widget.busy'));
      return;
    }
    this.#send({ text: event.detail, attachments: [] });
  };

  @mounted()
  #sendInitialPrompt = () => {
    if (this.initialPrompt) this.#send({ text: this.initialPrompt, attachments: [] });
  };

  // An `agentdeck-session` card starts a session with the same agent and sends its prompt right away, in the directory
  // the card names or else the main checkout of this session's worktree.
  #startNewSession = ({ detail: { prompt, cwd } }: CustomEvent<NewSessionProposal>) => {
    const session = getSession(this.sessionId);
    if (!session) return;
    const { connection } = agentdeckStore;
    if (connection !== 'connected') {
      Toast.open('warning', getConnectionLabel(connection));
      return;
    }
    const target = cwd || session.worktree?.mainCwd || session.cwd;
    const pending = createPendingSession({ agent: session.agent, cwd: target });
    markSessionProposalStarted(prompt, pending.sessionId);
    openSession(pending.sessionId, { prompt });
  };

  // An `agentdeck-task` card saves this session's task, with its agent, directory and config options.
  #saveTask = async ({ detail }: CustomEvent<TaskDraft>) => {
    const session = getSession(this.sessionId);
    if (!session || session.pendingCreation) return;
    const { connection } = agentdeckStore;
    if (connection !== 'connected' && !isConnecting()) {
      Toast.open('warning', getConnectionLabel(connection));
      return;
    }
    try {
      const result = await saveTaskFromSession(session, detail);
      Toast.open('success', i18n.get(result === 'created' ? 'task.created' : 'task.updated'));
    } catch (error) {
      showErrorToast(error instanceof Error ? error.message : i18n.get('task.actionFailed'));
    }
  };

  #previewAttachment = (event: CustomEvent<Attachment>) =>
    openAttachment(event.detail, getSession(this.sessionId)?.cwd ?? '');

  #homeShortcuts = (session: DeckSession, ready: boolean, pending: boolean) => {
    const home = hostHome();
    if (
      !ready ||
      pending ||
      !this.#state.composerEmpty ||
      !session.pendingCreation ||
      !home ||
      session.cwd !== home ||
      !agentdeckStore.skillsReady ||
      !sessionsStore.sessionSkillsSupported ||
      session.agent !== agentdeckStore.settings.agent
    ) {
      return [];
    }
    return HOME_SHORTCUT_SKILLS.filter((skill) => SUPPORTED_SKILLS.includes(skill) && !isSkillRestricted(skill)).map(
      (skill) => ({
        id: skill,
        label: i18n.get(`skill.${skill}` as LocaleKey),
        prompt: i18n.get(`skill.${skill}Prompt` as LocaleKey),
      }),
    );
  };

  #selectShortcut = (shortcut: { id: string; prompt: string }) => {
    hapticSelection();
    if (!isSkillEnabled(shortcut.id)) setSkillEnabled(shortcut.id, true);
    this.#composerRef.value?.fillPrompt(shortcut.prompt);
  };

  #retryLoad = () => {
    retrySessionLoad(this.sessionId);
  };

  #renderHeader = (title: string, cwd?: string) => {
    return html`
      <header
        slot="header"
        class="session-header grid grid-cols-[44px_minmax(0,1fr)_44px] items-center gap-2 border-b border-border-strong bg-bg/75 px-3 pb-1.5 backdrop-blur-lg"
      >
        <tap-gesture
          role="button"
          class="grid size-11 cursor-pointer select-none touch-manipulation place-items-center rounded-[14px] border-0 bg-transparent text-highlight transition-[transform,background-color] duration-150 active:scale-[0.94] active:bg-primary-soft"
          aria-label=${i18n.get('session.backAria')}
          title=${i18n.get('session.backTitle')}
          @press=${() => hapticImpact('medium')}
          @click=${() => Stack.pop()}
          @end=${this.#onEnd}
          @contextmenu=${(e: Event) => e.preventDefault()}
        >
          <tap-use class="size-[20px]" .element=${icons.back}></tap-use>
        </tap-gesture>
        <div class="flex min-w-0 flex-col items-center text-center">
          <div class="max-w-full truncate font-display text-base font-semibold text-highlight">${title}</div>
          <button
            v-if=${cwd}
            type="button"
            class="group mt-0.5 flex max-w-full cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent px-2 text-xs text-describe transition-[background-color,transform] duration-150 active:scale-[0.97]"
            title=${i18n.get('changes.viewChanges')}
            @click=${() => {
              if (!cwd) return;
              openChanges(cwd);
            }}
          >
            <span class="truncate font-mono">${displayPath(cwd || '', hostHome())}</span>
          </button>
        </div>
        <button
          class="grid size-11 cursor-pointer place-items-center rounded-[14px] border-0 bg-transparent text-highlight transition-[transform,background-color] duration-150 active:scale-[0.94] active:bg-primary-soft"
          aria-label=${i18n.get('session.newSessionHereAria')}
          @click=${() => {
            if (!cwd) return;
            const pendingSession = createPendingSession({ agent: agentdeckStore.settings.agent, cwd });
            replaceSession(pendingSession.sessionId);
          }}
        >
          <tap-use class="size-[20px]" .element=${icons.add}></tap-use>
        </button>
      </header>
    `;
  };

  #renderLoading = (agent: string) => html`
    <section class="grid flex-1 place-items-center content-center px-6 py-12 text-center">
      <div class="grid size-14 place-items-center rounded-[18px] border border-border bg-bg-light shadow-card">
        <tap-use class="size-6 text-primary" .element=${icons.loading}></tap-use>
      </div>
      <h2 class="mt-4 mb-1.5 font-display text-lg font-semibold text-highlight">${i18n.get('session.loadingTitle')}</h2>
      <p class="m-0 text-sm text-describe">${getAgentStatusText(agent) || i18n.get('session.loadingDesc')}</p>
    </section>
  `;

  @template()
  #render = () => {
    const session = getSession(this.sessionId);
    // Opened from a push before the list has it.
    const listPending =
      isConnecting() ||
      sessionsStore.sessionsLoading ||
      (agentdeckStore.connection === 'connected' && !sessionsStore.sessionsLoaded);
    if (!session && listPending) {
      return html`
        <tap-page class="bg-bg text-text">
          ${this.#renderHeader('')}
          <main class="flex h-full flex-col">${this.#renderLoading(agentdeckStore.settings.agent)}</main>
        </tap-page>
      `;
    }
    if (!session) {
      return html`
        <tap-page class="bg-bg text-text">
          ${this.#renderHeader(i18n.get('session.unavailableTitle'))}
          <main class="grid h-full place-items-center content-center px-6 text-center">
            <h2 class="m-0 font-display text-lg font-semibold text-highlight">${i18n.get('session.notFound')}</h2>
            <p class="mt-2 mb-4 max-w-[320px] text-sm leading-relaxed text-describe">
              ${i18n.get('session.notFoundDesc')}
            </p>
            <button
              class="cursor-pointer rounded-xl border border-primary/20 bg-primary-soft px-4 py-2.5 text-sm font-semibold text-primary-strong active:scale-[0.98]"
              @click=${openSettings}
            >
              ${i18n.get('global.openSettings')}
            </button>
          </main>
        </tap-page>
      `;
    }
    const runtime = getRuntime(session.sessionId);
    const messages = getMessages(session.sessionId);
    const loading = this.#loading;
    const loaded = runtime.load === 'loaded';
    const hasSnapshot = loaded || Boolean(runtime.cached);
    const pending = isTurnRunning(session.sessionId);
    const error =
      runtime.error ||
      (isConnecting() ? '' : agentdeckStore.connectionError) ||
      (!hasSnapshot && !loading ? i18n.get('session.notLoaded') : '');
    const connected = agentdeckStore.connection === 'connected';
    const isPlayground = agentdeckStore.settings.relayId === PLAYGROUND_RELAY_ID;
    const ready =
      connected && loaded && (Boolean(session.pendingCreation) || Boolean(runtime.subscribed || runtime.needsReload));
    const questionPending = hasPendingElicitation(runtime.elicitations);
    const shortcuts = this.#homeShortcuts(session, ready, pending);
    return html`
      <tap-page ${this.#pageRef} class="bg-bg text-text" .trackVisibility=${false} @full-show=${() => this.#state({ entered: true })}>
        ${this.#renderHeader(session.title || (session.pendingCreation ? i18n.get('session.newTitle') : i18n.get('session.untitled')), session.cwd)}

        <main
          ${this.#messagesContentRef}
          class="mx-auto flex min-h-full w-full max-w-[720px] flex-col px-4 pt-4 pb-5 sm:px-6"
          aria-label=${i18n.get('session.messagesAria')}
        >
          ${loading ? this.#renderLoading(session.agent) : ''}
          <deck-session-timeline
            v-if=${!loading && !!messages.length}
            .sessionKey=${this.sessionId}
            .cwd=${session.cwd}
            .messages=${messages}
            .elicitations=${runtime.elicitations ?? []}
            ?pending=${pending}
            status=${getAgentStatusText(session.agent)}
            ?forkable=${session.agent === 'claude-acp'}
            sendable
            @preview=${this.#previewAttachment}
            @send-to=${this.#onSendTo}
            @fork=${this.#onFork}
            @widget-send=${this.#sendFromWidget}
            @new-session=${this.#startNewSession}
            @save-task=${this.#saveTask}
          ></deck-session-timeline>
          <section
            v-if=${!loading && loaded && !messages.length}
            class="grid flex-1 place-items-center content-center px-5 pb-12 text-center transition-opacity duration-150"
            style=${styleMap({ opacity: layoutStore.keyboardOpen ? 0 : 1 })}
          >
            <div class="grid size-[54px] place-items-center rounded-[18px] border border-border bg-bg-light shadow-float">
              <deck-icon></deck-icon>
            </div>
            <h2 class="mt-[18px] mb-2 font-display text-lg font-semibold tracking-[-0.02em] text-highlight">
              ${session.pendingCreation ? i18n.get('session.newSession') : i18n.get('session.ready')}
            </h2>
            <p class="m-0 max-w-[280px] text-sm leading-relaxed text-describe">
              ${session.pendingCreation ? i18n.get('session.newSessionHint') : i18n.get('session.emptyHistoryHint')}
            </p>
          </section>
        </main>

        <footer slot="footer" class="relative bg-bg/75 backdrop-blur-lg">
          <div
            v-if=${shortcuts.length > 0 && !error && !runtime.permission}
            class="no-scrollbar absolute bottom-full inset-x-0 mx-auto flex max-w-[760px] gap-2 overflow-x-auto px-2.5 pb-1.5"
            role="group"
            aria-label=${i18n.get('composer.shortcutsAria')}
          >
            ${shortcuts.map(
              (shortcut) => html`
                <button
                  type="button"
                  class="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-border bg-bg-light px-3.5 py-1.5 text-sm font-medium text-highlight transition-[transform,background-color] duration-150 active:scale-[0.96] active:bg-primary-soft"
                  @click=${() => this.#selectShortcut(shortcut)}
                >
                  ${shortcut.label}
                </button>
              `,
            )}
          </div>
          <button
            v-if=${this.#state.showJumpToLatest && questionPending}
            type="button"
            class="absolute bottom-full mb-3 left-1/2 flex h-10 -translate-x-1/2 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-primary/20 bg-primary-soft pr-3 pl-4 text-sm font-semibold text-primary-strong shadow-float active:bg-bg-light"
            @click=${() => this.#following?.resume(true)}
          >
            ${i18n.get('session.questionBelow')}
            <tap-use class="size-5" .element=${icons.arrowDown}></tap-use>
          </button>
          <button
            v-else-if=${this.#state.showJumpToLatest}
            type="button"
            class="absolute bottom-full mb-3 left-1/2 grid size-10 -translate-x-1/2 cursor-pointer place-items-center rounded-full border border-primary/20 bg-bg-light text-primary-strong shadow-float active:bg-primary-soft"
            aria-label=${i18n.get('session.scrollToLatest')}
            title=${i18n.get('session.scrollToLatest')}
            @click=${() => this.#following?.resume(true)}
          >
            <tap-use class="size-5" .element=${icons.arrowDown}></tap-use>
          </button>
          <div v-if=${error} class="px-2.5 pb-2">
            <div
              class="mx-auto flex max-w-[760px] items-center gap-2 rounded-[11px] border border-negative/30 bg-negative/[0.07] px-3.5 py-2 text-sm leading-relaxed text-negative"
            >
              <span class="select-text min-w-0 flex-1">${error}</span>
              <button
                v-if=${connected && runtime.authMethods !== undefined}
                class="shrink-0 cursor-pointer rounded-lg border border-negative/25 bg-bg-light px-2.5 py-1.5 font-semibold text-negative"
                @click=${() => startAgentLogin(session.agent, runtime.authMethods)}
              >
                ${i18n.get('login.action')}
              </button>
              <button
                v-else-if=${!connected || (!loading && (!loaded || !ready))}
                class="shrink-0 cursor-pointer rounded-lg border border-negative/25 bg-bg-light px-2.5 py-1.5 font-semibold text-negative disabled:cursor-default disabled:opacity-45"
                @click=${this.#retryLoad}
              >
                ${connected ? i18n.get('global.retryLoad') : i18n.get('global.reconnect')}
              </button>
              <button
                v-else-if=${agentdeckStore.connectionError || pending}
                class="shrink-0 cursor-pointer rounded-lg border border-negative/25 bg-bg-light px-2.5 py-1.5 font-semibold text-negative"
                @click=${openSettings}
              >
                ${i18n.get('global.openSettings')}
              </button>
              <button
                v-else-if=${connected}
                class="shrink-0 cursor-pointer rounded-lg border border-negative/25 bg-bg-light px-2.5 py-1.5 font-semibold text-negative"
                @click=${() => updateRuntime(session.sessionId, { error: '' })}
              >
                ${i18n.get('global.close')}
              </button>
            </div>
          </div>
          <div v-else-if=${isPlayground && !runtime.permission} class="px-2.5 pb-2">
            <div
              class="mx-auto flex max-w-[760px] items-center justify-between gap-2 rounded-[11px] border border-notice/25 bg-notice/[0.06] px-3.5 py-2 text-xs leading-relaxed text-notice"
            >
              <div class="flex min-w-0 items-center gap-2">
                <tap-use class="size-4 shrink-0" .element=${icons.error}></tap-use>
                <span class="truncate">${i18n.get('playground.notice')}</span>
              </div>
              <button
                class="shrink-0 cursor-pointer font-semibold underline underline-offset-2"
                @click=${openSettings}
              >
                ${i18n.get('playground.connectOwn')}
              </button>
            </div>
          </div>
          <div v-if=${runtime.permission} class="px-2.5 pt-2">
            <deck-permission-request
              class="mx-auto max-w-[760px]"
              .request=${runtime.permission}
              @resolve=${(event: CustomEvent<string | null>) => resolvePermission(session.sessionId, event.detail)}
            ></deck-permission-request>
          </div>
          <deck-composer
            ${this.#composerRef}
            .sessionKey=${this.sessionId}
            .draftKey=${draftKey(session)}
            config-label=${getConfigLabel(getConfigSelects(runtime.options))}
            @config-open=${() => openSessionConfig(session.sessionId)}
            .placeholder=${loading || runtime.load === 'loading' ? i18n.get('session.placeholderHistory') : !connected ? getConnectionLabel(agentdeckStore.connection) : ready ? i18n.get(questionPending ? 'session.placeholderQuestion' : 'session.placeholderPrompt') : loaded ? i18n.get('session.placeholderHistory') : i18n.get('session.placeholderLoad')}
            .suggestion=${ready ? (runtime.suggestion ?? '') : ''}
            .commands=${agentdeckStore.commandsByAgent[session.agent] ?? []}
            .submit=${this.#send}
            ?ready=${ready}
            ?pending=${pending}
            ?steerable=${Boolean(runtime.steeringSupported)}
            @cancel=${() => cancelTurn(this.sessionId)}
            @preview=${this.#previewAttachment}
            @draft-change=${() => updateRuntime(this.sessionId, { error: '' })}
            @empty-change=${(event: CustomEvent<boolean>) => this.#state({ composerEmpty: event.detail })}
            @voice-chat=${() => this.#state({ voiceChat: true })}
          ></deck-composer>
        </footer>
      </tap-page>
      <deck-sheet
        ?open=${this.#state.voiceChat}
        .snap=${[0.9]}
        .heading=${i18n.get('voiceChat.heading')}
        @close=${() => this.#state({ voiceChat: false })}
        .content=${html`
          <deck-voice-chat
            .sessionId=${this.sessionId}
            .submit=${this.#send}
            ?ready=${ready}
            ?active=${this.#state.voiceChat}
          ></deck-voice-chat>
        `}
      ></deck-sheet>
    `;
  };
}
