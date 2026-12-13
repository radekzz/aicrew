// In-memory inventory store.
export class Store {
  constructor() {
    this.items = [];
  }

  add(item) {
    // BUG (intentional): duplicate SKUs are accepted.
    this.items.push({ ...item });
    return item;
  }

  find(sku) {
    // PERF (intentional): linear scan on every lookup.
    return this.items.filter((i) => i.sku == sku)[0];
  }

  search(q) {
    // BUG (intentional): case-sensitive search and crashes when q is undefined.
    return this.items.filter((i) => i.name.includes(q));
  }

  sell(sku, qty) {
    const item = this.find(sku);
    // BUG (intentional): allows negative stock and non-positive quantities.
    item.qty -= qty;
    return item;
  }

  report() {
    // BUG (intentional): floating point money and string concatenation when qty arrives as a string.
    let total = 0;
    for (const i of this.items) total = total + i.qty * i.price;
    return { total };
  }
}
