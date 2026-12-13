import { Toast } from '@mantou/tap-ui/elements/toast';
import type { AvailableCommand } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { type AgentDefaults, CONFIG_DEFAULTS_KEY, readConfigDefaults } from 'src/config';
import { i18n } from 'src/i18n';
import { type ConfigSelect, getConfigSelects, withConfigValue, withCurrentMode } from 'src/session/config-options';
import type { DeckSession, SessionOptions } from 'src/session/types';
import { agentdeckStore, getRuntime, updateSessionOptions } from 'src/state/store';

const saveAgentDefaults = (agent: string, patch: AgentDefaults) => {
  const defaults = readConfigDefaults();
  localStorage.setItem(CONFIG_DEFAULTS_KEY, JSON.stringify({ ...defaults, [agent]: { ...defaults[agent], ...patch } }));
};

export const getConfigDefaults = (agent: string): SessionOptions => {
  const { modes, configOptions } = readConfigDefaults()[agent] ?? {};
  return { modes, configOptions };
};

/** Remember full option set per agent so new sessions can display and reuse them without first loading a session of the same agent. */
export const saveConfigDefaults = (agent: string, options: SessionOptions) => {
  if (!getConfigSelects(options).length) return;
  const { modes, configOptions } = options;
  saveAgentDefaults(agent, { modes, configOptions });
};

/** The latest commands an agent announced; new sessions offer them before their own list arrives. */
export const setAgentCommands = (agent: string, commands: AvailableCommand[]) => {
  agentdeckStore({ commandsByAgent: { ...agentdeckStore.commandsByAgent, [agent]: commands } });
  saveAgentDefaults(agent, { commands });
};

const applyRemoteConfig = async (
  session: DeckSession,
  options: SessionOptions,
  select: ConfigSelect,
  value: string,
  timeoutMs?: number,
): Promise<SessionOptions> => {
  if (select.legacyMode) {
    await agentApi.setSessionMode(session.agent, session.sessionId, value, timeoutMs);
    return withCurrentMode(options, value);
  }
  const { configOptions } = await agentApi.setSessionConfigOption(
    session.agent,
    session.sessionId,
    select.id,
    value,
    timeoutMs,
  );
  return { ...options, configOptions };
};

/**
 * Apply selections (config id → value) item-by-item to a newly created or loaded remote session; skip items or values no longer supported by remote.
 * Uses the session-creation timeout: the agent may still be starting up and handle these requests only after it is ready.
 */
export const applyConfigSelection = async (
  session: DeckSession,
  remote: SessionOptions,
  selected: Record<string, string>,
) => {
  let options = remote;
  for (const [id, currentValue] of Object.entries(selected)) {
    const select = getConfigSelects(options).find((item) => item.id === id);
    if (!select || select.currentValue === currentValue) continue;
    if (!select.choices.some((choice) => choice.value === currentValue)) continue;
    options = await applyRemoteConfig(session, options, select, currentValue, 65_000);
  }
  return options;
};

const sessionOptions = (sessionId: string): SessionOptions => getRuntime(sessionId).options ?? {};

/** Selection takes effect immediately; warns and rolls back to previous value if remote call fails. */
export const changeSessionConfig = async (
  session: DeckSession,
  configId: string,
  value: string,
  ensureReady?: (sessionId: string) => Promise<boolean>,
) => {
  const { sessionId } = session;
  const select = getConfigSelects(sessionOptions(sessionId)).find((item) => item.id === configId);
  if (!select) return false;
  if (select.currentValue === value) return true;
  if (!session.pendingCreation) {
    const runtime = getRuntime(sessionId);
    if (
      agentdeckStore.connection !== 'connected' ||
      runtime.load !== 'loaded' ||
      (!runtime.subscribed && !runtime.needsReload)
    ) {
      return false;
    }
  }
  const next = withConfigValue(sessionOptions(sessionId), select, value);
  updateSessionOptions(sessionId, next);
  if (session.pendingCreation) {
    saveConfigDefaults(session.agent, next);
    return true;
  }
  try {
    if (getRuntime(sessionId).needsReload) {
      const ready = ensureReady ? await ensureReady(sessionId) : false;
      if (!ready) throw new Error(i18n.get('error.switchConfigFailed'));
    }
    const base = withConfigValue(sessionOptions(sessionId), select, value);
    updateSessionOptions(sessionId, await applyRemoteConfig(session, base, select, value));
    saveConfigDefaults(session.agent, sessionOptions(sessionId));
    return true;
  } catch (error) {
    Toast.open('error', error instanceof Error ? error.message : i18n.get('error.switchConfigFailed'));
    const options = sessionOptions(sessionId);
    // Keep the new selection if another value was chosen in the meantime
    if (getConfigSelects(options).find((item) => item.id === configId)?.currentValue === value) {
      updateSessionOptions(sessionId, withConfigValue(options, select, select.currentValue));
    }
    return false;
  }
};
