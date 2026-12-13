import { createServer } from "node:http";
import { Store } from "./store.js";

export const store = new Store();

export function handler(req, res) {
  const url = new URL(req.url, "http://localhost");
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (code, data) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.pathname === "/items") return send(200, store.search(url.searchParams.get("q") ?? undefined));
    if (req.method === "POST" && url.pathname === "/items") return send(201, store.add(JSON.parse(body)));
    const m = url.pathname.match(/^\/items\/([^/]+)\/sell$/);
    if (req.method === "POST" && m) return send(200, store.sell(m[1], JSON.parse(body).qty));
    if (req.method === "GET" && url.pathname === "/report") return send(200, store.report());
    send(404, { error: "not found" });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createServer(handler).listen(process.env.PORT ?? 3000);
}
