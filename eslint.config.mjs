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

      // 忽略以下划线开头的未使用变量
      "@typescript-eslint/no-unused-vars": ["error", {
        "argsIgnorePattern": "^_",      // 函数参数以下划线开头不报错
        "varsIgnorePattern": "^_",      // 变量声明以下划线开头不报错
        "caughtErrorsIgnorePattern": "^_" // catch 的错误参数不报错
      }]
    },
  },

  // JavaScript 文件单独配置
  {
    files: ['**/*.js'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-var-requires': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'node/no-unpublished-require': 'off',
    },
  },
];
