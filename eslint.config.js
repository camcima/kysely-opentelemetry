import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  eslintConfigPrettier,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_$' },
      ],
    },
  },
  {
    // Node globals for the repo's own scripts (e.g. scripts/sync-version.mjs), which
    // the pre-commit hook lints when staged.
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { URL: 'readonly', console: 'readonly' } },
  },
  {
    ignores: [
      'dist/**',
      'docs/**',
      // Byte-copied from the camcima lib-standards templates; owned by the standard.
      'scripts/lib/',
      'scripts/release-guard.mjs',
      'scripts/release-notes.mjs',
      'scripts/verify-pack.mjs',
      'commitlint.config.mjs',
      // Standalone demo with its own package.json and lockfile; not part of the package.
      'scripts/readme-screenshots/',
    ],
  },
);
