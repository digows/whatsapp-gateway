// Preloaded with NODE_OPTIONS: the image's own CLI runs unchanged, with only the WhatsApp connection replaced.
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next)
  {
    if (specifier.endsWith("/baileys-connection.js"))
    {
      return { url: "file:///opt/gateway/dist/fake-connection.mjs", shortCircuit: true, format: "module" };
    }
    return next(specifier, context);
  },
});
