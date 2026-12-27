import { withLocalPlugins } from "./compile-plugin-i18n-lib.ts";

globalThis.fetch = withLocalPlugins(globalThis.fetch);
