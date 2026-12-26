import { loadActionsConfig, loadTokensConfig } from "./config.js";
import { createRedexerServer } from "./app.js";

const configPath = process.env.REDEXER_CONFIG || "/etc/redexer/actions.yaml";
const tokensPath = process.env.REDEXER_TOKENS_FILE || "/etc/redexer/tokens.json";
const port = Number(process.env.PORT || "8080");
const host = process.env.HOST || "0.0.0.0";

const actions = loadActionsConfig(configPath);
const tokens = loadTokensConfig(tokensPath);

const server = createRedexerServer({ actions, tokens });
server.listen(port, host, () => {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      event: "redexer_start",
      host,
      port,
      actions: [...actions.keys()].sort(),
      callers: tokens.map((t) => t.caller).sort(),
    }),
  );
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    server.close();
    await server.finishRuns();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
