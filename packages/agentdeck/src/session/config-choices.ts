import type { ConfigChoice, SessionConfigOption } from 'src/agent/api';

export const configChoices = (option: Extract<SessionConfigOption, { type: 'select' }>): ConfigChoice[] =>
  option.options.flatMap((item) => ('options' in item ? item.options : [item]));

export const configValues = (options: SessionConfigOption[]): Record<string, string> =>
  Object.fromEntries(
    options
      .filter((option) => option.type === 'select')
      .filter((option) => option.currentValue)
      .map(({ id, currentValue }) => [id, currentValue]),
  );

/** A draft only preselects saved values that the cached choices still offer. */
export const draftConfigOptions = (options: SessionConfigOption[], values: Record<string, string>) =>
  options.map((option) => {
    if (option.type !== 'select') return option;
    const value = values[option.id];
    return { ...option, currentValue: configChoices(option).some((choice) => choice.value === value) ? value : '' };
  });
