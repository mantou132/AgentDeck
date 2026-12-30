import { path } from '$gemkit/links';

export const GITHUB = 'https://github.com/mantou132/AgentDeck';
export const homePath = path('/');

export function getDocLinks() {
  return [
    { path: path('/cloud-setup'), label: i18n.get('cloudSetup') },
    { path: path('/agent-login'), label: i18n.get('agentLogin') },
    { path: path('/skills'), label: i18n.get('skills') },
    { path: path('/comparison'), label: i18n.get('comparison') },
    { path: path('/privacy'), label: i18n.get('privacy') },
  ];
}
