import importX from 'eslint-plugin-import-x'
import neostandard from 'neostandard'

export default [
  // A coverage report is generated, and its scripts are not ours to lint
  { ignores: ['coverage/**'] },
  ...neostandard({
    env: ['node', 'vitest'],
    ignores: [...neostandard.resolveIgnoresFromGitignore()],
    noJsx: true
  }),
  {
    plugins: { 'import-x': importX },
    rules: {
      // The AICE style guide limits a line to 80 characters
      '@stylistic/max-len': [
        'error',
        { code: 80, tabWidth: 2, ignoreUrls: true }
      ],
      // External libraries first, then internal modules, each alphabetical
      'import-x/order': [
        'error',
        {
          groups: [
            ['builtin', 'external'],
            ['internal', 'parent', 'sibling', 'index']
          ],
          'newlines-between': 'always',
          alphabetize: { order: 'asc', caseInsensitive: true }
        }
      ]
    }
  }
]
