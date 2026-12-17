import type { Emitter } from '@mantou/gem/lib/decorators';
import { repeat } from '@mantou/gem/lib/element';
import { blockContainer } from '@mantou/tap-ui/lib/styles';
import { draftKey, draftsStore, loadDraftKeys } from 'src/composer/drafts';
import { i18n } from 'src/i18n';
import { hapticSelection } from 'src/lib/haptics';
import { displayPath } from 'src/lib/path';
import { isFinePointer } from 'src/lib/platform';
import { scratchWorkspacesRoot } from 'src/session/groups';
import type { DeckSession } from 'src/session/types';
import { hostHome } from 'src/state/store';
import { icons } from 'src/styles/icons';

const INITIAL_VISIBLE = 5;
const EXPAND_STEP = 5;

const formatSessionTime = (updatedAt?: string) => {
  if (!updatedAt) return '—';
  try {
    return new Intl.DateTimeFormat(i18n.currentLanguage, { dateStyle: 'medium', timeStyle: 'short' }).format(
      new Date(updatedAt),
    );
  } catch {
    return '—';
  }
};

@customElement('deck-session-group')
@adoptedStyle(blockContainer)
@connectStore(draftsStore)
export class DeckSessionGroupElement extends GemElement {
  @property cwd = '';
  @property sessions: DeckSession[] = [];
  @property unreadSessionSet = new Set<string>();
  @property pendingSessionSet = new Set<string>();
  @property permissionSessionSet = new Set<string>();
  @property deletingSessionSet = new Set<string>();
  @property activeSessionId?: string;
  @boolattribute deletionDisabled: boolean;
  @emitter select: Emitter<string>;
  @emitter requestDelete: Emitter<string>;
  @emitter toggleUnread: Emitter<string>;

  #state = createState({ visibleCount: INITIAL_VISIBLE });

  @effect(() => [])
  #loadDraftKeys = () => {
    loadDraftKeys();
  };

  #onFooterClick = () => {
    const shown = Math.min(this.#state.visibleCount, this.sessions.length);
    hapticSelection();
    this.#state({
      visibleCount:
        shown < this.sessions.length ? Math.min(this.sessions.length, shown + EXPAND_STEP) : INITIAL_VISIBLE,
    });
  };

  @template()
  #render = () => {
    const { cwd, sessions, deletingSessionSet, permissionSessionSet, pendingSessionSet, unreadSessionSet } = this;
    const shown = Math.min(this.#state.visibleCount, sessions.length);
    const remaining = sessions.length - shown;
    const visibleSessions = sessions.slice(0, shown);

    return html`
      <section class="overflow-hidden rounded-[20px] border border-border bg-bg-light shadow-card">
        <header class="flex min-w-0 items-center gap-2.5 border-b border-border bg-bg-light/80 px-4 py-3">
          <span class="grid size-7 shrink-0 place-items-center rounded-[9px] bg-primary-soft text-primary-strong">
            <tap-use class="size-4" .element=${icons.folder}></tap-use>
          </span>
          <span class="min-w-0 flex-1 truncate font-mono text-sm font-medium text-highlight" title=${cwd}>
            ${scratchWorkspacesRoot(cwd) === cwd ? i18n.get('sessionList.thisComputer') : displayPath(cwd, hostHome())}
          </span>
          <span class="rounded-lg bg-bg px-2 py-1 font-mono text-xs font-bold text-describe">${sessions.length}</span>
        </header>
        <div>
          ${repeat(
            visibleSessions,
            (session) => session.sessionId,
            (session) => {
              const isDeleting = deletingSessionSet.has(session.sessionId);
              const isPermission = permissionSessionSet.has(session.sessionId);
              const isPending = pendingSessionSet.has(session.sessionId);
              const isUnread = unreadSessionSet.has(session.sessionId);
              const isActive = session.sessionId === this.activeSessionId;
              const hasDraft = draftsStore.keys.has(draftKey(session));
              const selectSession = (event: MouseEvent) => {
                if (!event.defaultPrevented && !isDeleting) {
                  this.select(session.sessionId);
                }
              };

              return html`
                <tap-swipeout
                  data-session-id=${session.sessionId}
                  class="border-0 border-b border-solid border-border/70 last:border-b-0"
                  ?disabled=${isDeleting || isFinePointer}
                  @click=${isFinePointer ? selectSession : undefined}
                >
                  <button
                    v-if=${!isPending && !isActive}
                    slot="start"
                    type="button"
                    class="flex min-w-20 cursor-pointer flex-col items-center justify-center gap-1 border-0 bg-informative px-4 text-sm font-semibold text-white active:opacity-80"
                    @click=${() => this.toggleUnread(session.sessionId)}
                  >
                    <tap-use class="size-5" .element=${isUnread ? icons.check : icons.messageSquare}></tap-use>
                    ${i18n.get(isUnread ? 'sessionList.markRead' : 'sessionList.markUnread')}
                  </button>
                  <button
                    type="button"
                    class=${classMap({
                      'grid min-h-[72px] w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-0 px-4 py-3 text-left text-text transition-colors duration-150 disabled:cursor-default disabled:opacity-50': true,
                      'bg-bg-light': !isActive,
                      'bg-bg-hover': isActive,
                    })}
                    ?disabled=${isDeleting}
                    aria-busy=${isDeleting}
                    @click=${isFinePointer ? undefined : selectSession}
                  >
                    <span class="min-w-0">
                      <span class="flex min-w-0 items-center gap-2 text-xs text-describe">
                        <span
                          v-if=${!!session.worktree}
                          class="inline-flex max-w-[50%] shrink-0 items-center gap-1 rounded-md bg-primary-soft px-1.5 py-0.5 font-medium text-primary-strong"
                          title=${session.cwd}
                        >
                          <tap-use class="size-3 shrink-0" .element=${icons.gitBranch}></tap-use>
                          <span class="truncate">${session.worktree?.name}</span>
                        </span>
                        <span
                          v-if=${isPermission}
                          class="inline-flex shrink-0 items-center gap-1 rounded-full bg-notice/10 px-2 py-0.5 font-semibold text-notice"
                          title=${i18n.get('session.permissionTip')}
                        >
                          <span class="size-1.5 animate-pulse rounded-full bg-notice"></span>
                          ${i18n.get('session.permission')}
                        </span>
                        <span
                          v-else-if=${isPending}
                          class="inline-flex shrink-0 items-center gap-1 rounded-full bg-informative/10 px-2 py-0.5 font-semibold text-informative"
                          title=${i18n.get('session.runningTip')}
                        >
                          <span class="size-1.5 animate-pulse rounded-full bg-informative"></span>
                          ${i18n.get('session.running')}
                        </span>
                        <span
                          v-else-if=${isUnread}
                          class="inline-flex shrink-0 items-center gap-1 rounded-full bg-positive/10 px-2 py-0.5 font-semibold text-positive"
                          title=${i18n.get('session.completedUnreadTip')}
                        >
                          <span class="size-1.5 rounded-full bg-positive"></span>
                          ${i18n.get('session.completed')}
                        </span>
                        <span class="truncate">${formatSessionTime(session.updatedAt)}</span>
                        <tap-use v-if=${hasDraft} class="size-3 shrink-0 text-describe" .element=${icons.edit}></tap-use>
                      </span>
                      <span class="mt-1.5 block truncate text-base leading-snug font-semibold text-highlight">
                        ${session.title || i18n.get('session.untitled')}
                      </span>
                    </span>
                    <tap-use
                      class="size-[15px] shrink-0 text-describe"
                      .element=${isDeleting ? icons.loading : icons.right}
                    ></tap-use>
                  </button>
                  <button
                    slot="danger"
                    type="button"
                    class="flex min-w-20 cursor-pointer flex-col items-center justify-center gap-1 border-0 bg-negative px-4 text-sm font-semibold text-white active:opacity-80 disabled:cursor-default disabled:opacity-50"
                    ?disabled=${this.deletionDisabled || isDeleting}
                    aria-label=${i18n.get('sessionList.deleteAria', session.title || i18n.get('session.untitled'))}
                    @click=${(event: MouseEvent) => {
                      event.preventDefault();
                      this.requestDelete(session.sessionId);
                    }}
                  >
                    <tap-use class="size-5" .element=${icons.delete}></tap-use>
                    ${i18n.get(isDeleting ? 'sessionList.deleting' : 'sessionList.delete')}
                  </button>
                </tap-swipeout>
              `;
            },
          )}
        </div>
        <footer v-if=${sessions.length > INITIAL_VISIBLE} class="border-t border-border/70 bg-bg-light/40">
          <button
            type="button"
            class="flex h-10 w-full cursor-pointer items-center justify-center gap-1.5 border-0 bg-transparent text-sm font-semibold text-describe transition-colors hover:text-highlight active:bg-bg-hover"
            @click=${this.#onFooterClick}
          >
            <span>${remaining > 0 ? i18n.get('session.expandMore', String(remaining)) : i18n.get('session.collapse')}</span>
            <tap-use class="size-3.5" .element=${remaining > 0 ? icons.expand : icons.rollup}></tap-use>
          </button>
        </footer>
      </section>
    `;
  };
}
