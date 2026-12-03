import next from "eslint-config-next";
const config = [
  ...next,
  { ignores: [".next/**", "node_modules/**", "lib/runtime/page-runtime.generated.ts", "lib/okf/recipes.generated.ts"] },
];
export default config;
