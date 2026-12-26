import eslint from '@eslint/js'
import tseslint from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'
import prettierConfig from 'eslint-config-prettier/flat'
import globals from 'globals'

// Performance note: we deliberately use `eslint-config-prettier` (turns off
// conflicting stylistic rules) instead of `eslint-plugin-prettier` (runs
// Prettier as an ESLint rule). The plugin approach roughly doubles lint time
// on large repos because Prettier has to re-parse every file. Prettier is
// run separately via `npm run format:check`. See
// https://prettier.io/docs/integrating-with-linters and
// https://typescript-eslint.io/troubleshooting/typed-linting/performance/

// Process boundaries. Each layer lists what it must not import; code two layers
// need belongs in src/shared/. A later `no-restricted-imports` replaces an
// earlier one, so a file set with extra bans passes them here as well.
const layers = (names, message, extra = {}) => ({
  'no-restricted-imports': [
    'error',
    {
      paths: extra.paths ?? [],
      patterns: [
        // Also `../../src/main/x`, which leaves src/ and comes back in.
        { regex: `(^|/)(\\.\\.|src|src/web)/(${names.join('|')})(/|$)`, message },
        ...(extra.patterns ?? [])
      ]
    }
  ]
})
const noElectron = (message) => ({
  paths: [{ name: 'electron', message }],
  patterns: [{ group: ['electron/*', '@electron/*'], message }]
})
const MAIN_LAYERS = ['renderer', 'preload', 'web']
const MAIN_MESSAGE = 'Main must not import from renderer, preload or web. Use src/shared/.'

export default [
  {
    ignores: [
      'out/**',
      'dist/**',
      'release/**',
      '.cache/**',
      'node_modules/**',
      '**/*.d.ts',
      'docs/**',
      'tests/e2e/**',
      'tests/web-smoke/**',
      'e2e-*.mjs',
      '.planning/**',
      '.agent/**',
      '.claude/**',
      '.github/skills/**',
      '.understand-anything/**',
      '.ua/**',
      '.impeccable/**',
      'coverage/**',
      // Third-party bundles shipped directly to the renderer's public
      // folder — not authored in this repo, never meant to be linted.
      'src/renderer/public/**',
      '.worktrees/**'
    ]
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/recommended'],
  prettierConfig,
  {
    // Type-aware linting: only applies to src/**. This is the expensive
    // pipeline (projectService loads the TS program and rules like
    // strict-boolean-expressions request type info per file). Tests and
    // scripts deliberately skip it so they lint in milliseconds, not seconds.
    files: ['src/**/*.{ts,tsx,vue}'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.vue']
      }
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/strict-boolean-expressions': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-empty-object-type': ['error', { allowObjectTypes: 'always' }],
      'vue/multi-word-component-names': 'off'
    }
  },
  {
    files: ['src/renderer/**/*.{ts,tsx,vue}'],
    languageOptions: {
      globals: {
        ...globals.browser
      }
    }
  },
  {
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node
      }
    }
  },
  {
    files: ['scripts/**/*.{js,mjs,ts}'],
    languageOptions: {
      globals: {
        ...globals.node
      }
    }
  },
  {
    files: ['**/*.config.{js,mjs,ts}'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off'
    }
  },
  // Process boundaries (see `layers` above)
  {
    files: ['src/renderer/**/*.{ts,tsx,vue}'],
    rules: layers(
      ['main', 'preload', 'web'],
      'Renderer must not import from main, preload or web. Use src/shared/ re-exports.',
      noElectron('Renderer reaches Electron only through window.api.')
    )
  },
  {
    files: ['src/shared/**/*.ts'],
    rules: layers(
      ['main', 'renderer', 'preload', 'web'],
      'Shared code runs in every process and must not import from one of them.',
      noElectron('Shared code also runs on the web and must not import electron.')
    )
  },
  {
    files: ['src/preload/**/*.ts'],
    rules: layers(
      ['main', 'renderer', 'web'],
      'Preload must not import from main, renderer or web. Use src/shared/.'
    )
  },
  {
    files: ['src/main/**/*.ts'],
    rules: layers(MAIN_LAYERS, MAIN_MESSAGE)
  },
  {
    files: ['src/web/server/**/*.ts', 'src/web/auth/**/*.ts'],
    rules: layers(
      ['renderer', 'preload', 'client'],
      'The web server must not import from renderer, preload or the web client.',
      noElectron('The web server runs without Electron.')
    )
  },
  {
    files: ['src/web/client/**/*.ts'],
    rules: layers(
      ['main', 'preload', 'server', 'auth'],
      'The web client runs in the browser and must not import main or server code.',
      noElectron('The web client runs in the browser.')
    )
  },
  // Ban raw window.api access (enforce useApiService) and ad-hoc IPC error checks
  {
    files: ['src/renderer/**/*.{ts,tsx,vue}'],
    ignores: [
      'src/renderer/src/composables/useApiService.ts',
      'src/renderer/src/services/LogService.ts',
      'src/renderer/src/stores/externalLinksStore.ts',
      'src/renderer/src/stores/databaseStore.ts'
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.property.name='api'][object.object.name='window']",
          message: 'Use useApiService() for API access. Direct window.api usage is not allowed.'
        },
        {
          selector: "BinaryExpression[operator='in'][left.value='error'][right.type='Identifier']",
          message:
            "Use isIpcError() from shared/types/errors instead of ad-hoc 'error' in result checks."
        }
      ]
    }
  },
  // Ban Electron in shared handler logic and handlers-core modules
  {
    files: [
      'src/main/ipc/handlers/*-logic.ts',
      'src/main/handlers-core/**/*.ts',
      'src/main/platform/platform-port.ts'
    ],
    rules: {
      ...layers(
        MAIN_LAYERS,
        MAIN_MESSAGE,
        noElectron(
          'Shared handler logic must not import electron. Keep handlers transport-neutral.'
        )
      ),
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.value=/^(@electron\\/|electron(\\/|$))/]',
          message: 'Dynamic electron imports are forbidden in transport-neutral handler logic.'
        }
      ]
    }
  }
]
