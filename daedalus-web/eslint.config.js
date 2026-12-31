import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    rules: {
      // shadcn/ui convention: the cva variants live next to the component.
      'react-refresh/only-export-components': [
        'error',
        {
          allowExportNames: [
            'buttonVariants',
            'badgeVariants',
            // pure utilities exported beside components (HMR-safe: no state)
            'parseCommandLine',
            'rankMentionMatches',
            'MAX_ROWS',
          ],
        },
      ],
      // react-hooks v7 introduced compiler-strict rules. The codebase uses
      // legitimate pre-compiler idioms (latest-value refs, sync guard-clause
      // setState/reset-in-effect) that these rules flag as errors. Keep them
      // visible as warnings instead of mass-refactoring 31 files, or hiding
      // them outright.
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/refs': 'warn',
    },
    languageOptions: {
      globals: globals.browser,
    },
  },
])
