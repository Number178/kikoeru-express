import globals from "globals"; // 需要安装: npm install globals -D
import eslint from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';

export default [
  // 忽略目录
  {
    ignores: ['dist/**', 'node_modules/**', 'cache/**'],
  },

  // 基础 JavaScript 配置
  eslint.configs.recommended,

  // TypeScript 配置
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2021,
        sourceType: 'module',
      },
      globals: {
        ...globals.node,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      'no-prototype-builtins': 'off',
      'no-process-exit': 'off',
      'semi': 'error',
      '@typescript-eslint/no-var-requires': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },

  // JavaScript 文件单独配置
  {
    files: ['**/*.js'],
    rules: {
      '@typescript-eslint/no-var-requires': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'node/no-unpublished-require': 'off',
    },
  },
];
