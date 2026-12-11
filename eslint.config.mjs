// ESLint flat config (ESLint 9 + typescript-eslint 8).
// Run with `npm run lint`. Kept close to the VS Code extension template
// (recommended rules + a few correctness checks), not a style guide —
// formatting is left to the editor.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: ['out/**', 'coverage/**', 'node_modules/**', '__old/**', '*.vsix', 'agentBackup/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      curly: 'warn',
      eqeqeq: ['warn', 'smart'],
      'no-throw-literal': 'warn',
      '@typescript-eslint/naming-convention': [
        'warn',
        { selector: 'import', format: ['camelCase', 'PascalCase'] },
      ],
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // The extension bridges loosely-typed CLI/WebSocket JSON; `any` is deliberate there.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // Webview scripts run in the browser, not Node.
    files: ['src/**/webview/**/*.ts', 'src/**/media/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
  },
);
