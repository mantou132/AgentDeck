import type { ConfigChoice, SessionConfigOption } from 'src/agent/api';
import type { SessionOptions } from 'src/session/types';

export const configChoices = (option: Extract<SessionConfigOption, { type: 'select' }>): ConfigChoice[] =>
  option.options.flatMap((item) => ('options' in item ? item.options : [item]));

export const configValues = (options: SessionConfigOption[]): Record<string, string> =>
  Object.fromEntries(
    options
      .filter((option) => option.type === 'select')
      .filter((option) => option.currentValue)
      .map(({ id, currentValue }) => [id, currentValue]),
  );

type DraftOptions = ReturnType<typeof selectDraftOptions>;

/** Show cached choices immediately. Apply the same saved defaults to the workspace preview. */
export const draftOptions = (
  cached: SessionOptions,
  values: Record<string, string>,
  preview: Promise<SessionOptions | null> | undefined,
  onPreview: (options: DraftOptions, initial: DraftOptions) => void,
) => {
  const initial = selectDraftOptions(cached, values);
  preview?.then((options) => {
    if (options) onPreview(selectDraftOptions(options, values), initial);
  });
  return initial;
};

const selectDraftOptions = ({ modes, configOptions }: SessionOptions, values: Record<string, string>) => ({
  modes: modes && {
    ...modes,
    currentModeId: modes.availableModes.some((mode) => mode.id === values.mode) ? values.mode : '',
  },
  configOptions: (configOptions ?? []).map((option) => {
    if (option.type !== 'select') return option;
    const value = values[option.id];
    return { ...option, currentValue: configChoices(option).some((choice) => choice.value === value) ? value : '' };
  }),
});
