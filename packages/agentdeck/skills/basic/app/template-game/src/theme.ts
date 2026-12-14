import { extendTheme } from '@mantou/tap-ui/lib/theme';

import './tailwind.css';

// Sync with `color-scheme` and `@theme` tokens in `tailwind.css` ('light' or 'dark')
extendTheme({
  colorScheme: 'light',
  primaryColor: 'var(--color-primary)',
  highlightColor: 'var(--color-highlight)',
  textColor: 'var(--color-text)',
  describeColor: 'var(--color-describe)',
  backgroundColor: 'var(--color-surface)',
  borderColor: 'var(--color-border)',
  lightBackgroundColor: 'var(--color-surface)',
  positiveColor: 'var(--color-primary)',
  normalRound: '16px',
  font: 'ui-rounded, "SF Pro Rounded", system-ui, sans-serif',
});
