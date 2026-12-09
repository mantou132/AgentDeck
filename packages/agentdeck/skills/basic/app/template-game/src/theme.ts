import { extendTheme } from '@mantou/tap-ui/lib/theme';

import './tailwind.css';

// Tap UI reads these; the values come from the Tailwind theme so both stay in sync
extendTheme({
  colorScheme: 'dark',
  primaryColor: 'var(--color-primary)',
  highlightColor: 'var(--color-highlight)',
  textColor: 'var(--color-text)',
  describeColor: 'var(--color-describe)',
  // Tap UI paints cells with this; translucent so the page gradient shows through
  backgroundColor: 'var(--glass-dark)',
  borderColor: 'var(--glass-border)',
  // Switch: knob uses lightBackgroundColor, track uses positiveColor; plus a rounder font
  lightBackgroundColor: '#f4f5ff',
  positiveColor: 'var(--grad-a)',
  normalRound: '16px',
  font: 'ui-rounded, "SF Pro Rounded", system-ui, sans-serif',
});
