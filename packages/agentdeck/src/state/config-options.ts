import type { AvailableCommand } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { type AgentDefaults, CONFIG_DEFAULTS_KEY, readConfigDefaults } from 'src/config';
import { draftConfigOptions } from 'src/session/config-choices';
import { type ConfigSelect, getConfigSelects, getConfigValues, withCurrentMode } from 'src/session/config-options';
import type { DeckSession, SessionOptions } from 'src/session/types';
import { agentdeckStore } from 'src/state/store';

// Older clients stored defaults directly in the cached options.
const savedValues = (saved: AgentDefaults) => saved.values ?? getConfigValues(saved);

const updateAgentDefaults = (agent: string, patch: AgentDefaults) => {
  const defaults = readConfigDefaults();
  const saved = defaults[agent] ?? {};
  defaults[agent] = { ...saved, ...patch, values: { ...savedValues(saved), ...patch.values } };
  localStorage.setItem(CONFIG_DEFAULTS_KEY, JSON.stringify(defaults));
};

export const getDraftOptions = (agent: string): SessionOptions => {
  const saved = readConfigDefaults()[agent] ?? {};
  const values = savedValues(saved);
  const { modes, configOptions } = saved;
  return {
    modes: modes && {
      ...modes,
      currentModeId: modes.availableModes.some((mode) => mode.id === values.mode) ? values.mode : '',
    },
    configOptions: configOptions && draftConfigOptions(configOptions, values),
  };
};

export const cacheConfigOptions = (agent: string, options: SessionOptions | undefined, source: 'open' | 'create') => {
  if (!options || !getConfigSelects(options).length) return;
  // Existing sessions can have narrower capabilities. Only seed missing draft choices.
  if (source === 'open' && getConfigSelects(readConfigDefaults()[agent]).length) return;
  updateAgentDefaults(agent, { modes: options.modes, configOptions: options.configOptions });
};

export const saveConfigDefault = (agent: string, id: string, value: string) => {
  updateAgentDefaults(agent, { values: { [id]: value } });
};

/** The latest commands an agent announced; new sessions offer them before their own list arrives. */
export const setAgentCommands = (agent: string, commands: AvailableCommand[]) => {
  agentdeckStore({ commandsByAgent: { ...agentdeckStore.commandsByAgent, [agent]: commands } });
  updateAgentDefaults(agent, { commands });
};

export const applyRemoteConfig = async (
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
 * Apply selections (config id → value) item-by-item to a newly created remote session; skip items or values no longer supported by remote.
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
