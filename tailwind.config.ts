import { cyUIPreset } from '@crawfordyoung/ui/tailwind'
import type { Config } from 'tailwindcss'

export default {
  presets: [cyUIPreset as Config],
  darkMode: 'class',
  // Tailwind detects the app's own sources itself.
  content: [],
} satisfies Config
