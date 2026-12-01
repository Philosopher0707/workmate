// A tiny stdio MCP server used by the tests: one tool, "echo" (with --crashable also "crash", which exits).
const crashable = process.argv.includes("--crashable");
// --slow-init MS: answer "initialize" only after MS milliseconds (a server that starts slowly, as after a cold boot).
const slowAt = process.argv.indexOf("--slow-init");
const slowMs = slowAt >= 0 ? Number(process.argv[slowAt + 1]) : 0;
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (msg.id === undefined) continue; // notification
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
    if (msg.method === "initialize") setTimeout(() => reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } }), slowMs);
    else if (msg.method === "tools/list") reply({ tools: [{ name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }, ...(crashable ? [{ name: "crash", description: "Exit", inputSchema: { type: "object" } }] : [])] });
    else if (msg.method === "tools/call" && msg.params.name === "crash") process.exit(3);
    else if (msg.method === "tools/call") reply({ content: [{ type: "text", text: `echo: ${msg.params.arguments.text}` }] });
    else process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method" } }) + "\n");
  }
});
