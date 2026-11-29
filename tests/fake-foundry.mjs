// Imitação mínima das partes do Foundry que data.js, store.js e a lógica de manager.js usam.
// Serve para testar a lógica; não prova nada sobre o comportamento dentro do Foundry.

import { readFileSync } from "node:fs";

function loadLang(lang) {
  const file = new URL(`../lang/${lang}.json`, import.meta.url);
  const flat = {};
  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node)) {
      const full = prefix ? `${prefix}.${key}` : key;
      if (typeof value === "object") walk(value, full);
      else flat[full] = value;
    }
  };
  walk(JSON.parse(readFileSync(file, "utf8")), "");
  return flat;
}

export class Collection extends Map {
  *[Symbol.iterator]() { yield* this.values(); }
  filter(fn) { return [...this.values()].filter(fn); }
}

export function makeWorld({ isGM = true, activeGM = true, lang = "pt-BR" } = {}) {
  const strings = loadLang(lang);
  const folders = new Collection();
  const actors = new Collection();
  const items = new Collection();
  const store = {};
  const registered = {};
  const notices = [];
  const settingsLog = [];
  const downloads = [];
  const createCalls = [];
  let failNextSave = false;
  let saveGate = null;

  const world = {
    folders, actors, items, store, notices, settingsLog, downloads, createCalls,
    failNextSave() { failNextSave = true; },
    /** Segura as próximas gravações até chamar a função devolvida (gravação lenta no servidor). */
    holdSaves() {
      let release;
      saveGate = new Promise(resolve => { release = resolve; });
      return () => { saveGate = null; release(); };
    },
    folder(id, name, parent = null, type = "Actor", flags = {}, extra = {}) {
      const folder = {
        id, name, type, flags, documentName: "Folder", folder: parent ? folders.get(parent) : null,
        color: null, sorting: "a", sort: 0, description: "", ...extra,
        getFlag(scope, key) { return this.flags[scope]?.[key]; },
        toObject() {
          return structuredClone({
            _id: this.id, name: this.name, type: this.type, folder: this.folder?.id ?? null, color: this.color,
            sorting: this.sorting, sort: this.sort, description: this.description, flags: this.flags
          });
        }
      };
      folders.set(id, folder);
      return folder;
    },
    actor(id, name, folder = null, flags = {}, extra = {}) {
      return addDocument(actors, id, name, folder, flags, extra);
    },
    item(id, name, folder = null, flags = {}, extra = {}) {
      return addDocument(items, id, name, folder, flags, extra);
    }
  };

  function addDocument(collection, id, name, folder, flags, extra) {
    const doc = {
      id, name, flags, folder: folder ? folders.get(folder) : null, sort: 0, type: "npc", system: {}, ...extra,
      getFlag(scope, key) { return this.flags[scope]?.[key]; },
      // Como no Foundry: sem _id (a não ser com keepId) e sem as permissões do mundo de origem.
      toCompendium(pack, { keepId = false, clearSort = true } = {}) {
        const data = structuredClone({
          _id: this.id, name: this.name, type: this.type, folder: this.folder?.id ?? null, sort: this.sort,
          system: this.system, flags: this.flags, ownership: { default: 0, gm: 3 }
        });
        if (!keepId) delete data._id;
        if (clearSort) delete data.sort;
        delete data.ownership;
        return data;
      }
    };
    collection.set(id, doc);
    return doc;
  }

  // createDocuments do Foundry: valida tudo antes de criar, e um dado inválido derruba o lote inteiro.
  function documentClass(documentName) {
    return {
      async createDocuments(dataList, options = {}) {
        await Promise.resolve();
        createCalls.push({ documentName, count: dataList.length, options });
        for (const data of dataList) {
          if (!options.keepId) throw new Error("os testes esperam keepId");
          if (data.type === "invalido") throw new Error(`tipo inválido em ${data.name}`);
          if (documentName === "Folder" && data.folder && !folders.has(data.folder)) throw new Error("pasta de cima não existe");
        }
        return dataList.map(data => {
          const copy = structuredClone(data);
          if (documentName === "Folder") return world.folder(copy._id, copy.name, copy.folder, copy.type, copy.flags, { color: copy.color, sorting: copy.sorting, sort: copy.sort, description: copy.description });
          const collection = documentName === "Actor" ? actors : items;
          return addDocument(collection, copy._id, copy.name, copy.folder, copy.flags ?? {}, { type: copy.type, system: copy.system, sort: copy.sort ?? 0, source: copy });
        });
      }
    };
  }

  globalThis.game = {
    folders, actors, items,
    i18n: {
      lang,
      localize: key => strings[key] ?? key,
      format: (key, data) => (strings[key] ?? key).replace(/{(\w+)}/g, (m, name) => data[name] ?? m)
    },
    user: { isGM },
    version: "14.370",
    system: { id: "dnd5e", version: "6.1.0" },
    world: { id: "mundo-de-teste" },
    modules: new Map([["segmentos-personalizados", { version: "0.0.0-teste" }]]),
    users: { activeGM: activeGM ? { isSelf: true } : null },
    settings: {
      register(scope, key, options) {
        registered[key] = options;
        if (!(key in store)) store[key] = structuredClone(options.default);
      },
      get(scope, key) { return structuredClone(store[key]); },
      async set(scope, key, value) {
        await Promise.resolve();
        if (saveGate) await saveGate;
        if (failNextSave) {
          failNextSave = false;
          throw new Error("falha simulada");
        }
        store[key] = structuredClone(value);
        settingsLog.push(key);
        registered[key]?.onChange?.(value);
        return value;
      }
    }
  };
  // Só o necessário para importar manager.js; a janela em si não é desenhada nos testes.
  globalThis.foundry = {
    applications: { api: { ApplicationV2: class {}, DialogV2: {} } },
    utils: {
      randomID: () => Array.from({ length: 16 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join(""),
      saveDataToFile: (data, type, filename) => downloads.push({ data, type, filename })
    }
  };
  globalThis.CONST = { FOLDER_MAX_DEPTH: 4 };
  globalThis.CONFIG = { Folder: { documentClass: documentClass("Folder") }, Actor: { documentClass: documentClass("Actor") }, Item: { documentClass: documentClass("Item") } };
  globalThis.ui = {
    notifications: {
      info: m => notices.push(["info", m]),
      warn: m => notices.push(["warn", m]),
      error: m => notices.push(["error", m])
    }
  };
  return world;
}
