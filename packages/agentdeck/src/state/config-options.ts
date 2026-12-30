import type { AvailableCommand } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { type AgentDefaults, CONFIG_DEFAULTS_KEY, readConfigDefaults } from 'src/config';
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

export const getDraftDefaults = (agent: string) => {
  const saved = readConfigDefaults()[agent] ?? {};
  return { cached: saved, values: savedValues(saved) };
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
): Promise<SessionOptions> => {
  if (select.legacyMode) {
    await agentApi.setSessionMode(session.agent, session.sessionId, value);
    return withCurrentMode(options, value);
  }
  const { configOptions } = await agentApi.setSessionConfigOption(session.agent, session.sessionId, select.id, value);
  return { ...options, configOptions };
};
