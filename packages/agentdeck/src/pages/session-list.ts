import { repeat } from '@mantou/gem/lib/element';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { sleep } from '@mantou/tap-ui/lib/timer';
import { appendDraftAttachments, draftKey, setDraftQuote } from 'src/composer/drafts';
import { PLAYGROUND_RELAY_ID } from 'src/config';
import { openConnectionPicker } from 'src/elements/connection-picker';
import { getConnectionLabel, i18n } from 'src/i18n';
import { hapticWarning } from 'src/lib/haptics';
import { openSettings, selectSession } from 'src/navigation';
import { hasPendingElicitation } from 'src/session/elicitation';
import { startAgentLogin } from 'src/state/auth';
import {
  createPendingSession,
  deleteSession,
  getAgentStatusText,
  refreshSessions,
  setSessionUnread,
} from 'src/state/sessions';
import { clearShare, shareStore } from 'src/state/share';
import {
  agentdeckStore,
  getRuntime,
  hostAgents,
  isConnecting,
  type SessionRuntime,
  sessionsStore,
} from 'src/state/store';
import { tasksStore } from 'src/state/tasks';
import { icons } from 'src/styles/icons';

const style = css`
  .menu-header {
    padding-top: calc(14px + var(--safe-area-inset-top, env(safe-area-inset-top, 0px)));
  }

  .menu-footer {
    padding-bottom: calc(12px + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
  }

  .menu-scroll {
    padding-bottom: calc(28px + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
  }
`;

@customElement('agentdeck-session-list-page')
@adoptedStyle(style)
@connectStore(agentdeckStore)
@connectStore(sessionsStore)
@connectStore(shareStore)
@connectStore(tasksStore)
export class AgentDeckSessionListPageElement extends GemElement {
  /** Highlighted in the split view */
  @property activeSessionId?: string;

  /** Highlighted in the split view */
  @property activeTaskId?: string;

  #state = createState({
    sheetOpen: false,
    selectedCwd: '',
    navigatingCwd: false,
  });

  /** The picked directory belongs to the previous host. */
  @effect(() => [agentdeckStore.settings.relayId])
  #resetNewSession = () => {
    if (this.#state.selectedCwd) this.#state({ selectedCwd: '', navigatingCwd: false });
  };

  #openNewSession = () => {
    this.#state({
      sheetOpen: true,
      navigatingCwd: !this.#state.selectedCwd,
    });
  };

  #closeNewSession = () => {
    this.#state({ sheetOpen: false, navigatingCwd: false });
    clearShare();
  };

  /** Shared content and text sent from a reply go into a new session in the directory picked here. */
  @effect(() => [shareStore.attachments, shareStore.quote])
  #openShare = () => {
    if (shareStore.attachments.length || shareStore.quote) this.#openNewSession();
  };

  #onCwdChange = (event: CustomEvent<string>) => {
    this.#state({ selectedCwd: event.detail, navigatingCwd: false });
  };

  #onCwdNavStart = () => {
    this.#state({ navigatingCwd: true });
  };

  #confirmNewSession = async () => {
    const { selectedCwd, navigatingCwd } = this.#state;
    if (!selectedCwd || navigatingCwd) return;
    const session = createPendingSession({ agent: agentdeckStore.settings.agent, cwd: selectedCwd });
    const { attachments, quote } = shareStore;
    this.#state({ sheetOpen: false });
    clearShare();
    // Saved before the page opens, where the composer reads its draft.
    if (attachments.length || quote) {
      try {
        if (attachments.length) await appendDraftAttachments(draftKey(session), attachments);
        if (quote) await setDraftQuote(draftKey(session), quote);
      } catch {
        Toast.open('error', i18n.get('composer.draftSaveFailed'));
      }
    }
    selectSession(session.sessionId);
  };

  #onRefresh = async (event: CustomEvent<() => void>) => {
    hapticWarning();
    try {
      await Promise.all([refreshSessions(), sleep(500)]);
    } finally {
      event.detail?.();
    }
  };

  @template()
  #render = () => {
    const { sheetOpen, selectedCwd, navigatingCwd } = this.#state;
    const { connection, connectionError, settings } = agentdeckStore;
    const { sessionGroups, sessionsLoading, sessionsLoaded, sessionsError, sessionsAuthMethods, runtimes } =
      sessionsStore;
    const selectedAgent = hostAgents().find((agent) => agent.id === settings.agent);
    const isConnected = connection === 'connected';
    const reconnecting = isConnecting();
    // Errors raised while reconnecting (e.g. timers firing on resume) are not actionable
    const errorMessage = reconnecting ? '' : connectionError || sessionsError;
    const authMethods = !reconnecting && !connectionError && isConnected ? sessionsAuthMethods : undefined;
    const hasError = Boolean(errorMessage);
    const isPlayground = settings.relayId === PLAYGROUND_RELAY_ID;
    const hasGroups = Boolean(sessionGroups.length);
    const showSkeleton = !hasGroups && (sessionsLoading || !sessionsLoaded || reconnecting) && !hasError;
    const showErrorState = !showSkeleton && !hasGroups && hasError;
    const agentStatusText = getAgentStatusText(settings.agent);

    const runtimeEntries = Object.entries(runtimes);
    const sessionSet = (has: (runtime: SessionRuntime) => unknown) =>
      new Set(runtimeEntries.filter(([, runtime]) => has(runtime)).map(([sessionId]) => sessionId));
    const unreadSessionSet = sessionSet((runtime) => runtime.unread);
    const pendingSessionSet = sessionSet((runtime) => runtime.running || runtime.creating);
    const permissionSessionSet = sessionSet(
      (runtime) => runtime.permission || hasPendingElicitation(runtime.elicitations),
    );
    const deletingSessionSet = sessionSet((runtime) => runtime.deleting);

    return html`
      <tap-page
        class="bg-bg text-text"
        refreshable
        @refresh=${this.#onRefresh}
      >
        <header
          slot="header"
          class="menu-header flex items-center gap-4 bg-bg/75 px-5 backdrop-blur-lg pb-2.5 min-[680px]:mx-auto min-[680px]:w-full min-[680px]:max-w-[620px]"
        >
          <div class="flex min-w-0 flex-1 items-center gap-3">
            <img class="size-11 shrink-0 rounded-[13px] shadow-card" src="/agentdeck-icon.png" alt="" draggable="false"/>
            <div class="min-w-0 flex-1">
              <h1 class="m-0 font-display text-xl font-bold leading-none tracking-[-0.025em] text-highlight">
                AgentDeck
              </h1>
              <button
                type="button"
                class="mt-1.5 flex w-full min-w-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-xs font-semibold text-describe transition-opacity active:opacity-60"
                aria-label=${i18n.get('connectionPicker.openAria')}
                @click=${openConnectionPicker}
              >
                <span
                  class=${classMap({
                    'size-[7px] shrink-0 rounded-full bg-disabled': true,
                    'bg-positive ring-4 ring-positive/10': isConnected && !agentStatusText,
                    'bg-negative ring-4 ring-negative/10': connection === 'preempted',
                    'animate-pulse bg-informative': reconnecting || !!agentStatusText,
                  })}
                ></span>
                <span class="truncate">
                  ${agentStatusText || `${getConnectionLabel(connection)} · ${selectedAgent?.name || settings.agent}`}
                </span>
              </button>
            </div>
          </div>
        </header>

        <main class="menu-scroll px-4 min-[680px]:mx-auto min-[680px]:w-full min-[680px]:max-w-[620px]">
          <div
            v-if=${hasGroups && hasError}
            class="flex items-center justify-between gap-3 rounded-2xl border border-negative/20 bg-negative/[0.06] px-4 py-3 text-xs leading-relaxed text-negative"
          >
            <div class="flex min-w-0 items-center gap-2">
              <tap-use class="size-4 shrink-0" .element=${icons.error}></tap-use>
              <span class="select-text truncate">${errorMessage}</span>
            </div>
            <button
              class="shrink-0 cursor-pointer font-semibold underline underline-offset-2"
              @click=${() =>
                authMethods !== undefined ? startAgentLogin(settings.agent, authMethods) : refreshSessions()}
            >
              ${authMethods !== undefined ? i18n.get('login.action') : isConnected ? i18n.get('global.reload') : i18n.get('global.reconnect')}
            </button>
          </div>
          <div
            v-else-if=${isPlayground && !hasError}
            class="mb-2 flex items-center justify-between gap-3 rounded-2xl border border-notice/25 bg-notice/[0.06] px-4 py-3 text-xs leading-relaxed text-notice"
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

          <div v-if=${showSkeleton} class="flex flex-col gap-5 pt-2" aria-label=${i18n.get('sessionList.loading')}>
            ${[3, 2].map(
              (rows) => html`
                <section class="overflow-hidden rounded-[20px] border border-border bg-bg-light shadow-card">
                  <div class="flex h-[44px] items-center gap-2 border-b border-border px-4">
                    <span class="h-2.5 w-28 animate-pulse rounded-full bg-border"></span>
                    <span class="ml-auto h-5 w-7 animate-pulse rounded-lg bg-primary-soft"></span>
                  </div>
                  ${Array.from(
                    { length: rows },
                    () => html`
                      <div class="border-b border-border/70 px-4 py-4 last:border-0">
                        <span class="block h-3.5 w-[68%] animate-pulse rounded-full bg-border"></span>
                        <span class="mt-2.5 block h-2.5 w-[38%] animate-pulse rounded-full bg-primary-soft"></span>
                      </div>
                    `,
                  )}
                </section>
              `,
            )}
          </div>

          <div v-if=${hasGroups} class="flex flex-col gap-5 pt-2">
            <deck-task-group
              v-if=${!!tasksStore.tasks.length}
              .activeTaskId=${this.activeTaskId}
            ></deck-task-group>
            ${repeat(
              sessionGroups,
              (group) => group.cwd,
              (group) => html`
                <deck-session-group
                  .cwd=${group.cwd}
                  .sessions=${group.sessions}
                  .unreadSessionSet=${unreadSessionSet}
                  .pendingSessionSet=${pendingSessionSet}
                  .permissionSessionSet=${permissionSessionSet}
                  .deletingSessionSet=${deletingSessionSet}
                  .activeSessionId=${this.activeSessionId}
                  ?deletion-disabled=${!isConnected}
                  @select=${(event: CustomEvent<string>) => selectSession(event.detail)}
                  @request-delete=${(event: CustomEvent<string>) => deleteSession(event.detail)}
                  @toggle-unread=${({ detail }: CustomEvent<string>) =>
                    setSessionUnread(detail, !getRuntime(detail).unread)}
                ></deck-session-group>
              `,
            )}
          </div>

          <section
            v-if=${showErrorState}
            class="grid h-full min-h-[60vh] place-items-center content-center px-6 py-8 text-center"
          >
            <div
              class="grid size-16 place-items-center rounded-2xl border border-negative/20 bg-negative/[0.08] text-negative shadow-card"
            >
              <tap-use class="size-7" .element=${icons.error}></tap-use>
            </div>
            <h2 class="mt-5 mb-2 font-display text-lg font-bold tracking-tight text-highlight">
              ${i18n.get('sessionList.errorTitle')}
            </h2>
            <p class="select-text m-0 max-w-[340px] text-xs leading-relaxed text-describe">
              ${errorMessage}
            </p>
            <div class="mt-6 flex flex-wrap items-center justify-center gap-3">
              <button
                v-if=${authMethods !== undefined}
                class="flex h-10 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary px-5 text-xs font-semibold text-white shadow-primary transition-transform active:scale-95"
                @click=${() => startAgentLogin(settings.agent, authMethods)}
              >
                ${i18n.get('login.action')}
              </button>
              <button
                v-else
                class="flex h-10 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary px-5 text-xs font-semibold text-white shadow-primary transition-transform active:scale-95"
                @click=${() => refreshSessions()}
              >
                ${isConnected ? i18n.get('global.reload') : i18n.get('global.reconnect')}
              </button>
              <button
                class="flex h-10 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-light px-4 text-xs font-semibold text-highlight shadow-card transition-transform active:scale-95"
                @click=${openSettings}
              >
                <tap-use class="size-3.5 text-describe" .element=${icons.settings}></tap-use>
                ${i18n.get('global.openSettings')}
              </button>
            </div>
          </section>

          <section
            v-if=${!showSkeleton && !hasGroups && !hasError}
            class="mt-16 grid place-items-center px-8 py-10 text-center"
          >
            <div class="grid size-14 place-items-center rounded-[18px] border border-border bg-bg-light shadow-card">
              <tap-use class="size-6 text-describe" .element=${icons.messageSquare}></tap-use>
            </div>
            <h2 class="mt-4 mb-1.5 font-display text-lg font-semibold text-highlight">
              ${i18n.get('sessionList.emptyTitle')}
            </h2>
            <p class="m-0 max-w-[320px] text-sm leading-relaxed text-describe">
              ${i18n.get('sessionList.emptyDesc')}
            </p>
          </section>
        </main>

        <footer
          v-if=${!showErrorState}
          slot="footer"
          class="menu-footer bg-bg/75 px-4 backdrop-blur-lg pt-2 min-[680px]:mx-auto min-[680px]:w-full min-[680px]:max-w-[620px]"
        >
          <div class="flex items-center justify-between gap-3">
            <button
              v-if=${!showSkeleton}
              class="flex h-12 min-w-0 px-4 cursor-pointer items-center justify-center gap-2 rounded-[15px] border-0 bg-primary text-sm font-bold text-white shadow-primary transition-transform active:scale-[0.985]"
              @click=${this.#openNewSession}
            >
              <tap-use class="size-[18px]" .element=${icons.add}></tap-use>
              ${i18n.get('sessionList.newSession')}
            </button>
            <button
              class="ml-auto grid size-12 shrink-0 cursor-pointer place-items-center rounded-[15px] border border-border bg-bg-light text-highlight shadow-card transition-[transform,background-color] duration-150 active:scale-[0.94] active:bg-bg-hover"
              aria-label=${i18n.get('sessionList.openSettingsAria')}
              @click=${openSettings}
            >
              <tap-use class="size-[20px]" .element=${icons.settings}></tap-use>
            </button>
          </div>
        </footer>
      </tap-page>
      <deck-sheet
        ?open=${sheetOpen}
        .snap=${[0.7]}
        .heading=${i18n.get('sessionList.newSessionHeading')}
        .description=${
          shareStore.attachments.length
            ? i18n.get('sessionList.shareDesc', String(shareStore.attachments.length))
            : shareStore.quote
              ? i18n.get('sessionList.quoteDesc')
              : i18n.get('sessionList.newSessionDesc')
        }
        @close=${this.#closeNewSession}
        .content=${html`
          <div class="flex h-full flex-col">
            ${repeat(
              [settings.relayId],
              (relayId) => relayId,
              () => html`
                <deck-file-browser
                  directories-only
                  .emptyText=${i18n.get('cwdPicker.emptyDir')}
                  @navstart=${this.#onCwdNavStart}
                  @change=${this.#onCwdChange}
                ></deck-file-browser>
              `,
            )}

            <button
              type="button"
              class=${classMap({
                'mt-4 flex h-12 w-full shrink-0 items-center justify-center gap-2 rounded-xl border-0 px-4 text-sm font-semibold transition-transform': true,
                'cursor-default bg-border text-disabled shadow-none': !selectedCwd,
                'bg-primary text-white shadow-primary': Boolean(selectedCwd),
                'cursor-pointer active:scale-[0.985]': Boolean(selectedCwd) && !navigatingCwd,
                'pointer-events-none': navigatingCwd,
              })}
              ?disabled=${!selectedCwd || navigatingCwd}
              @click=${this.#confirmNewSession}
            >
              <span>${i18n.get('cwdPicker.createHere')}</span>
            </button>
          </div>
        `}
      ></deck-sheet>
    `;
  };
}
