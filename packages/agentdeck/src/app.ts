import { repeat } from '@mantou/gem/lib/element';
import { activityStore } from '@mantou/tap-ui/lib/decorators';
import { PLAYGROUND_RELAY_ID } from 'src/config';
import { i18n } from 'src/i18n';
import { getOpenSessionId, getOpenTaskId } from 'src/navigation';
import { isSplitView, layoutStore } from 'src/state/layout';
import { agentdeckStore, sessionsStore } from 'src/state/store';
import { icons } from 'src/styles/icons';

/** Root page of the global Stack; in the split view the list moves beside the Stack. */
@customElement('agentdeck-home')
@connectStore(agentdeckStore)
@connectStore(layoutStore)
export class AgentDeckHomeElement extends GemElement {
  @template()
  #render = () => {
    if (!agentdeckStore.settings.relayId) {
      return html`<deck-settings-page class="block h-full"></deck-settings-page>`;
    }
    if (!isSplitView()) {
      return html`<deck-session-list-page class="block h-full"></deck-session-list-page>`;
    }
    return html`
      <deck-empty
        class="h-full bg-bg"
        .icon=${icons.messageSquare}
        description=${i18n.get('sessionList.selectSession')}
      ></deck-empty>
    `;
  };
}

const style = css`
  :scope {
    --sidebar-width: 320px;
    --content-left: 320px;
  }
  /* Each side on its own screen of a dual-screen device, clear of the hinge */
  @media (horizontal-viewport-segments: 2) {
    :scope {
      --sidebar-width: env(viewport-segment-width 0 0);
      --content-left: env(viewport-segment-left 1 0);
    }
  }
  .sidebar {
    position: absolute;
    inset-block: 0;
    left: 0;
    width: var(--sidebar-width);
  }
  .content {
    position: absolute;
    inset: 0;
  }
  .content.split {
    left: var(--content-left);
  }
`;

/** Rendered by `initApp` beside the global Stack, which it owns. */
@customElement('agentdeck-app')
@adoptedStyle(style)
@connectStore(agentdeckStore)
@connectStore(layoutStore)
// The highlighted session changes with the pages on the Stack and when a pending session is promoted in place
@connectStore(activityStore)
@connectStore(sessionsStore)
export class AgentDeckAppElement extends GemElement {
  @template()
  #render = () => {
    const split = isSplitView();
    const { connection, settings } = agentdeckStore;
    const toolScopes =
      connection === 'connected' && settings.relayId && settings.relayId !== PLAYGROUND_RELAY_ID ? [settings] : [];
    return html`
      ${repeat(
        toolScopes,
        (scope) => scope,
        () => html`<deck-webmcp-tools hidden></deck-webmcp-tools>`,
      )}

      <deck-session-list-page
        v-if=${split}
        class="sidebar"
        .activeSessionId=${getOpenSessionId()}
        .activeTaskId=${getOpenTaskId()}
      ></deck-session-list-page>
      <div class=${classMap({ 'content border-border-strong': true, 'split border-l': split })}>
        <tap-stack><agentdeck-home class="block h-full"></agentdeck-home></tap-stack>
      </div>
    `;
  };
}
