import js from "@eslint/js";
import tseslint from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import svelte from "eslint-plugin-svelte";
import svelteParser from "svelte-eslint-parser";

const browserAndSvelteGlobals = {
  $state: "readonly",
  $derived: "readonly",
  $effect: "readonly",
  $props: "readonly",
  $bindable: "readonly",
  $inspect: "readonly",
  document: "readonly",
  window: "readonly",
  navigator: "readonly",
  localStorage: "readonly",
  crypto: "readonly",
  Response: "readonly",
  fetch: "readonly",
  HTMLElement: "readonly",
  HTMLDivElement: "readonly",
  HTMLButtonElement: "readonly",
  HTMLInputElement: "readonly",
  HTMLFormElement: "readonly",
  HTMLSelectElement: "readonly",
  HTMLTextAreaElement: "readonly",
  Element: "readonly",
  Event: "readonly",
  FocusEvent: "readonly",
  KeyboardEvent: "readonly",
  MouseEvent: "readonly",
  PointerEvent: "readonly",
  PointerEventInit: "readonly",
  CustomEvent: "readonly",
  RequestInit: "readonly",
  ResizeObserver: "readonly",
  IntersectionObserver: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  Request: "readonly",
  Headers: "readonly",
  btoa: "readonly",
  atob: "readonly",
  TextEncoder: "readonly",
  TextDecoder: "readonly",
  matchMedia: "readonly",
  performance: "readonly",
  requestAnimationFrame: "readonly",
  cancelAnimationFrame: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  queueMicrotask: "readonly"
};

export default [
  js.configs.recommended,
  ...svelte.configs["flat/recommended"],
  {
    ignores: ["node_modules/**", "dist/**", "coverage/**", "work/**", "outputs/**", "apps/web/dist/**", "apps/web/.svelte-kit/**"]
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module"
      },
      globals: browserAndSvelteGlobals
    },
    plugins: {
      "@typescript-eslint": tseslint
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["error", { "argsIgnorePattern": "^_" }]
    }
  },
  {
    files: ["**/*.svelte", "**/*.svelte.ts"],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        parser: tsParser,
        ecmaVersion: "latest",
        sourceType: "module",
        extraFileExtensions: [".svelte"]
      },
      globals: browserAndSvelteGlobals
    },
    plugins: {
      "@typescript-eslint": tseslint
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["error", { "argsIgnorePattern": "^_" }],
      // Local scratch Maps/Sets inside $derived.by and module-level caches are intentionally non-reactive.
      "svelte/prefer-svelte-reactivity": "off"
    }
  },
  {
    files: ["apps/server/**/*.ts", "packages/server-core/**/*.ts", "packages/songbook-mcp/**/*.ts"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        NodeJS: "readonly",
        console: "readonly",
        process: "readonly",
        setImmediate: "readonly",
        setInterval: "readonly",
        setTimeout: "readonly",
        clearImmediate: "readonly",
        clearInterval: "readonly",
        clearTimeout: "readonly"
      }
    }
  },
  {
    files: ["apps/worker/**/*.ts"],
    languageOptions: {
      globals: {
        console: "readonly",
        D1Database: "readonly",
        ExecutionContext: "readonly",
        ExportedHandler: "readonly",
        Fetcher: "readonly",
        RequestInfo: "readonly"
      }
    }
  }
];
