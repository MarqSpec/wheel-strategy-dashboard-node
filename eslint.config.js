import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  // Frontends lint themselves, with their own linter config (pnpm run lint runs both).
  { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "src/web/**"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        // Root config files belong to no project; everything under src/ is type-checked through its tsconfig.json.
        projectService: { allowDefaultProject: ["*.config.ts"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  { files: ["**/*.js"], extends: [tseslint.configs.disableTypeChecked] },
);
