import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";
import prettierConfig from "eslint-config-prettier";

const eslintConfig = [
  {
    ignores: [
      ".next/**",
      "out/**",
      "node_modules/**",
      "coverage/**",
      "test-results/**",
      "playwright-report/**",
      ".factory/**",
      ".worktrees/**",
      ".superpowers/**",
      ".agents/**",
    ],
  },
  ...nextCoreWebVitals,
  ...nextTypescript,
  prettierConfig,
];

export default eslintConfig;
