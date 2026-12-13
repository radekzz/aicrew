# legacy-inventory-api

Small inventory HTTP API (Node.js, no dependencies) used as the Scenario B example. It intentionally contains defects and a performance problem for the studio to find.

- `GET /items?q=` - list/search items
- `POST /items` - create `{ "sku": "...", "name": "...", "qty": 1, "price": 9.9 }`
- `POST /items/:sku/sell` - `{ "qty": 2 }` decrements stock
- `GET /report` - total stock value
