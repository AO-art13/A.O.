// ─────────────────────────────────────────────────────────────
//  In-Memory-Datenbank (nur fuer lokale Tests / Notbetrieb)
//  Bildet die kleine Teilmenge der MongoDB-Treiber-API nach, die
//  der Server benutzt. Im echten Betrieb wird MongoDB verwendet.
// ─────────────────────────────────────────────────────────────

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function getPath(obj, path) {
  // Wie MongoDB: ein Pfad durch ein Array (z.B. "images.publicId") liefert die Werte aller Elemente
  const walk = (o, keys) => {
    if (o == null) return undefined;
    if (!keys.length) return o;
    if (Array.isArray(o) && !/^\d+$/.test(keys[0])) {
      const vals = o.map((x) => walk(x, keys)).flat().filter((x) => x !== undefined);
      return vals.length ? vals : undefined;
    }
    return walk(o[keys[0]], keys.slice(1));
  };
  return walk(obj, path.split('.'));
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (o[keys[i]] == null || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
}

function unsetPath(obj, path) {
  const keys = path.split('.');
  const last = keys.pop();
  const parent = keys.reduce((o, k) => (o == null ? undefined : o[k]), obj);
  if (parent && typeof parent === 'object') delete parent[last];
}

function cmp(a, b) {
  if (a instanceof Date) a = a.getTime();
  if (b instanceof Date) b = b.getTime();
  if (typeof a === 'string' && typeof b === 'string' && !isNaN(Date.parse(a)) && !isNaN(Date.parse(b)) && /\d{4}-\d\d-\d\dT/.test(a)) {
    a = Date.parse(a); b = Date.parse(b);
  }
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function eq(a, b) {
  if (a instanceof Date || b instanceof Date) return cmp(a, b) === 0;
  return JSON.stringify(a) === JSON.stringify(b);
}

function matchValue(actual, cond) {
  const isOpObject = cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date) &&
    !(cond instanceof RegExp) && Object.keys(cond).some((k) => k.startsWith('$'));
  if (cond instanceof RegExp) {
    return Array.isArray(actual) ? actual.some((x) => cond.test(String(x))) : actual != null && cond.test(String(actual));
  }
  if (!isOpObject) {
    if (Array.isArray(actual) && !Array.isArray(cond)) return actual.some((x) => eq(x, cond));
    return eq(actual, cond) || (cond === null && actual === undefined);
  }
  return Object.entries(cond).every(([op, val]) => {
    switch (op) {
      case '$eq': return matchValue(actual, val);
      case '$ne': return !matchValue(actual, val);
      case '$in': return val.some((v) => matchValue(actual, v));
      case '$nin': return !val.some((v) => matchValue(actual, v));
      case '$gt': return actual != null && cmp(actual, val) > 0;
      case '$gte': return actual != null && cmp(actual, val) >= 0;
      case '$lt': return actual != null && cmp(actual, val) < 0;
      case '$lte': return actual != null && cmp(actual, val) <= 0;
      case '$exists': return val ? actual !== undefined : actual === undefined;
      case '$regex': {
        const re = val instanceof RegExp ? val : new RegExp(val, cond.$options || '');
        return Array.isArray(actual) ? actual.some((x) => re.test(String(x))) : actual != null && re.test(String(actual));
      }
      case '$options': return true;
      case '$size': return Array.isArray(actual) && actual.length === val;
      case '$elemMatch': return Array.isArray(actual) && actual.some((x) => matches(x, val));
      default: throw new Error('memdb: Operator nicht unterstuetzt: ' + op);
    }
  });
}

function matches(doc, query) {
  if (!query) return true;
  return Object.entries(query).every(([key, cond]) => {
    if (key === '$or') return cond.some((q) => matches(doc, q));
    if (key === '$and') return cond.every((q) => matches(doc, q));
    if (key === '$nor') return !cond.some((q) => matches(doc, q));
    return matchValue(getPath(doc, key), cond);
  });
}

function applyUpdate(doc, update, isInsert) {
  for (const [op, fields] of Object.entries(update)) {
    for (const [path, val] of Object.entries(fields || {})) {
      const cur = getPath(doc, path);
      switch (op) {
        case '$set': setPath(doc, path, clone(val)); break;
        case '$setOnInsert': if (isInsert) setPath(doc, path, clone(val)); break;
        case '$unset': unsetPath(doc, path); break;
        case '$inc': setPath(doc, path, (Number(cur) || 0) + val); break;
        case '$max': if (cur == null || cmp(val, cur) > 0) setPath(doc, path, clone(val)); break;
        case '$min': if (cur == null || cmp(val, cur) < 0) setPath(doc, path, clone(val)); break;
        case '$push': {
          const arr = Array.isArray(cur) ? cur : [];
          if (val && typeof val === 'object' && '$each' in val) {
            arr.push(...clone(val.$each));
            if (typeof val.$slice === 'number') {
              const sliced = val.$slice < 0 ? arr.slice(val.$slice) : arr.slice(0, val.$slice);
              arr.length = 0; arr.push(...sliced);
            }
          } else arr.push(clone(val));
          setPath(doc, path, arr);
          break;
        }
        case '$addToSet': {
          const arr = Array.isArray(cur) ? cur : [];
          const items = val && typeof val === 'object' && '$each' in val ? val.$each : [val];
          items.forEach((it) => { if (!arr.some((x) => eq(x, it))) arr.push(clone(it)); });
          setPath(doc, path, arr);
          break;
        }
        case '$pull': {
          if (!Array.isArray(cur)) break;
          const isCond = val && typeof val === 'object' && !Array.isArray(val);
          setPath(doc, path, cur.filter((x) => (isCond ? !matches(x, val) && !matchValue(x, val) : !eq(x, val))));
          break;
        }
        default: throw new Error('memdb: Update-Operator nicht unterstuetzt: ' + op);
      }
    }
  }
  return doc;
}

function project(doc, projection) {
  if (!projection) return doc;
  const keys = Object.keys(projection);
  const inclusive = keys.some((k) => projection[k]);
  if (inclusive) {
    const out = { _id: doc._id };
    keys.forEach((k) => { if (projection[k]) { const v = getPath(doc, k); if (v !== undefined) setPath(out, k, v); } });
    if (projection._id === 0) delete out._id;
    return out;
  }
  const out = clone(doc);
  keys.forEach((k) => unsetPath(out, k));
  return out;
}

class Cursor {
  constructor(docs, projection) { this.docs = docs; this.projection = projection; this._sort = null; this._skip = 0; this._limit = 0; }
  sort(spec) { this._sort = spec; return this; }
  skip(n) { this._skip = n || 0; return this; }
  limit(n) { this._limit = n || 0; return this; }
  project(p) { this.projection = p; return this; }
  async toArray() {
    let out = this.docs.slice();
    if (this._sort) {
      const entries = Object.entries(this._sort);
      out.sort((a, b) => {
        for (const [k, dir] of entries) {
          const c = cmp(getPath(a, k), getPath(b, k));
          if (c !== 0) return c * dir;
        }
        return 0;
      });
    }
    if (this._skip) out = out.slice(this._skip);
    if (this._limit) out = out.slice(0, this._limit);
    return out.map((d) => clone(project(d, this.projection)));
  }
}

class MemCollection {
  constructor(name) { this.name = name; this.docs = []; }
  async createIndex() { return 'ok'; }
  async insertOne(doc) {
    const d = clone(doc);
    if (d._id == null) throw new Error('memdb: _id fehlt');
    if (this.docs.some((x) => x._id === d._id)) { const e = new Error('duplicate key'); e.code = 11000; throw e; }
    this.docs.push(d);
    return { insertedId: d._id };
  }
  async insertMany(docs) { for (const d of docs) await this.insertOne(d); return { insertedCount: docs.length }; }
  async findOne(query, opts = {}) {
    const d = this.docs.find((x) => matches(x, query));
    return d ? clone(project(d, opts.projection)) : null;
  }
  find(query, opts = {}) { return new Cursor(this.docs.filter((x) => matches(x, query)), opts.projection); }
  async countDocuments(query) { return this.docs.filter((x) => matches(x, query)).length; }
  async updateOne(query, update, opts = {}) {
    const d = this.docs.find((x) => matches(x, query));
    if (d) { applyUpdate(d, update, false); return { matchedCount: 1, modifiedCount: 1 }; }
    if (opts.upsert) {
      const base = {};
      Object.entries(query).forEach(([k, v]) => { if (!k.startsWith('$') && (typeof v !== 'object' || v === null)) setPath(base, k, v); });
      applyUpdate(base, update, true);
      if (base._id == null) throw new Error('memdb: upsert ohne _id');
      this.docs.push(base);
      return { matchedCount: 0, modifiedCount: 0, upsertedId: base._id };
    }
    return { matchedCount: 0, modifiedCount: 0 };
  }
  async updateMany(query, update) {
    const list = this.docs.filter((x) => matches(x, query));
    list.forEach((d) => applyUpdate(d, update, false));
    return { matchedCount: list.length, modifiedCount: list.length };
  }
  async findOneAndUpdate(query, update, opts = {}) {
    const before = this.docs.find((x) => matches(x, query));
    const beforeCopy = before ? clone(before) : null;
    await this.updateOne(query, update, opts);
    const after = this.docs.find((x) => matches(x, query)) || null;
    const result = opts.returnDocument === 'after' ? (after ? clone(after) : null) : beforeCopy;
    return result;
  }
  async deleteOne(query) {
    const i = this.docs.findIndex((x) => matches(x, query));
    if (i === -1) return { deletedCount: 0 };
    this.docs.splice(i, 1);
    return { deletedCount: 1 };
  }
  async deleteMany(query) {
    const before = this.docs.length;
    this.docs = this.docs.filter((x) => !matches(x, query));
    return { deletedCount: before - this.docs.length };
  }
}

export class MemoryDb {
  constructor() { this.cols = new Map(); }
  collection(name) {
    if (!this.cols.has(name)) this.cols.set(name, new MemCollection(name));
    return this.cols.get(name);
  }
}
